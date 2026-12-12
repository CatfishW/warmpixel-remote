//go:build linux && !android

// input_linux.c — input injection for native.h (Linux).
//
// All wpr_* input calls only enqueue an event and return (sub-microsecond, any thread);
// one worker thread owns a private X connection and replays them in order with XTest
// (like the serial dispatch queue on macOS). Consecutive motion / wheel events are
// coalesced while the worker is busy, so a slow X server never builds up lag.
//
// Backends:
//   XTest   (default on X11): XTestFake{Motion,RelativeMotion,Button,Key}Event.
//   uinput  (Wayland sessions, or WPR_INPUT=uinput): kernel virtual keyboard/mouse +
//           an absolute pointer; works for every compositor but needs /dev/uinput access.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/uinput.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

#include <X11/XKBlib.h>
#include <X11/Xlib.h>
#include <X11/keysym.h>
#include <X11/extensions/XTest.h>

#include "wpr_linux.h"

enum { IN_ABS, IN_REL, IN_BTN, IN_WHEEL, IN_KEY, IN_TEXT, IN_RELEASE };

typedef struct {
	int type;
	int a, b;
	uint32_t id;
	double x, y;
	char *text;
} inev;

#define QCAP 4096
static inev g_q[QCAP];
static int g_qh, g_qt;
static pthread_mutex_t g_imu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_icv;
static pthread_once_t g_in_once = PTHREAD_ONCE_INIT;
static int g_backend; // 0 none, 1 XTest, 2 uinput

// ---------------------------------------------------------------------------
// XTest backend state (worker thread only)

static Display *X;
static uint8_t x_keys[32];    // pressed X keycodes
static uint32_t x_btns;       // pressed X buttons (bit = button number)
static int wheel_ax, wheel_ay; // pixel accumulators
static wpr_display x_disp[16];
static int x_ndisp;
static int64_t x_disp_t;

static XkbDescPtr g_xkb;
static int g_xkb_dirty = 1;
#define NSCRATCH 10
static int scr_kc[NSCRATCH], nscr, scr_next;
static KeySym scr_sym[NSCRATCH];
static int64_t scr_t[NSCRATCH];
static int64_t scr_last; // last remap (restore after idle)

static int wheel_step(void) {
	const char *v = getenv("WPR_WHEEL_STEP");
	int n = v ? atoi(v) : 0;
	return n > 0 ? n : 100; // DOM pixels per wheel notch
}

static void x_refresh_displays(void) {
	int64_t now = wpr_now_us();
	if (x_ndisp > 0 && now - x_disp_t < 1000000) return;
	x_ndisp = wprx_displays(X, x_disp, 16);
	x_disp_t = now;
}

static void x_abs(uint32_t id, double nx, double ny) {
	x_refresh_displays();
	if (x_ndisp <= 0) return;
	int pick = -1;
	for (int i = 0; i < x_ndisp; i++)
		if (id && x_disp[i].id == id) pick = i;
	if (pick < 0)
		for (int i = 0; i < x_ndisp; i++)
			if (x_disp[i].primary) pick = i;
	if (pick < 0) pick = 0;
	wpr_display *d = &x_disp[pick];
	if (nx < 0) nx = 0;
	if (ny < 0) ny = 0;
	if (nx > 0.99999) nx = 0.99999;
	if (ny > 0.99999) ny = 0.99999;
	XTestFakeMotionEvent(X, DefaultScreen(X), d->x + (int)(nx * d->w), d->y + (int)(ny * d->h), CurrentTime);
}

static int x_button_of(int b) {
	switch (b) {
	case 0: return 1;
	case 1: return 3;
	case 2: return 2;
	case 3: return 8; // back
	case 4: return 9; // forward
	default: return 0;
	}
}

static void x_button(int xb, int down) {
	if (xb <= 0 || xb > 31) return;
	if (down) x_btns |= 1u << xb;
	else if (!(x_btns & (1u << xb))) return; // never release what we did not press
	else x_btns &= ~(1u << xb);
	XTestFakeButtonEvent(X, (unsigned)xb, down ? True : False, CurrentTime);
}

static void x_click(int xb, int n) {
	for (int i = 0; i < n; i++) {
		XTestFakeButtonEvent(X, (unsigned)xb, True, CurrentTime);
		XTestFakeButtonEvent(X, (unsigned)xb, False, CurrentTime);
	}
}

static int notches(int *acc, int d, int step) {
	if ((d > 0 && *acc < 0) || (d < 0 && *acc > 0)) *acc = 0; // direction change: drop the remainder
	*acc += d;
	int n = *acc / step;
	*acc -= n * step;
	if (n > 20) n = 20;
	if (n < -20) n = -20;
	return n;
}

static void x_wheel(int dx, int dy) {
	int step = wheel_step();
	if (dy) {
		int n = notches(&wheel_ay, dy, step);
		if (n > 0) x_click(5, n); // down
		else if (n < 0) x_click(4, -n);
	}
	if (dx) {
		int n = notches(&wheel_ax, dx, step);
		if (n > 0) x_click(7, n); // right
		else if (n < 0) x_click(6, -n);
	}
}

static void x_key(int code, int down) {
	int kc = code + 8;
	if (code < 0 || kc > 255) return;
	if (down) x_keys[kc >> 3] |= (uint8_t)(1u << (kc & 7));
	else if (!(x_keys[kc >> 3] & (1u << (kc & 7)))) return;
	else x_keys[kc >> 3] &= (uint8_t)~(1u << (kc & 7));
	XTestFakeKeyEvent(X, (unsigned)kc, down ? True : False, CurrentTime);
}

static void x_release_all(void) {
	for (int kc = 8; kc < 256; kc++)
		if (x_keys[kc >> 3] & (1u << (kc & 7))) XTestFakeKeyEvent(X, (unsigned)kc, False, CurrentTime);
	memset(x_keys, 0, sizeof x_keys);
	for (int b = 1; b < 32; b++)
		if (x_btns & (1u << b)) XTestFakeButtonEvent(X, (unsigned)b, False, CurrentTime);
	x_btns = 0;
	wheel_ax = wheel_ay = 0;
}

// ---- text ----

static void xkb_refresh(void) {
	if (g_xkb) XkbFreeKeyboard(g_xkb, 0, True);
	g_xkb = XkbGetMap(X, XkbKeyTypesMask | XkbKeySymsMask | XkbModifierMapMask, XkbUseCoreKbd);
	g_xkb_dirty = 0;
	if (g_xkb && nscr == 0) { // spare keycodes with no symbols, highest first (xdotool technique)
		for (int kc = g_xkb->max_key_code; kc >= g_xkb->min_key_code && nscr < NSCRATCH; kc--)
			if (XkbKeyNumSyms(g_xkb, kc) == 0) scr_kc[nscr++] = kc;
		WDBG("input: %d spare keycodes for unmapped characters\n", nscr);
	}
}

static int is_scratch(int kc) {
	for (int i = 0; i < nscr; i++)
		if (scr_kc[i] == kc) return 1;
	return 0;
}

static int level_for(XkbKeyTypePtr t, unsigned mods) {
	for (int i = 0; i < t->map_count; i++)
		if (t->map[i].active && t->map[i].mods.mask == mods) return t->map[i].level;
	return 0;
}

static KeySym cp_keysym(uint32_t cp) {
	switch (cp) {
	case '\n':
	case '\r': return XK_Return;
	case '\t': return XK_Tab;
	case '\b': return XK_BackSpace;
	case 0x7f: return XK_Delete;
	case 0x1b: return XK_Escape;
	}
	if (cp < 0x20 || (cp >= 0x80 && cp < 0xa0)) return NoSymbol;
	if (cp < 0x100) return cp;
	return 0x01000000 | cp;
}

// Finds a keycode + modifiers that produce ks in the current group with the current
// modifier state. Returns 0 if only a remap can type it.
static int find_key(KeySym ks, int group, unsigned cur, int *kc_out, unsigned *mods_out) {
	if (!g_xkb) return 0;
	unsigned l3 = XkbKeysymToModifiers(X, XK_ISO_Level3_Shift);
	unsigned cands[4] = {0, ShiftMask, l3, ShiftMask | l3};
	int ncand = l3 ? 4 : 2;
	for (int kc = g_xkb->min_key_code; kc <= g_xkb->max_key_code; kc++) {
		int ng = XkbKeyNumGroups(g_xkb, kc);
		if (!ng || is_scratch(kc)) continue;
		int g = group % ng;
		int width = XkbKeyGroupWidth(g_xkb, kc, g);
		for (int lv = 0; lv < width; lv++) {
			if (XkbKeySymEntry(g_xkb, kc, lv, g) != ks) continue;
			XkbKeyTypePtr t = XkbKeyKeyType(g_xkb, kc, g);
			for (int c = 0; c < ncand; c++) {
				if (level_for(t, (cur | cands[c]) & t->mods.mask) == lv) {
					*kc_out = kc;
					*mods_out = cands[c] & ~cur;
					return 1;
				}
			}
		}
	}
	return 0;
}

static int scratch_for(KeySym ks) {
	for (int i = 0; i < nscr; i++)
		if (scr_sym[i] == ks) {
			scr_t[i] = wpr_now_us();
			return scr_kc[i];
		}
	if (!nscr) return 0;
	int i = scr_next;
	scr_next = (scr_next + 1) % nscr;
	// Clients fetch the new keymap lazily when they process the MappingNotify; do not
	// recycle a slot that may still be in flight.
	int64_t age = wpr_now_us() - scr_t[i];
	if (scr_sym[i] && age < 60000) {
		XSync(X, False);
		usleep((useconds_t)(60000 - age));
	}
	KeySym syms[2] = {ks, ks};
	XChangeKeyboardMapping(X, scr_kc[i], 2, syms, 1);
	scr_sym[i] = ks;
	scr_t[i] = scr_last = wpr_now_us();
	return scr_kc[i];
}

static void scratch_restore(void) {
	KeySym none[2] = {NoSymbol, NoSymbol};
	int any = 0;
	for (int i = 0; i < nscr; i++)
		if (scr_sym[i]) {
			XChangeKeyboardMapping(X, scr_kc[i], 2, none, 1);
			scr_sym[i] = 0;
			any = 1;
		}
	scr_last = 0;
	if (any) XFlush(X);
}

static void press_mods(unsigned mods, int down) {
	static const KeySym order[] = {XK_Shift_L, XK_ISO_Level3_Shift};
	unsigned masks[2] = {ShiftMask, XkbKeysymToModifiers(X, XK_ISO_Level3_Shift)};
	for (int i = 0; i < 2; i++) {
		if (!masks[i] || !(mods & masks[i])) continue;
		KeyCode kc = XKeysymToKeycode(X, order[i]);
		if (kc) XTestFakeKeyEvent(X, kc, down ? True : False, CurrentTime);
	}
}

static void x_text(const char *s) {
	if (g_xkb_dirty || !g_xkb) xkb_refresh();
	XkbStateRec st;
	memset(&st, 0, sizeof st);
	XkbGetState(X, XkbUseCoreKbd, &st);
	unsigned cur = st.mods;
	const uint8_t *p = (const uint8_t *)s;
	uint32_t prev = 0;
	while (*p) {
		uint32_t cp;
		int n = 1;
		if (p[0] < 0x80) cp = p[0];
		else if ((p[0] & 0xe0) == 0xc0 && p[1]) cp = ((p[0] & 0x1fu) << 6) | (p[1] & 0x3fu), n = 2;
		else if ((p[0] & 0xf0) == 0xe0 && p[1] && p[2]) cp = ((p[0] & 0x0fu) << 12) | ((p[1] & 0x3fu) << 6) | (p[2] & 0x3fu), n = 3;
		else if ((p[0] & 0xf8) == 0xf0 && p[1] && p[2] && p[3])
			cp = ((p[0] & 0x07u) << 18) | ((p[1] & 0x3fu) << 12) | ((p[2] & 0x3fu) << 6) | (p[3] & 0x3fu), n = 4;
		else cp = 0xfffd;
		p += n;
		if (cp == '\n' && prev == '\r') { // CRLF -> one Return
			prev = cp;
			continue;
		}
		prev = cp;
		KeySym ks = cp_keysym(cp);
		if (ks == NoSymbol) continue;
		int kc = 0;
		unsigned mods = 0;
		if (!find_key(ks, st.group, cur, &kc, &mods)) {
			kc = scratch_for(ks); // [ks, ks]: same symbol with or without Shift
			mods = 0;
		}
		if (!kc) continue;
		if (mods) press_mods(mods, 1);
		XTestFakeKeyEvent(X, (unsigned)kc, True, CurrentTime);
		XTestFakeKeyEvent(X, (unsigned)kc, False, CurrentTime);
		if (mods) press_mods(mods, 0);
	}
	XFlush(X);
}

// ---------------------------------------------------------------------------
// uinput backend (worker thread only)

static int u_kbd = -1, u_abs = -1;
static int u_hires_x, u_hires_y;
static uint8_t u_keys[96]; // pressed evdev codes < 768

int wprx_uinput_usable(void) { return access("/dev/uinput", W_OK) == 0; }

static int u_make(const char *name, int absolute) {
	int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK | O_CLOEXEC);
	if (fd < 0) return -1;
	ioctl(fd, UI_SET_EVBIT, EV_KEY);
	ioctl(fd, UI_SET_EVBIT, EV_SYN);
	if (absolute) {
		ioctl(fd, UI_SET_EVBIT, EV_ABS);
		ioctl(fd, UI_SET_ABSBIT, ABS_X);
		ioctl(fd, UI_SET_ABSBIT, ABS_Y);
		for (int b = BTN_LEFT; b <= BTN_EXTRA; b++) ioctl(fd, UI_SET_KEYBIT, b);
	} else {
		for (int k = 1; k < 256; k++) ioctl(fd, UI_SET_KEYBIT, k);
		for (int b = BTN_LEFT; b <= BTN_TASK; b++) ioctl(fd, UI_SET_KEYBIT, b);
		ioctl(fd, UI_SET_EVBIT, EV_REL);
		ioctl(fd, UI_SET_RELBIT, REL_X);
		ioctl(fd, UI_SET_RELBIT, REL_Y);
		ioctl(fd, UI_SET_RELBIT, REL_WHEEL);
		ioctl(fd, UI_SET_RELBIT, REL_HWHEEL);
#ifdef REL_WHEEL_HI_RES
		ioctl(fd, UI_SET_RELBIT, REL_WHEEL_HI_RES);
		ioctl(fd, UI_SET_RELBIT, REL_HWHEEL_HI_RES);
#endif
	}
	struct uinput_user_dev ud;
	memset(&ud, 0, sizeof ud);
	snprintf(ud.name, UINPUT_MAX_NAME_SIZE, "%s", name);
	ud.id.bustype = BUS_VIRTUAL;
	ud.id.vendor = 0x5750; // "WP"
	ud.id.product = absolute ? 2 : 1;
	ud.id.version = 1;
	if (absolute) {
		ud.absmin[ABS_X] = ud.absmin[ABS_Y] = 0;
		ud.absmax[ABS_X] = ud.absmax[ABS_Y] = 65535;
	}
	if (write(fd, &ud, sizeof ud) != (ssize_t)sizeof ud || ioctl(fd, UI_DEV_CREATE) < 0) {
		close(fd);
		return -1;
	}
	return fd;
}

static void u_emit(int fd, int type, int code, int val) {
	struct input_event ev;
	memset(&ev, 0, sizeof ev);
	ev.type = (unsigned short)type;
	ev.code = (unsigned short)code;
	ev.value = val;
	if (write(fd, &ev, sizeof ev) < 0) {
	}
}

static void u_syn(int fd) { u_emit(fd, EV_SYN, SYN_REPORT, 0); }

static int u_open(void) {
	u_kbd = u_make("Warmpixel Remote keyboard+mouse", 0);
	u_abs = u_make("Warmpixel Remote pointer", 1);
	if (u_kbd < 0 || u_abs < 0) {
		if (u_kbd >= 0) close(u_kbd);
		if (u_abs >= 0) close(u_abs);
		u_kbd = u_abs = -1;
		return -1;
	}
	usleep(200000); // give udev/libinput a moment to pick the devices up
	return 0;
}

static void u_key(int code, int down) {
	if (code <= 0 || code >= 768) return;
	if (down) u_keys[code >> 3] |= (uint8_t)(1u << (code & 7));
	else if (!(u_keys[code >> 3] & (1u << (code & 7)))) return;
	else u_keys[code >> 3] &= (uint8_t)~(1u << (code & 7));
	u_emit(u_kbd, EV_KEY, code, down ? 1 : 0);
	u_syn(u_kbd);
}

static void u_abs_move(uint32_t id, double nx, double ny) {
	// The absolute device spans the whole desktop; map display-relative coordinates
	// through the layout XWayland reports (falls back to a single display).
	wpr_display all[16];
	int n = X ? wprx_displays(X, all, 16) : 0;
	double gx = nx, gy = ny;
	if (n > 0) {
		int minx = all[0].x, miny = all[0].y, maxx = all[0].x + all[0].w, maxy = all[0].y + all[0].h, pick = -1;
		for (int i = 0; i < n; i++) {
			if (all[i].x < minx) minx = all[i].x;
			if (all[i].y < miny) miny = all[i].y;
			if (all[i].x + all[i].w > maxx) maxx = all[i].x + all[i].w;
			if (all[i].y + all[i].h > maxy) maxy = all[i].y + all[i].h;
			if ((id && all[i].id == id) || (pick < 0 && all[i].primary)) pick = i;
		}
		if (pick < 0) pick = 0;
		gx = (all[pick].x + nx * all[pick].w - minx) / (double)(maxx - minx);
		gy = (all[pick].y + ny * all[pick].h - miny) / (double)(maxy - miny);
	}
	if (gx < 0) gx = 0;
	if (gy < 0) gy = 0;
	if (gx > 1) gx = 1;
	if (gy > 1) gy = 1;
	u_emit(u_abs, EV_ABS, ABS_X, (int)(gx * 65535));
	u_emit(u_abs, EV_ABS, ABS_Y, (int)(gy * 65535));
	u_syn(u_abs);
}

static void u_wheel(int dx, int dy) {
	int step = wheel_step();
#ifdef REL_WHEEL_HI_RES
	// hi-res: 120 units per notch -> smooth scrolling in libinput >= 1.19
	if (dy) {
		u_hires_y += -dy * 120;
		int v = u_hires_y / step;
		u_hires_y -= v * step;
		if (v) u_emit(u_kbd, EV_REL, REL_WHEEL_HI_RES, v);
	}
	if (dx) {
		u_hires_x += dx * 120;
		int v = u_hires_x / step;
		u_hires_x -= v * step;
		if (v) u_emit(u_kbd, EV_REL, REL_HWHEEL_HI_RES, v);
	}
#endif
	if (dy) {
		int n = notches(&wheel_ay, dy, step);
		if (n) u_emit(u_kbd, EV_REL, REL_WHEEL, -n);
	}
	if (dx) {
		int n = notches(&wheel_ax, dx, step);
		if (n) u_emit(u_kbd, EV_REL, REL_HWHEEL, n);
	}
	u_syn(u_kbd);
}

// US-layout ASCII for uinput text (the compositor keymap is unknown to us).
static int u_ascii(uint32_t c, int *shift) {
	static const char *row = "1234567890";
	static const int digits[10] = {KEY_1, KEY_2, KEY_3, KEY_4, KEY_5, KEY_6, KEY_7, KEY_8, KEY_9, KEY_0};
	static const int letters[26] = {KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I, KEY_J, KEY_K, KEY_L, KEY_M,
	                                KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R, KEY_S, KEY_T, KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z};
	*shift = 0;
	if (c >= 'a' && c <= 'z') return letters[c - 'a'];
	if (c >= 'A' && c <= 'Z') {
		*shift = 1;
		return letters[c - 'A'];
	}
	const char *d = strchr(row, (int)c);
	if (c && d) return digits[d - row];
	static const struct {
		char c;
		int k, s;
	} t[] = {{' ', KEY_SPACE, 0},       {'\n', KEY_ENTER, 0},      {'\t', KEY_TAB, 0},         {'!', KEY_1, 1},
	         {'@', KEY_2, 1},           {'#', KEY_3, 1},           {'$', KEY_4, 1},            {'%', KEY_5, 1},
	         {'^', KEY_6, 1},           {'&', KEY_7, 1},           {'*', KEY_8, 1},            {'(', KEY_9, 1},
	         {')', KEY_0, 1},           {'-', KEY_MINUS, 0},       {'_', KEY_MINUS, 1},        {'=', KEY_EQUAL, 0},
	         {'+', KEY_EQUAL, 1},       {'[', KEY_LEFTBRACE, 0},   {'{', KEY_LEFTBRACE, 1},    {']', KEY_RIGHTBRACE, 0},
	         {'}', KEY_RIGHTBRACE, 1},  {'\\', KEY_BACKSLASH, 0},  {'|', KEY_BACKSLASH, 1},    {';', KEY_SEMICOLON, 0},
	         {':', KEY_SEMICOLON, 1},   {'\'', KEY_APOSTROPHE, 0}, {'"', KEY_APOSTROPHE, 1},   {'`', KEY_GRAVE, 0},
	         {'~', KEY_GRAVE, 1},       {',', KEY_COMMA, 0},       {'<', KEY_COMMA, 1},        {'.', KEY_DOT, 0},
	         {'>', KEY_DOT, 1},         {'/', KEY_SLASH, 0},       {'?', KEY_SLASH, 1},        {'\b', KEY_BACKSPACE, 0}};
	for (size_t i = 0; i < sizeof t / sizeof t[0]; i++)
		if ((uint32_t)(uint8_t)t[i].c == c) {
			*shift = t[i].s;
			return t[i].k;
		}
	return 0;
}

static void u_text(const char *s) {
	for (const uint8_t *p = (const uint8_t *)s; *p; p++) {
		if (*p >= 0x80) continue; // non-ASCII cannot be typed without knowing the keymap
		uint32_t c = *p == '\r' ? '\n' : *p;
		if (*p == '\r' && p[1] == '\n') continue;
		int sh, k = u_ascii(c, &sh);
		if (!k) continue;
		if (sh) u_emit(u_kbd, EV_KEY, KEY_LEFTSHIFT, 1);
		u_emit(u_kbd, EV_KEY, k, 1);
		u_syn(u_kbd);
		u_emit(u_kbd, EV_KEY, k, 0);
		if (sh) u_emit(u_kbd, EV_KEY, KEY_LEFTSHIFT, 0);
		u_syn(u_kbd);
	}
}

static void u_release_all(void) {
	for (int c = 1; c < 768; c++)
		if (u_keys[c >> 3] & (1u << (c & 7))) u_emit(u_kbd, EV_KEY, c, 0);
	memset(u_keys, 0, sizeof u_keys);
	u_syn(u_kbd);
	wheel_ax = wheel_ay = 0;
}

static int u_btn_of(int b) {
	switch (b) {
	case 0: return BTN_LEFT;
	case 1: return BTN_RIGHT;
	case 2: return BTN_MIDDLE;
	case 3: return BTN_SIDE;
	case 4: return BTN_EXTRA;
	default: return 0;
	}
}

// ---------------------------------------------------------------------------
// worker

static void handle(inev *e) {
	if (g_backend == 1) {
		switch (e->type) {
		case IN_ABS: x_abs(e->id, e->x, e->y); break;
		case IN_REL: XTestFakeRelativeMotionEvent(X, e->a, e->b, CurrentTime); break;
		case IN_BTN: x_button(x_button_of(e->a), e->b); break;
		case IN_WHEEL: x_wheel(e->a, e->b); break;
		case IN_KEY: x_key(e->a, e->b); break;
		case IN_TEXT: x_text(e->text); break;
		case IN_RELEASE: x_release_all(); break;
		}
		XFlush(X);
	} else if (g_backend == 2) {
		switch (e->type) {
		case IN_ABS: u_abs_move(e->id, e->x, e->y); break;
		case IN_REL:
			u_emit(u_kbd, EV_REL, REL_X, e->a);
			u_emit(u_kbd, EV_REL, REL_Y, e->b);
			u_syn(u_kbd);
			break;
		case IN_BTN: u_key(u_btn_of(e->a), e->b); break;
		case IN_WHEEL: u_wheel(e->a, e->b); break;
		case IN_KEY: u_key(e->a, e->b); break;
		case IN_TEXT: u_text(e->text); break;
		case IN_RELEASE: u_release_all(); break;
		}
	}
}

static void *in_thread(void *arg) {
	(void)arg;
	prctl(PR_SET_NAME, "wpr-input", 0, 0, 0);
	for (;;) {
		pthread_mutex_lock(&g_imu);
		while (g_qh == g_qt) {
			if (scr_last && g_backend == 1) { // restore borrowed keycodes after 2 s idle
				int64_t dl = scr_last + 2000000;
				if (wpr_now_us() >= dl) {
					pthread_mutex_unlock(&g_imu);
					scratch_restore();
					pthread_mutex_lock(&g_imu);
					continue;
				}
				struct timespec ts = {.tv_sec = dl / 1000000, .tv_nsec = (dl % 1000000) * 1000};
				pthread_cond_timedwait(&g_icv, &g_imu, &ts);
			} else {
				pthread_cond_wait(&g_icv, &g_imu);
			}
		}
		inev e = g_q[g_qh];
		g_qh = (g_qh + 1) % QCAP;
		pthread_mutex_unlock(&g_imu);
		if (g_backend == 1) { // keymap changes (layout switch / our own remaps) -> refetch lazily
			while (XPending(X)) {
				XEvent ev;
				XNextEvent(X, &ev);
				if (ev.type == MappingNotify) {
					XRefreshKeyboardMapping(&ev.xmapping);
					g_xkb_dirty = 1;
				}
			}
		}
		handle(&e);
		free(e.text);
	}
	return NULL;
}

static void in_start(void) {
	wprx_init();
	pthread_condattr_t ca;
	pthread_condattr_init(&ca);
	pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
	pthread_cond_init(&g_icv, &ca);
	pthread_condattr_destroy(&ca);
	const char *want = getenv("WPR_INPUT");
	int prefer_u = (want && !strcmp(want, "uinput")) || (wprx_is_wayland() && !(want && !strcmp(want, "xtest")));
	X = wprx_open();
	int a, b, c, d;
	int xtest = X && XTestQueryExtension(X, &a, &b, &c, &d);
	if (xtest) XTestGrabControl(X, True); // keep working while another client grabs the server
	if (prefer_u && wprx_uinput_usable() && u_open() == 0) {
		g_backend = 2;
	} else if (xtest) {
		g_backend = 1;
	} else if (wprx_uinput_usable() && u_open() == 0) {
		g_backend = 2;
	}
	WDBG("input backend: %s\n", g_backend == 1 ? "XTest" : g_backend == 2 ? "uinput" : "none");
	if (g_backend == 0) return;
	pthread_t t;
	pthread_attr_t ta;
	pthread_attr_init(&ta);
	pthread_attr_setdetachstate(&ta, PTHREAD_CREATE_DETACHED);
	if (pthread_create(&t, &ta, in_thread, NULL) != 0) g_backend = 0;
	pthread_attr_destroy(&ta);
}

static void push(inev e) {
	pthread_once(&g_in_once, in_start);
	if (!g_backend) {
		free(e.text);
		return;
	}
	pthread_mutex_lock(&g_imu);
	if (g_qh != g_qt) { // coalesce with the newest queued event while the worker is behind
		inev *last = &g_q[(g_qt - 1 + QCAP) % QCAP];
		if (e.type == IN_ABS && last->type == IN_ABS && last->id == e.id) {
			last->x = e.x;
			last->y = e.y;
			pthread_mutex_unlock(&g_imu);
			return;
		}
		if ((e.type == IN_REL || e.type == IN_WHEEL) && last->type == e.type) {
			last->a += e.a;
			last->b += e.b;
			pthread_mutex_unlock(&g_imu);
			return;
		}
	}
	int next = (g_qt + 1) % QCAP;
	if (next == g_qh) { // queue full (X server stuck): drop
		pthread_mutex_unlock(&g_imu);
		free(e.text);
		return;
	}
	g_q[g_qt] = e;
	g_qt = next;
	pthread_cond_signal(&g_icv);
	pthread_mutex_unlock(&g_imu);
}

void wpr_mouse_abs(uint32_t display_id, double nx, double ny) {
	push((inev){.type = IN_ABS, .id = display_id, .x = nx, .y = ny});
}

void wpr_mouse_rel(int32_t dx, int32_t dy) {
	if (dx || dy) push((inev){.type = IN_REL, .a = dx, .b = dy});
}

void wpr_mouse_button(int button, int down) { push((inev){.type = IN_BTN, .a = button, .b = down ? 1 : 0}); }

void wpr_mouse_wheel(int32_t dx, int32_t dy) {
	if (dx || dy) push((inev){.type = IN_WHEEL, .a = dx, .b = dy});
}

void wpr_key(uint32_t code, int down) { push((inev){.type = IN_KEY, .a = (int)code, .b = down ? 1 : 0}); }

void wpr_text(const char *utf8) {
	if (!utf8 || !*utf8) return;
	char *t = strdup(utf8);
	if (t) push((inev){.type = IN_TEXT, .text = t});
}

void wpr_release_all(void) { push((inev){.type = IN_RELEASE}); }
