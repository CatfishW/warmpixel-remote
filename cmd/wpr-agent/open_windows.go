package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	openUICooldown = 2500 * time.Millisecond

	gwOwner        = 4
	gwlExStyle     = -20
	wsExToolWindow = 0x00000080
	swShow         = 5
	swRestore      = 9
)

var (
	user32DLL                    = windows.NewLazySystemDLL("user32.dll")
	kernel32DLL                  = windows.NewLazySystemDLL("kernel32.dll")
	procEnumWindows              = user32DLL.NewProc("EnumWindows")
	procIsWindowVisible          = user32DLL.NewProc("IsWindowVisible")
	procGetWindow                = user32DLL.NewProc("GetWindow")
	procGetWindowLongPtrW        = user32DLL.NewProc("GetWindowLongPtrW")
	procGetWindowLongW           = user32DLL.NewProc("GetWindowLongW")
	procGetWindowThreadProcessId = user32DLL.NewProc("GetWindowThreadProcessId")
	procGetClassNameW            = user32DLL.NewProc("GetClassNameW")
	procGetWindowTextW           = user32DLL.NewProc("GetWindowTextW")
	procIsIconic                 = user32DLL.NewProc("IsIconic")
	procShowWindow               = user32DLL.NewProc("ShowWindow")
	procAllowSetForegroundWindow = user32DLL.NewProc("AllowSetForegroundWindow")
	procGetForegroundWindow      = user32DLL.NewProc("GetForegroundWindow")
	procAttachThreadInput        = user32DLL.NewProc("AttachThreadInput")
	procSetForegroundWindow      = user32DLL.NewProc("SetForegroundWindow")
	procBringWindowToTop         = user32DLL.NewProc("BringWindowToTop")
	procGetCurrentThreadId       = kernel32DLL.NewProc("GetCurrentThreadId")

	openUIMu          sync.Mutex
	lastLaunch        time.Time
	nowFunc           = time.Now
	focusWindowFunc   = focusExistingUIWindow
	launchBrowserFunc = launchAppWindow

	enumOnce     sync.Once
	enumCB       uintptr
	enumSelfPID  uint32
	enumFoundWnd uintptr
	enumFoundPID uint32
)

// isWarmpixelAppWindow reports whether a top-level Win32 window belongs to an
// existing Edge/Chrome --app instance of Warmpixel Remote.
func isWarmpixelAppWindow(className, title string, visible, hasOwner, isToolWindow bool, pid, selfPID uint32) bool {
	if !visible || hasOwner || isToolWindow {
		return false
	}
	if pid == 0 || pid == selfPID {
		return false
	}
	if className != "Chrome_WidgetWin_1" {
		return false
	}
	return strings.TrimSpace(title) == "Warmpixel Remote"
}

func getWindowExStyle(hwnd uintptr) uintptr {
	idx := int32(gwlExStyle)
	if procGetWindowLongPtrW.Find() == nil {
		v, _, _ := procGetWindowLongPtrW.Call(hwnd, uintptr(idx))
		return v
	}
	v, _, _ := procGetWindowLongW.Call(hwnd, uintptr(idx))
	return v
}

func enumUIWindowsProc(hwnd, _ uintptr) uintptr {
	vis, _, _ := procIsWindowVisible.Call(hwnd)
	if vis == 0 {
		return 1
	}
	owner, _, _ := procGetWindow.Call(hwnd, gwOwner)
	hasOwner := owner != 0
	isTool := (getWindowExStyle(hwnd) & wsExToolWindow) != 0

	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))

	var clsBuf [128]uint16
	cn, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&clsBuf[0])), uintptr(len(clsBuf)))
	cls := windows.UTF16ToString(clsBuf[:cn])

	var titleBuf [256]uint16
	tn, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&titleBuf[0])), uintptr(len(titleBuf)))
	title := windows.UTF16ToString(titleBuf[:tn])

	if isWarmpixelAppWindow(cls, title, true, hasOwner, isTool, pid, enumSelfPID) {
		enumFoundWnd = hwnd
		enumFoundPID = pid
		return 0
	}
	return 1
}

// focusExistingUIWindow finds an existing Warmpixel Remote Edge/Chrome --app
// window and brings it to the foreground. Caller must hold openUIMu.
func focusExistingUIWindow() bool {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	enumOnce.Do(func() {
		enumCB = syscall.NewCallback(enumUIWindowsProc)
	})
	enumSelfPID = uint32(os.Getpid())
	enumFoundWnd = 0
	enumFoundPID = 0

	procEnumWindows.Call(enumCB, 0)
	if enumFoundWnd == 0 {
		return false
	}

	hwnd := enumFoundWnd
	pid := enumFoundPID

	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	} else {
		procShowWindow.Call(hwnd, swShow)
	}
	procAllowSetForegroundWindow.Call(uintptr(pid))

	curTID, _, _ := procGetCurrentThreadId.Call()
	fgWnd, _, _ := procGetForegroundWindow.Call()
	var fgTID uintptr
	if fgWnd != 0 {
		fgTID, _, _ = procGetWindowThreadProcessId.Call(fgWnd, 0)
	}
	attached := false
	if fgTID != 0 && fgTID != curTID {
		if ok, _, _ := procAttachThreadInput.Call(fgTID, curTID, 1); ok != 0 {
			attached = true
		}
	}
	procSetForegroundWindow.Call(hwnd)
	procBringWindowToTop.Call(hwnd)
	if attached {
		procAttachThreadInput.Call(fgTID, curTID, 0)
	}
	return true
}

func launchAppWindow(u string) {
	cands := []string{
		filepath.Join(os.Getenv("ProgramFiles(x86)"), `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(os.Getenv("ProgramFiles"), `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(os.Getenv("ProgramFiles"), `Google\Chrome\Application\chrome.exe`),
		filepath.Join(os.Getenv("LocalAppData"), `Google\Chrome\Application\chrome.exe`),
	}
	profile := filepath.Join(os.Getenv("LocalAppData"), "Warmpixel Remote", "ui-profile")
	for _, c := range cands {
		if _, err := os.Stat(c); err == nil {
			if exec.Command(c, "--app="+u, "--user-data-dir="+profile, "--window-size=1120,760", "--no-first-run").Start() == nil {
				return
			}
		}
	}
	exec.Command("rundll32", "url.dll,FileProtocolHandler", u).Start()
}

// openURL shows the UI as an app window (Edge/Chrome --app), else the default
// browser. Serialized with existing-window focus and a cold-launch cooldown so
// repeated clicks never spawn duplicate windows.
func openURL(u string) {
	openUIMu.Lock()
	defer openUIMu.Unlock()

	if focusWindowFunc() {
		return
	}
	now := nowFunc()
	if !lastLaunch.IsZero() && now.Sub(lastLaunch) < openUICooldown {
		return
	}
	lastLaunch = now
	launchBrowserFunc(u)
}
