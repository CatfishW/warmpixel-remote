// wpr_linux.h — internal helpers shared by the Linux implementation of native.h
// (native_linux.c, video_linux.c, input_linux.c, audio_linux.c, clip_linux.c).
// Not part of the public contract.
#ifndef WPR_LINUX_H
#define WPR_LINUX_H

#include <X11/Xlib.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include "native.h"

extern int wprx_dbg; // WPR_DEBUG set
#define WDBG(...)                                           \
	do {                                                    \
		if (wprx_dbg) fprintf(stderr, "wpr: " __VA_ARGS__); \
	} while (0)

void wprx_init(void);                 // idempotent: XInitThreads, X error handler, env
Display *wprx_open(void);             // new X connection, or NULL (no DISPLAY / cannot connect)
void wprx_trap(void);                 // start collecting X errors raised on this thread
int wprx_untrap(Display *d, int sync); // stop; returns the first X error code seen (0 = none)
int wprx_displays(Display *d, wpr_display *out, int max);
int wprx_find_display(Display *d, uint32_t id, wpr_display *out); // unknown id / 0 -> primary
int wprx_is_wayland(void);             // Wayland session (our X connection is XWayland)
int wprx_ncpu(void);
int wprx_have_exe(const char *name);   // found in $PATH
// Runs argv (PATH lookup), optionally feeding `in` on stdin and collecting stdout into a
// malloc'd buffer (*out, *outlen). Returns the exit status (0 = ok) or -1 on spawn error / timeout.
int wprx_run(const char *const argv[], const void *in, size_t inlen, uint8_t **out, size_t *outlen, size_t maxout,
             int timeout_ms);
int wprx_spawn_detached(const char *const argv[]); // fire and forget (reaped by a helper thread)

extern _Atomic int wprx_cursor_hidden; // last seen cursor image was fully transparent

// input_linux.c: uinput fallback availability (Wayland sessions)
int wprx_uinput_usable(void);

#endif
