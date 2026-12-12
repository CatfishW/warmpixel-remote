//go:build windows

package native

/*
#include <stdlib.h>
void wpr_tray_run(const char *ui_url, int open_now);
int wpr_tray_show_ui(void);
void wpr_tray_stop(void);
void wpr_tray_status(const char *code, const char *pass, int online);
void wpr_tray_sessions(int n, int online);
void wpr_tray_notify(const char *title, const char *body);
*/
import "C"

import (
	"sync"
	"unsafe"
)

var (
	winTrayMu   sync.RWMutex
	winTrayOpen func()
)

//export wprWinTrayOpen
func wprWinTrayOpen() {
	winTrayMu.RLock()
	fn := winTrayOpen
	winTrayMu.RUnlock()
	if fn != nil {
		go fn()
	}
}

// WinTrayRun shows the Warmpixel Remote icon in the Windows notification area,
// hosts the native Win32 + WebView2 main window on the same STA UI thread, and
// runs the Win32 message loop until the user quits or WinTrayStop is called.
// onFallbackOpen is invoked only if WebView2 is unavailable or fails to start.
// Call from a runtime.LockOSThread() goroutine (typically main).
func WinTrayRun(uiURL string, openNow bool, onFallbackOpen func()) {
	winTrayMu.Lock()
	winTrayOpen = onFallbackOpen
	winTrayMu.Unlock()
	u := C.CString(uiURL)
	defer C.free(unsafe.Pointer(u))
	o := 0
	if openNow {
		o = 1
	}
	C.wpr_tray_run(u, C.int(o))
}

// WinTrayShowUI posts a message to the STA UI thread to show/raise the single
// desktop UI window (safe to call from any goroutine). Returns false if the
// tray UI loop is not active.
func WinTrayShowUI() bool {
	return C.wpr_tray_show_ui() != 0
}

// WinTrayStop removes the tray icon and exits the WinTrayRun message loop.
func WinTrayStop() {
	C.wpr_tray_stop()
}

// WinTrayStatus updates the tray tooltip and right-click copy items.
func WinTrayStatus(code, pass string, online bool) {
	c, p := C.CString(code), C.CString(pass)
	defer C.free(unsafe.Pointer(c))
	defer C.free(unsafe.Pointer(p))
	o := 0
	if online {
		o = 1
	}
	C.wpr_tray_status(c, p, C.int(o))
}

// WinTraySessions updates the tray tooltip to show active control sessions.
func WinTraySessions(n int, online bool) {
	o := 0
	if online {
		o = 1
	}
	C.wpr_tray_sessions(C.int(n), C.int(o))
}

// WinTrayNotify displays a balloon notification on the Windows tray icon.
func WinTrayNotify(title, body string) {
	t, b := C.CString(title), C.CString(body)
	defer C.free(unsafe.Pointer(t))
	defer C.free(unsafe.Pointer(b))
	C.wpr_tray_notify(t, b)
}
