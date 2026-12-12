//go:build linux && !android

// native_linux.c — Linux (X11) implementation of native.h: init, displays,
// permissions, cursor shape watcher, cursor position, session helpers.
//
// Other parts live in:
//   video_linux.c  XShm + XDamage capture, libswscale, libavcodec (NVENC/VAAPI/QSV/x264)
//   input_linux.c  XTest injection (uinput fallback for Wayland)
//   audio_linux.c  PulseAudio/PipeWire monitor capture (libpulse-simple, dlopen'ed)
//   clip_linux.c   clipboard via xclip/xsel/wl-clipboard + XFixes change tracking
//
// Threading model: XInitThreads() is called before any other Xlib call, and every
// thread that talks to X owns its own connection (capture, cursor, input), except a
// small shared "query" connection guarded by a mutex.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/extensions/XTest.h>
#include <X11/extensions/Xfixes.h>
#include <X11/extensions/Xrandr.h>

#include "wpr_linux.h"

extern char **environ;

int wprx_dbg;
_Atomic int wprx_cursor_hidden;

#define WPR_CURSOR_SCALE 2 // the agent tags cursor images with scale 2 (macOS renders @2x); match it

int64_t wpr_now_us(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

// ---------------------------------------------------------------------------
// X plumbing

static __thread int t_trapping, t_err;

static int x_error(Display *d, XErrorEvent *e) {
	if (t_trapping) {
		if (!t_err) t_err = e->error_code ? e->error_code : 1;
		return 0;
	}
	if (wprx_dbg) {
		char msg[128];
		XGetErrorText(d, e->error_code, msg, sizeof msg);
		fprintf(stderr, "wpr: X error %s (req %d.%d)\n", msg, e->request_code, e->minor_code);
	}
	return 0; // never exit the process (the default handler does)
}

static pthread_once_t g_once = PTHREAD_ONCE_INIT;

static void init_once(void) {
	wprx_dbg = getenv("WPR_DEBUG") != NULL;
	XInitThreads();
	XSetErrorHandler(x_error);
}

void wprx_init(void) { pthread_once(&g_once, init_once); }

void wprx_trap(void) {
	t_trapping = 1;
	t_err = 0;
}

int wprx_untrap(Display *d, int sync) {
	if (sync && d) XSync(d, False);
	t_trapping = 0;
	return t_err;
}

Display *wprx_open(void) {
	wprx_init();
	const char *dn = getenv("DISPLAY");
	if (!dn || !*dn) return NULL;
	return XOpenDisplay(NULL);
}

int wprx_is_wayland(void) {
	if (getenv("WPR_FORCE_X11")) return 0;
	const char *t = getenv("XDG_SESSION_TYPE");
	if (t && *t) return strcmp(t, "wayland") == 0;
	const char *w = getenv("WAYLAND_DISPLAY");
	return w && *w;
}

int wprx_ncpu(void) {
	long n = sysconf(_SC_NPROCESSORS_ONLN);
	return n > 0 ? (int)n : 1;
}

int wprx_have_exe(const char *name) {
	const char *path = getenv("PATH");
	if (!path || !*path) path = "/usr/local/bin:/usr/bin:/bin";
	char buf[512];
	const char *p = path;
	while (*p) {
		const char *e = strchr(p, ':');
		size_t n = e ? (size_t)(e - p) : strlen(p);
		if (n > 0 && n + strlen(name) + 2 < sizeof buf) {
			memcpy(buf, p, n);
			buf[n] = '/';
			strcpy(buf + n + 1, name);
			if (access(buf, X_OK) == 0) return 1;
		}
		if (!e) break;
		p = e + 1;
	}
	return 0;
}

// Shared query connection (displays, pointer position, permission checks).
static pthread_mutex_t g_qmu = PTHREAD_MUTEX_INITIALIZER;
static Display *g_q;
static int64_t g_q_last_try;

static Display *q_lock(void) {
	wprx_init();
	pthread_mutex_lock(&g_qmu);
	if (!g_q) {
		int64_t now = wpr_now_us();
		if (g_q_last_try == 0 || now - g_q_last_try > 2000000) { // retry: X may come up after us
			g_q_last_try = now;
			g_q = wprx_open();
		}
	}
	return g_q;
}

static void q_unlock(void) { pthread_mutex_unlock(&g_qmu); }

// ---------------------------------------------------------------------------
// init / displays / permissions

int wpr_init(void) {
	wprx_init();
	if (wprx_dbg) {
		Display *d = q_lock();
		WDBG("init: DISPLAY=%s x11=%s wayland-session=%d\n", getenv("DISPLAY") ? getenv("DISPLAY") : "(unset)",
		     d ? "ok" : "unavailable", wprx_is_wayland());
		q_unlock();
	}
	return 0;
}

static int mode_hz(XRRScreenResources *res, RRMode id) {
	for (int i = 0; i < res->nmode; i++) {
		XRRModeInfo *m = &res->modes[i];
		if (m->id != id) continue;
		double v = m->vTotal;
		if (m->modeFlags & RR_DoubleScan) v *= 2;
		if (m->modeFlags & RR_Interlace) v /= 2;
		if (m->hTotal && v > 0 && m->dotClock) {
			double hz = (double)m->dotClock / ((double)m->hTotal * v);
			if (hz > 1) return (int)(hz + 0.5);
		}
	}
	return 0;
}

int wprx_displays(Display *d, wpr_display *out, int max) {
	if (!d || max <= 0) return 0;
	int scr = DefaultScreen(d);
	Window root = RootWindow(d, scr);
	int n = 0, ev, er, maj = 0, min = 0;
	if (XRRQueryExtension(d, &ev, &er) && XRRQueryVersion(d, &maj, &min) && (maj > 1 || (maj == 1 && min >= 2))) {
		XRRScreenResources *res = XRRGetScreenResourcesCurrent(d, root);
		if (res) {
			RROutput prim = XRRGetOutputPrimary(d, root);
			RRCrtc used[64];
			int nused = 0;
			for (int i = 0; i < res->noutput && n < max; i++) {
				XRROutputInfo *oi = XRRGetOutputInfo(d, res, res->outputs[i]);
				if (!oi) continue;
				if (oi->connection == RR_Disconnected || !oi->crtc) {
					XRRFreeOutputInfo(oi);
					continue;
				}
				int dup = 0;
				for (int k = 0; k < nused; k++)
					if (used[k] == oi->crtc) dup = 1; // mirrored outputs share a CRTC: list once
				XRRCrtcInfo *ci = dup ? NULL : XRRGetCrtcInfo(d, res, oi->crtc);
				if (ci && ci->mode != None && ci->width > 0 && ci->height > 0) {
					if (nused < 64) used[nused++] = oi->crtc;
					wpr_display *o = &out[n++];
					memset(o, 0, sizeof(*o));
					o->id = (uint32_t)res->outputs[i];
					o->x = ci->x;
					o->y = ci->y;
					o->w = o->pw = (int32_t)ci->width;
					o->h = o->ph = (int32_t)ci->height;
					o->primary = res->outputs[i] == prim;
					o->refresh_hz = mode_hz(res, ci->mode);
					if (o->refresh_hz <= 0) o->refresh_hz = 60;
					size_t nl = (size_t)oi->nameLen < sizeof(o->name) - 1 ? (size_t)oi->nameLen : sizeof(o->name) - 1;
					memcpy(o->name, oi->name, nl);
					o->name[nl] = 0;
				}
				if (ci) XRRFreeCrtcInfo(ci);
				XRRFreeOutputInfo(oi);
			}
			XRRFreeScreenResources(res);
		}
	}
	if (n == 0) { // no RandR (or nothing lit): the whole X screen
		wpr_display *o = &out[0];
		memset(o, 0, sizeof(*o));
		o->id = 1;
		o->w = o->pw = DisplayWidth(d, scr);
		o->h = o->ph = DisplayHeight(d, scr);
		o->primary = 1;
		o->refresh_hz = 60;
		snprintf(o->name, sizeof o->name, "X screen %d", scr);
		return 1;
	}
	int hasPrim = 0;
	for (int i = 0; i < n; i++) hasPrim |= out[i].primary;
	if (!hasPrim) { // no primary set: the one at the origin, else the first
		int pick = 0;
		for (int i = 0; i < n; i++)
			if (out[i].x == 0 && out[i].y == 0) {
				pick = i;
				break;
			}
		out[pick].primary = 1;
	}
	return n;
}

int wprx_find_display(Display *d, uint32_t id, wpr_display *out) {
	wpr_display all[16];
	int n = wprx_displays(d, all, 16);
	if (n <= 0) return 0;
	int pick = -1;
	for (int i = 0; i < n; i++)
		if (id && all[i].id == id) pick = i;
	if (pick < 0)
		for (int i = 0; i < n; i++)
			if (all[i].primary) pick = i;
	if (pick < 0) pick = 0;
	*out = all[pick];
	return 1;
}

int wpr_list_displays(wpr_display *out, int max) {
	Display *d = q_lock();
	int n = d ? wprx_displays(d, out, max) : 0;
	q_unlock();
	return n;
}

int wpr_perm(int which) {
	wprx_init();
	if (wprx_is_wayland()) {
		// XWayland only exposes X clients: the desktop itself is not capturable and XTest
		// does not reach native Wayland windows. uinput works for input if permitted.
		return which == 1 && wprx_uinput_usable() ? 1 : 0;
	}
	Display *d = q_lock();
	int ok = 0;
	if (d) {
		if (which == 0) {
			ok = 1;
		} else {
			int a, b, c, e;
			ok = XTestQueryExtension(d, &a, &b, &c, &e) ? 1 : 0;
		}
	}
	q_unlock();
	if (!ok && which == 1 && wprx_uinput_usable()) ok = 1;
	return ok;
}

void wpr_perm_request(int which) {
	wprx_init();
	// X11 has no permission prompts. Explain what is missing instead.
	if (wprx_is_wayland()) {
		fprintf(stderr, "wpr: Wayland session detected. Screen capture needs an Xorg session (\"GNOME on Xorg\" / "
		                "\"Plasma (X11)\" at the login screen); input can use /dev/uinput (add the user to the 'input' "
		                "group or install the udev rule from docs/LINUX-HOST.md).\n");
	} else if (!getenv("DISPLAY")) {
		fprintf(stderr, "wpr: DISPLAY is not set; run the agent inside the desktop session (or export DISPLAY/XAUTHORITY).\n");
	} else if (which == 1) {
		fprintf(stderr, "wpr: the X server lacks the XTEST extension; input injection is unavailable.\n");
	}
}

// ---------------------------------------------------------------------------
// cursor: shape watcher (XFixes cursor-change events on a private connection)

typedef struct csess {
	struct csess *next;
	uintptr_t h;
	pthread_t thr;
	pthread_mutex_t cbmu; // serialises callbacks against stop
	int stop;
	int wake[2];
	Display *dpy;
	int xfixes_ev;
	uint64_t last_hash;
} csess;

static pthread_mutex_t g_cmu = PTHREAD_MUTEX_INITIALIZER;
static csess *g_curs;

static uint64_t fnv64(const uint8_t *p, size_t n, uint64_t h) {
	for (size_t i = 0; i < n; i++) {
		h ^= p[i];
		h *= 1099511628211ULL;
	}
	return h;
}

static void cursor_emit(csess *c) {
	XFixesCursorImage *ci = XFixesGetCursorImage(c->dpy);
	if (!ci) return;
	int w = ci->width, h = ci->height;
	if (w <= 0 || h <= 0 || w > 512 || h > 512) {
		XFree(ci);
		return;
	}
	const int S = WPR_CURSOR_SCALE;
	size_t n = (size_t)w * h;
	uint8_t *rgba = malloc(n * 4 * S * S);
	if (!rgba) {
		XFree(ci);
		return;
	}
	int any = 0;
	for (int y = 0; y < h; y++) {
		for (int x = 0; x < w; x++) {
			uint32_t p = (uint32_t)ci->pixels[(size_t)y * w + x]; // premultiplied ARGB in an unsigned long
			uint32_t a = p >> 24, r = (p >> 16) & 0xff, g = (p >> 8) & 0xff, b = p & 0xff;
			if (a) {
				any = 1;
				if (a < 255) {
					r = r * 255 / a;
					g = g * 255 / a;
					b = b * 255 / a;
					if (r > 255) r = 255;
					if (g > 255) g = 255;
					if (b > 255) b = 255;
				}
			} else {
				r = g = b = 0;
			}
			for (int dy = 0; dy < S; dy++) {
				uint8_t *o = rgba + (((size_t)(y * S + dy) * (w * S)) + (size_t)x * S) * 4;
				for (int dx = 0; dx < S; dx++, o += 4) {
					o[0] = (uint8_t)r;
					o[1] = (uint8_t)g;
					o[2] = (uint8_t)b;
					o[3] = (uint8_t)a;
				}
			}
		}
	}
	atomic_store(&wprx_cursor_hidden, any ? 0 : 1);
	size_t bytes = n * 4 * S * S;
	uint64_t hs = fnv64(rgba, bytes, 1469598103934665603ULL);
	hs ^= ((uint64_t)ci->xhot << 40) ^ ((uint64_t)ci->yhot << 20) ^ ((uint64_t)w << 8) ^ (uint64_t)h;
	if (hs != c->last_hash) {
		c->last_hash = hs;
		pthread_mutex_lock(&c->cbmu);
		if (!c->stop) wprOnCursor(c->h, rgba, w * S, h * S, ci->xhot * S, ci->yhot * S);
		pthread_mutex_unlock(&c->cbmu);
	}
	free(rgba);
	XFree(ci);
}

static void *cursor_thread(void *arg) {
	csess *c = arg;
	Window root = DefaultRootWindow(c->dpy);
	XFixesSelectCursorInput(c->dpy, root, XFixesDisplayCursorNotifyMask);
	XFlush(c->dpy);
	cursor_emit(c);
	struct pollfd pf[2] = {{.fd = ConnectionNumber(c->dpy), .events = POLLIN}, {.fd = c->wake[0], .events = POLLIN}};
	for (;;) {
		pthread_mutex_lock(&c->cbmu);
		int stop = c->stop;
		pthread_mutex_unlock(&c->cbmu);
		if (stop) break;
		int changed = 0;
		while (XPending(c->dpy)) {
			XEvent ev;
			XNextEvent(c->dpy, &ev);
			if (ev.type == c->xfixes_ev + XFixesCursorNotify) changed = 1;
		}
		if (changed) {
			cursor_emit(c);
			continue;
		}
		if (poll(pf, 2, 1000) < 0 && errno != EINTR) break;
		if (pf[1].revents) break;
	}
	return NULL;
}

int64_t wpr_cursor_start(uintptr_t h) {
	wprx_init();
	Display *d = wprx_open();
	if (!d) return 0;
	int ev, er;
	if (!XFixesQueryExtension(d, &ev, &er)) {
		XCloseDisplay(d);
		return 0;
	}
	int maj = 0, min = 0;
	XFixesQueryVersion(d, &maj, &min);
	csess *c = calloc(1, sizeof(*c));
	c->h = h;
	c->dpy = d;
	c->xfixes_ev = ev;
	pthread_mutex_init(&c->cbmu, NULL);
	if (pipe2(c->wake, O_CLOEXEC) != 0 || pthread_create(&c->thr, NULL, cursor_thread, c) != 0) {
		XCloseDisplay(d);
		free(c);
		return 0;
	}
	pthread_mutex_lock(&g_cmu);
	c->next = g_curs;
	g_curs = c;
	pthread_mutex_unlock(&g_cmu);
	return (int64_t)(uintptr_t)c;
}

void wpr_cursor_stop(int64_t s) {
	csess *c = (csess *)(uintptr_t)s, **pp;
	pthread_mutex_lock(&g_cmu);
	for (pp = &g_curs; *pp && *pp != c; pp = &(*pp)->next) {
	}
	if (!*pp) {
		pthread_mutex_unlock(&g_cmu);
		return;
	}
	*pp = c->next;
	pthread_mutex_unlock(&g_cmu);
	pthread_mutex_lock(&c->cbmu);
	c->stop = 1; // no callback can start after this point
	pthread_mutex_unlock(&c->cbmu);
	if (write(c->wake[1], "x", 1) < 0) {
	}
	if (pthread_equal(pthread_self(), c->thr)) { // stopped from inside its own callback
		pthread_detach(c->thr);
		return; // leaks the small struct + connection; never happens with the Go agent
	}
	pthread_join(c->thr, NULL);
	XCloseDisplay(c->dpy);
	close(c->wake[0]);
	close(c->wake[1]);
	pthread_mutex_destroy(&c->cbmu);
	free(c);
}

int wpr_cursor_pos(int32_t *x, int32_t *y, int32_t *visible) {
	Display *d = q_lock();
	int ok = 0;
	if (d) {
		Window rr, cr;
		int rx, ry, wx, wy;
		unsigned int mask;
		if (XQueryPointer(d, DefaultRootWindow(d), &rr, &cr, &rx, &ry, &wx, &wy, &mask)) {
			*x = rx;
			*y = ry;
			*visible = atomic_load(&wprx_cursor_hidden) ? 0 : 1;
			ok = 1;
		}
	}
	q_unlock();
	return ok;
}

// ---------------------------------------------------------------------------
// session helpers

// X11 has no way to blank the physical outputs while still capturing them (the root
// window *is* what the monitors show), so privacy mode is not supported.
int wpr_privacy(int on) {
	(void)on;
	return 0;
}

// Blocking local input would require disabling the physical XInput slave devices
// ("Device Enabled" = 0, which leaves the XTEST devices working). That survives a crash
// of the agent and would lock the local user out, so it is deliberately not offered.
int wpr_block_input(int on) {
	(void)on;
	return 0;
}

int wpr_power(int action) {
	wprx_init();
	const char *sh = NULL;
	switch (action) {
	case 0:
		sh = "if [ -n \"$XDG_SESSION_ID\" ]; then loginctl lock-session \"$XDG_SESSION_ID\" && exit 0; fi; "
		     "loginctl lock-session 2>/dev/null || xdg-screensaver lock 2>/dev/null || dm-tool lock 2>/dev/null || "
		     "gnome-screensaver-command -l 2>/dev/null || xscreensaver-command -lock";
		break;
	case 1:
		sh = "if [ -n \"$XDG_SESSION_ID\" ]; then loginctl terminate-session \"$XDG_SESSION_ID\" && exit 0; fi; "
		     "gnome-session-quit --logout --no-prompt 2>/dev/null || "
		     "qdbus org.kde.ksmserver /KSMServer logout 0 0 0 2>/dev/null || "
		     "xfce4-session-logout --logout 2>/dev/null || loginctl terminate-user \"$(id -un)\"";
		break;
	case 2: sh = "systemctl reboot"; break;
	case 3: sh = "systemctl poweroff"; break;
	case 4: sh = "systemctl suspend"; break;
	default: return 0; // no secure attention sequence on Linux
	}
	const char *argv[] = {"/bin/sh", "-c", sh, NULL};
	return wprx_spawn_detached(argv) == 0 ? 1 : 0;
}

void wpr_free(void *p) { free(p); }

// ---------------------------------------------------------------------------
// process helpers (posix_spawn: safe in a multithreaded Go process)

static void spawn_attrs(posix_spawnattr_t *at) {
	posix_spawnattr_init(at);
	sigset_t none, all;
	sigemptyset(&none);
	sigfillset(&all);
	sigdelset(&all, SIGKILL);
	sigdelset(&all, SIGSTOP);
	posix_spawnattr_setsigmask(at, &none);   // Go threads run with signals masked
	posix_spawnattr_setsigdefault(at, &all); // and with Go's handlers installed
	posix_spawnattr_setflags(at, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
}

static void *reaper(void *arg) {
	pid_t pid = (pid_t)(intptr_t)arg;
	int st;
	while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {
	}
	return NULL;
}

int wprx_spawn_detached(const char *const argv[]) {
	posix_spawnattr_t at;
	posix_spawn_file_actions_t fa;
	spawn_attrs(&at);
	posix_spawn_file_actions_init(&fa);
	posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
	posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
	if (!wprx_dbg) posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
	pid_t pid;
	int rc = posix_spawnp(&pid, argv[0], &fa, &at, (char *const *)argv, environ);
	posix_spawn_file_actions_destroy(&fa);
	posix_spawnattr_destroy(&at);
	if (rc != 0) return -1;
	pthread_t t;
	pthread_attr_t ta;
	pthread_attr_init(&ta);
	pthread_attr_setdetachstate(&ta, PTHREAD_CREATE_DETACHED);
	if (pthread_create(&t, &ta, reaper, (void *)(intptr_t)pid) != 0) {
		int st;
		waitpid(pid, &st, WNOHANG);
	}
	pthread_attr_destroy(&ta);
	return 0;
}

int wprx_run(const char *const argv[], const void *in, size_t inlen, uint8_t **out, size_t *outlen, size_t maxout,
             int timeout_ms) {
	int ip[2] = {-1, -1}, op[2] = {-1, -1};
	if (out) {
		*out = NULL;
		*outlen = 0;
	}
	if (in && pipe2(ip, O_CLOEXEC) != 0) return -1;
	if (out && pipe2(op, O_CLOEXEC) != 0) {
		if (in) {
			close(ip[0]);
			close(ip[1]);
		}
		return -1;
	}
	posix_spawnattr_t at;
	posix_spawn_file_actions_t fa;
	spawn_attrs(&at);
	posix_spawn_file_actions_init(&fa);
	if (in) posix_spawn_file_actions_adddup2(&fa, ip[0], 0);
	else posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
	if (out) posix_spawn_file_actions_adddup2(&fa, op[1], 1);
	else posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
	posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
	pid_t pid;
	int rc = posix_spawnp(&pid, argv[0], &fa, &at, (char *const *)argv, environ);
	posix_spawn_file_actions_destroy(&fa);
	posix_spawnattr_destroy(&at);
	if (in) close(ip[0]);
	if (out) close(op[1]);
	if (rc != 0) {
		if (in) close(ip[1]);
		if (out) close(op[0]);
		return -1;
	}
	int wfd = in ? ip[1] : -1, rfd = out ? op[0] : -1;
	if (wfd >= 0) fcntl(wfd, F_SETFL, O_NONBLOCK);
	size_t woff = 0, cap = 0, len = 0;
	uint8_t *buf = NULL;
	int64_t deadline = wpr_now_us() + (int64_t)timeout_ms * 1000;
	int failed = 0;
	if (wfd >= 0 && inlen == 0) {
		close(wfd);
		wfd = -1;
	}
	while (wfd >= 0 || rfd >= 0) {
		struct pollfd pf[2];
		int np = 0, wi = -1, ri = -1;
		if (wfd >= 0) {
			wi = np;
			pf[np++] = (struct pollfd){.fd = wfd, .events = POLLOUT};
		}
		if (rfd >= 0) {
			ri = np;
			pf[np++] = (struct pollfd){.fd = rfd, .events = POLLIN};
		}
		int left = (int)((deadline - wpr_now_us()) / 1000);
		if (left <= 0) {
			failed = 1;
			break;
		}
		int pr = poll(pf, np, left);
		if (pr < 0 && errno == EINTR) continue;
		if (pr <= 0) {
			failed = 1;
			break;
		}
		if (wi >= 0 && pf[wi].revents) {
			ssize_t k = write(wfd, (const uint8_t *)in + woff, inlen - woff);
			if (k > 0) woff += (size_t)k;
			if (k < 0 && errno != EAGAIN && errno != EINTR) woff = inlen; // EPIPE: child is gone
			if (woff >= inlen) {
				close(wfd);
				wfd = -1;
			}
		}
		if (ri >= 0 && pf[ri].revents) {
			if (cap - len < 65536) {
				size_t nc = cap ? cap * 2 : 65536;
				uint8_t *nb = realloc(buf, nc + 1);
				if (!nb) {
					failed = 1;
					break;
				}
				buf = nb;
				cap = nc;
			}
			ssize_t k = read(rfd, buf + len, cap - len);
			if (k > 0) {
				len += (size_t)k;
				if (len > maxout) {
					failed = 1;
					break;
				}
			} else if (k == 0 || (errno != EAGAIN && errno != EINTR)) {
				close(rfd);
				rfd = -1;
			}
		}
	}
	if (wfd >= 0) close(wfd);
	if (rfd >= 0) close(rfd);
	int st = 0, done = 0;
	while (!done) {
		pid_t r = waitpid(pid, &st, failed ? WNOHANG : 0);
		if (r == pid) {
			done = 1;
		} else if (r == 0 || (r < 0 && errno == EINTR)) {
			if (failed) {
				kill(pid, SIGKILL);
				failed = 2;
				while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {
				}
				done = 1;
			}
		} else {
			done = 1;
			st = -1;
		}
	}
	if (failed) {
		free(buf);
		return -1;
	}
	if (out) {
		if (!buf) buf = malloc(1);
		buf[len] = 0;
		*out = buf;
		*outlen = len;
	} else {
		free(buf);
	}
	return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}
