//go:build linux && !android

// clip_linux.c — clipboard for native.h (Linux).
//
// Reading/writing goes through the standard tools (no clipboard-owner event loop of our
// own to keep alive): wl-clipboard on Wayland, else xclip, else xsel (text only).
// Change detection on X11 uses XFixes selection-owner notifications on a private
// connection (no polling, no processes); without XFixes it falls back to hashing the
// clipboard contents at most every 250 ms.
#define _GNU_SOURCE
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/extensions/Xfixes.h>

#include "wpr_linux.h"

enum { CB_NONE, CB_WL, CB_XCLIP, CB_XSEL };

static pthread_once_t g_cb_once = PTHREAD_ONCE_INIT;
static int g_tool;

static void detect(void) {
	wprx_init();
	const char *wd = getenv("WAYLAND_DISPLAY"), *xd = getenv("DISPLAY");
	if (wd && *wd && wprx_have_exe("wl-paste") && wprx_have_exe("wl-copy")) g_tool = CB_WL;
	else if (xd && *xd && wprx_have_exe("xclip")) g_tool = CB_XCLIP;
	else if (xd && *xd && wprx_have_exe("xsel")) g_tool = CB_XSEL;
	else g_tool = CB_NONE;
	WDBG("clipboard tool: %s\n", g_tool == CB_WL ? "wl-clipboard" : g_tool == CB_XCLIP ? "xclip" : g_tool == CB_XSEL ? "xsel" : "none (install xclip)");
}

static int tool(void) {
	pthread_once(&g_cb_once, detect);
	return g_tool;
}

char *wpr_clip_get_text(void) {
	static const char *wl[] = {"wl-paste", "--no-newline", "--type", "text", NULL};
	static const char *xc[] = {"xclip", "-selection", "clipboard", "-o", NULL};
	static const char *xs[] = {"xsel", "--clipboard", "--output", NULL};
	const char *const *argv = NULL;
	switch (tool()) {
	case CB_WL: argv = wl; break;
	case CB_XCLIP: argv = xc; break;
	case CB_XSEL: argv = xs; break;
	default: return NULL;
	}
	uint8_t *out = NULL;
	size_t n = 0;
	if (wprx_run(argv, NULL, 0, &out, &n, 16u << 20, 1000) != 0) {
		free(out);
		return NULL;
	}
	return (char *)out; // NUL-terminated by wprx_run
}

int wpr_clip_set_text(const char *utf8) {
	static const char *wl[] = {"wl-copy", "--type", "text/plain;charset=utf-8", NULL};
	static const char *xc[] = {"xclip", "-selection", "clipboard", "-i", NULL};
	static const char *xs[] = {"xsel", "--clipboard", "--input", NULL};
	const char *const *argv = NULL;
	switch (tool()) {
	case CB_WL: argv = wl; break;
	case CB_XCLIP: argv = xc; break;
	case CB_XSEL: argv = xs; break;
	default: return 0;
	}
	if (!utf8) utf8 = "";
	return wprx_run(argv, utf8, strlen(utf8), NULL, NULL, 0, 2000) == 0 ? 1 : 0;
}

uint8_t *wpr_clip_get_png(int *len) {
	static const char *wl[] = {"wl-paste", "--type", "image/png", NULL};
	static const char *xc[] = {"xclip", "-selection", "clipboard", "-t", "image/png", "-o", NULL};
	const char *const *argv = NULL;
	switch (tool()) {
	case CB_WL: argv = wl; break;
	case CB_XCLIP: argv = xc; break;
	default: return NULL; // xsel cannot do images
	}
	uint8_t *out = NULL;
	size_t n = 0;
	if (wprx_run(argv, NULL, 0, &out, &n, 32u << 20, 2000) != 0 || n < 8 || memcmp(out, "\x89PNG\r\n\x1a\n", 8) != 0) {
		free(out);
		return NULL;
	}
	if (len) *len = (int)n;
	return out;
}

int wpr_clip_set_png(const uint8_t *png, int len) {
	static const char *wl[] = {"wl-copy", "--type", "image/png", NULL};
	static const char *xc[] = {"xclip", "-selection", "clipboard", "-t", "image/png", "-i", NULL};
	const char *const *argv = NULL;
	switch (tool()) {
	case CB_WL: argv = wl; break;
	case CB_XCLIP: argv = xc; break;
	default: return 0;
	}
	if (!png || len <= 0) return 0;
	return wprx_run(argv, png, (size_t)len, NULL, NULL, 0, 3000) == 0 ? 1 : 0;
}

// ---- change sequence ----

static pthread_mutex_t g_smu = PTHREAD_MUTEX_INITIALIZER;
static Display *g_sd;
static int g_sd_state; // 0 untried, 1 XFixes active, 2 fall back to hashing
static int g_fx_ev;
static int64_t g_seq = 1, g_poll_t;
static uint64_t g_hash;

static uint64_t fnv(const uint8_t *p, size_t n, uint64_t h) {
	for (size_t i = 0; i < n; i++) {
		h ^= p[i];
		h *= 1099511628211ULL;
	}
	return h;
}

static uint64_t content_hash(void) {
	uint64_t h = 1469598103934665603ULL;
	char *t = wpr_clip_get_text();
	if (t) {
		h = fnv((const uint8_t *)t, strlen(t), h);
		free(t);
	} else {
		h ^= 0x9e3779b97f4a7c15ULL;
	}
	if (tool() == CB_WL) { // catches image-only changes too
		static const char *types[] = {"wl-paste", "--list-types", NULL};
		uint8_t *o = NULL;
		size_t n = 0;
		if (wprx_run(types, NULL, 0, &o, &n, 1 << 16, 500) == 0) h = fnv(o, n, h ^ 0xabcdef);
		free(o);
	}
	return h;
}

int64_t wpr_clip_seq(void) {
	wprx_init();
	pthread_mutex_lock(&g_smu);
	if (g_sd_state == 0) {
		g_sd_state = 2;
		if (!wprx_is_wayland() && (g_sd = wprx_open()) != NULL) {
			int er;
			if (XFixesQueryExtension(g_sd, &g_fx_ev, &er)) {
				int maj = 0, min = 0;
				XFixesQueryVersion(g_sd, &maj, &min);
				Atom clip = XInternAtom(g_sd, "CLIPBOARD", False);
				XFixesSelectSelectionInput(g_sd, DefaultRootWindow(g_sd), clip,
				                           XFixesSetSelectionOwnerNotifyMask | XFixesSelectionClientCloseNotifyMask);
				XSync(g_sd, False);
				g_sd_state = 1;
			} else {
				XCloseDisplay(g_sd);
				g_sd = NULL;
			}
		}
		if (g_sd_state == 2) g_hash = content_hash();
	}
	if (g_sd_state == 1) {
		while (XPending(g_sd)) {
			XEvent ev;
			XNextEvent(g_sd, &ev);
			if (ev.type == g_fx_ev + XFixesSelectionNotify) g_seq++;
		}
	} else if (tool() != CB_NONE) {
		int64_t now = wpr_now_us();
		if (now - g_poll_t >= 250000) {
			g_poll_t = now;
			uint64_t h = content_hash();
			if (h != g_hash) {
				g_hash = h;
				g_seq++;
			}
		}
	}
	int64_t s = g_seq;
	pthread_mutex_unlock(&g_smu);
	return s;
}
