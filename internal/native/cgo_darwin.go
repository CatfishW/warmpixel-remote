package native

/*
#cgo CFLAGS: -fobjc-arc -mmacosx-version-min=13.0 -Wno-unguarded-availability-new
#cgo LDFLAGS: -mmacosx-version-min=13.0 -framework Foundation -framework AppKit -framework ScreenCaptureKit -framework VideoToolbox -framework CoreMedia -framework CoreVideo -framework CoreGraphics -framework ApplicationServices -framework IOSurface -framework WebKit
void wpr_run_main_loop(void);
void wpr_app_run(const char *url, int show);
void wpr_app_status(const char *code, const char *pass, int online);
void wpr_app_notify(const char *title, const char *body);
void wpr_app_sessions(int n, int online);
#include <stdlib.h>
*/
import "C"

import "unsafe"

// RunMainLoop runs the AppKit event loop on the calling (main) thread. Needed
// for the privacy shield windows; call it from main() after runtime.LockOSThread.
func RunMainLoop() { C.wpr_run_main_loop() }

// AppRun shows the desktop window (WKWebView on url) and runs AppKit on the main thread.
func AppRun(url string, show bool) {
	cs := C.CString(url)
	defer C.free(unsafe.Pointer(cs))
	s := 0
	if show {
		s = 1
	}
	C.wpr_app_run(cs, C.int(s))
}

// AppStatus updates the menu-bar item.
func AppStatus(code, pass string, online bool) {
	c, p := C.CString(code), C.CString(pass)
	defer C.free(unsafe.Pointer(c))
	defer C.free(unsafe.Pointer(p))
	o := 0
	if online {
		o = 1
	}
	C.wpr_app_status(c, p, C.int(o))
}

// AppNotify raises the window and posts a notification.
func AppNotify(title, body string) {
	t, b := C.CString(title), C.CString(body)
	defer C.free(unsafe.Pointer(t))
	defer C.free(unsafe.Pointer(b))
	C.wpr_app_notify(t, b)
}

// AppSessions switches the menu-bar icon to "being controlled" while n > 0.
func AppSessions(n int, online bool) {
	o := 0
	if online {
		o = 1
	}
	C.wpr_app_sessions(C.int(n), C.int(o))
}
