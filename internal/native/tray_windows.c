// tray_windows.c — native Windows notification area (system tray) icon for wpr-agent.
//
// Shows the embedded Warmpixel Remote app icon (resource ID 1) in the taskbar
// notification area with live online / offline / being-controlled tooltips,
// left-click to open the main window, right-click menu to copy device code /
// verification code or quit cleanly, and balloon notifications for manual
// connection requests. Survives explorer.exe restarts via TaskbarCreated.

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <ole2.h>
#include <shellapi.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "native.h"

#ifndef DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
#define DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 ((DPI_AWARENESS_CONTEXT)-4)
#endif
#ifndef DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE
#define DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE ((DPI_AWARENESS_CONTEXT)-3)
#endif

typedef BOOL(WINAPI *pfn_SetProcessDpiAwarenessContext)(DPI_AWARENESS_CONTEXT);

// Native main window lifecycle implemented in window_windows.c (same STA UI thread).
extern void wpr_log(const char *fmt, ...);
extern void wpr_win_ui_init(const char *url, int open_now);
extern void wpr_win_ui_show(void);
extern void wpr_win_ui_destroy(void);

#define WPR_TRAY_ID 1
#define WPR_TRAY_MSG (WM_APP + 1)
#define WPR_TRAY_UPDATE (WM_APP + 2)
#define WPR_TRAY_NOTIFY (WM_APP + 3)
#define WPR_TRAY_STOP (WM_APP + 4)
#define WPR_TRAY_SHOW_UI (WM_APP + 5)

#define IDM_STATUS 1000
#define IDM_OPEN 1001
#define IDM_COPY_CODE 1002
#define IDM_COPY_PASS 1003
#define IDM_QUIT 1004

static SRWLOCK g_tray_lock = SRWLOCK_INIT;
static HWND g_tray_hwnd = NULL;
static UINT g_taskbar_created = 0;
static HICON g_tray_icon = NULL;
static int g_tray_icon_owned = 0;
static int g_tray_added = 0;
static ULONGLONG g_last_open_tick = 0;

static char g_code_fmt[64];
static char g_code_raw[64];
static char g_pass[64];
static int g_online = 0;
static int g_sessions = 0;
static char g_notify_title[128];
static char g_notify_body[512];
static int g_notify_pending = 0;

static void copy_str(char *dst, size_t cap, const char *src) {
	if (!dst || cap == 0) return;
	if (!src) {
		dst[0] = 0;
		return;
	}
	size_t n = strlen(src);
	if (n >= cap) n = cap - 1;
	memcpy(dst, src, n);
	dst[n] = 0;
}

static void strip_spaces(char *dst, size_t cap, const char *src) {
	if (!dst || cap == 0) return;
	size_t j = 0;
	if (src) {
		for (size_t i = 0; src[i] && j + 1 < cap; i++) {
			if (src[i] != ' ' && src[i] != '\t' && src[i] != '\r' && src[i] != '\n') {
				dst[j++] = src[i];
			}
		}
	}
	dst[j] = 0;
}

static void utf8_to_wide(const char *src, WCHAR *dst, int dst_cap) {
	if (!dst || dst_cap <= 0) return;
	dst[0] = 0;
	if (!src || !src[0]) return;
	int n = MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, dst_cap);
	if (n <= 0) {
		int slen = (int)strlen(src);
		// Fall back to truncating at UTF-8 codepoint boundary.
		while (slen > 0) {
			n = MultiByteToWideChar(CP_UTF8, 0, src, slen, dst, dst_cap - 1);
			if (n > 0) {
				dst[n] = 0;
				break;
			}
			slen--;
			while (slen > 0 && ((unsigned char)src[slen] & 0xC0) == 0x80) slen--;
		}
	}
	dst[dst_cap - 1] = 0;
}

static void fill_tooltip(WCHAR *tip, int tip_cap) {
	char code[64];
	int online = 0, sessions = 0;
	AcquireSRWLockShared(&g_tray_lock);
	copy_str(code, sizeof code, g_code_fmt);
	online = g_online;
	sessions = g_sessions;
	ReleaseSRWLockShared(&g_tray_lock);

	char buf[256];
	if (sessions > 0) {
		snprintf(buf, sizeof buf, "Warmpixel Remote · %d 人正在远控本机", sessions);
	} else if (online && code[0]) {
		snprintf(buf, sizeof buf, "Warmpixel Remote · 在线\n设备代码: %s", code);
	} else if (online) {
		snprintf(buf, sizeof buf, "Warmpixel Remote · 在线");
	} else {
		snprintf(buf, sizeof buf, "Warmpixel Remote · 离线");
	}
	utf8_to_wide(buf, tip, tip_cap);
}

static void tray_add(HWND hwnd) {
	NOTIFYICONDATAW nid;
	ZeroMemory(&nid, sizeof nid);
	nid.cbSize = sizeof nid;
	nid.hWnd = hwnd;
	nid.uID = WPR_TRAY_ID;
	nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
	nid.uCallbackMessage = WPR_TRAY_MSG;
	nid.hIcon = g_tray_icon;
	fill_tooltip(nid.szTip, (int)(sizeof(nid.szTip) / sizeof(nid.szTip[0])));
	if (Shell_NotifyIconW(NIM_ADD, &nid)) {
		g_tray_added = 1;
	}
}

static void tray_update(HWND hwnd) {
	if (!g_tray_added) {
		tray_add(hwnd);
		return;
	}
	NOTIFYICONDATAW nid;
	ZeroMemory(&nid, sizeof nid);
	nid.cbSize = sizeof nid;
	nid.hWnd = hwnd;
	nid.uID = WPR_TRAY_ID;
	nid.uFlags = NIF_ICON | NIF_TIP;
	nid.hIcon = g_tray_icon;
	fill_tooltip(nid.szTip, (int)(sizeof(nid.szTip) / sizeof(nid.szTip[0])));
	if (!Shell_NotifyIconW(NIM_MODIFY, &nid)) {
		g_tray_added = 0;
		tray_add(hwnd);
	}
}

static void tray_remove(HWND hwnd) {
	if (!g_tray_added) return;
	NOTIFYICONDATAW nid;
	ZeroMemory(&nid, sizeof nid);
	nid.cbSize = sizeof nid;
	nid.hWnd = hwnd;
	nid.uID = WPR_TRAY_ID;
	Shell_NotifyIconW(NIM_DELETE, &nid);
	g_tray_added = 0;
}

static void tray_show_balloon(HWND hwnd) {
	char title[128], body[512];
	int pending = 0;
	AcquireSRWLockExclusive(&g_tray_lock);
	pending = g_notify_pending;
	if (pending) {
		copy_str(title, sizeof title, g_notify_title);
		copy_str(body, sizeof body, g_notify_body);
		g_notify_pending = 0;
	}
	ReleaseSRWLockExclusive(&g_tray_lock);
	if (!pending) return;

	if (!g_tray_added) tray_add(hwnd);
	NOTIFYICONDATAW nid;
	ZeroMemory(&nid, sizeof nid);
	nid.cbSize = sizeof nid;
	nid.hWnd = hwnd;
	nid.uID = WPR_TRAY_ID;
	nid.uFlags = NIF_INFO;
	nid.dwInfoFlags = NIIF_INFO;
	utf8_to_wide(title, nid.szInfoTitle, (int)(sizeof(nid.szInfoTitle) / sizeof(nid.szInfoTitle[0])));
	utf8_to_wide(body, nid.szInfo, (int)(sizeof(nid.szInfo) / sizeof(nid.szInfo[0])));
	Shell_NotifyIconW(NIM_MODIFY, &nid);
}

static void tray_open_debounced(void) {
	ULONGLONG now = GetTickCount64();
	if (g_last_open_tick && (now - g_last_open_tick < 250)) return;
	g_last_open_tick = now;
	wpr_win_ui_show();
}

static void tray_show_menu(HWND hwnd) {
	char code_fmt[64], code_raw[64], pass[64];
	int online = 0, sessions = 0;
	AcquireSRWLockShared(&g_tray_lock);
	copy_str(code_fmt, sizeof code_fmt, g_code_fmt);
	copy_str(code_raw, sizeof code_raw, g_code_raw);
	copy_str(pass, sizeof pass, g_pass);
	online = g_online;
	sessions = g_sessions;
	ReleaseSRWLockShared(&g_tray_lock);

	HMENU menu = CreatePopupMenu();
	if (!menu) return;

	char status_utf8[128];
	if (sessions > 0) {
		snprintf(status_utf8, sizeof status_utf8, "状态：正在被远控 (%d)", sessions);
	} else if (online) {
		snprintf(status_utf8, sizeof status_utf8, "状态：在线");
	} else {
		snprintf(status_utf8, sizeof status_utf8, "状态：离线");
	}
	WCHAR wbuf[160];
	utf8_to_wide(status_utf8, wbuf, 160);
	AppendMenuW(menu, MF_STRING | MF_GRAYED | MF_DISABLED, IDM_STATUS, wbuf);
	AppendMenuW(menu, MF_SEPARATOR, 0, NULL);

	utf8_to_wide("打开主窗口", wbuf, 160);
	AppendMenuW(menu, MF_STRING, IDM_OPEN, wbuf);
	SetMenuDefaultItem(menu, IDM_OPEN, FALSE);

	char code_label[128];
	if (code_fmt[0]) {
		snprintf(code_label, sizeof code_label, "复制设备代码  %s", code_fmt);
		utf8_to_wide(code_label, wbuf, 160);
		AppendMenuW(menu, MF_STRING, IDM_COPY_CODE, wbuf);
	} else {
		utf8_to_wide("复制设备代码", wbuf, 160);
		AppendMenuW(menu, MF_STRING | MF_GRAYED | MF_DISABLED, IDM_COPY_CODE, wbuf);
	}

	utf8_to_wide("复制验证码", wbuf, 160);
	AppendMenuW(menu, MF_STRING | (pass[0] ? 0 : (MF_GRAYED | MF_DISABLED)), IDM_COPY_PASS, wbuf);

	AppendMenuW(menu, MF_SEPARATOR, 0, NULL);
	utf8_to_wide("退出 Warmpixel Remote", wbuf, 160);
	AppendMenuW(menu, MF_STRING, IDM_QUIT, wbuf);

	POINT pt;
	GetCursorPos(&pt);
	SetForegroundWindow(hwnd);
	UINT cmd = (UINT)TrackPopupMenuEx(
	    menu,
	    TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON | TPM_LEFTALIGN | TPM_BOTTOMALIGN,
	    pt.x, pt.y, hwnd, NULL);
	PostMessageW(hwnd, WM_NULL, 0, 0);
	DestroyMenu(menu);

	switch (cmd) {
	case IDM_OPEN:
		wpr_win_ui_show();
		break;
	case IDM_COPY_CODE:
		if (code_raw[0]) wpr_clip_set_text(code_raw);
		break;
	case IDM_COPY_PASS:
		if (pass[0]) wpr_clip_set_text(pass);
		break;
	case IDM_QUIT:
		wpr_win_ui_destroy();
		tray_remove(hwnd);
		DestroyWindow(hwnd);
		break;
	default:
		break;
	}
}

static LRESULT CALLBACK tray_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
	if (g_taskbar_created && msg == g_taskbar_created) {
		g_tray_added = 0;
		tray_add(hwnd);
		return 0;
	}
	switch (msg) {
	case WPR_TRAY_MSG: {
		UINT ev = LOWORD((DWORD_PTR)lp);
		switch (ev) {
		case WM_LBUTTONUP:
		case WM_LBUTTONDBLCLK:
		case NIN_BALLOONUSERCLICK:
			tray_open_debounced();
			break;
		case WM_RBUTTONUP:
		case WM_CONTEXTMENU:
			tray_show_menu(hwnd);
			break;
		default:
			break;
		}
		return 0;
	}
	case WPR_TRAY_UPDATE:
		tray_update(hwnd);
		return 0;
	case WPR_TRAY_NOTIFY:
		tray_show_balloon(hwnd);
		return 0;
	case WPR_TRAY_SHOW_UI:
		wpr_win_ui_show();
		return 0;
	case WPR_TRAY_STOP:
		wpr_win_ui_destroy();
		tray_remove(hwnd);
		DestroyWindow(hwnd);
		return 0;
	case WM_QUERYENDSESSION:
		return TRUE;
	case WM_ENDSESSION:
		if (wp) {
			wpr_win_ui_destroy();
			tray_remove(hwnd);
		}
		return 0;
	case WM_DESTROY:
		wpr_win_ui_destroy();
		tray_remove(hwnd);
		PostQuitMessage(0);
		return 0;
	default:
		return DefWindowProcW(hwnd, msg, wp, lp);
	}
}

static void enable_dpi_awareness(void) {
	HMODULE u32 = GetModuleHandleW(L"user32.dll");
	if (u32) {
		pfn_SetProcessDpiAwarenessContext fn =
		    (pfn_SetProcessDpiAwarenessContext)(void *)GetProcAddress(u32, "SetProcessDpiAwarenessContext");
		if (fn) {
			if (fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) || GetLastError() == ERROR_ACCESS_DENIED) {
				return;
			}
			if (fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE)) {
				return;
			}
		}
	}
	SetProcessDPIAware();
}

void wpr_tray_run(const char *ui_url, int open_now) {
	enable_dpi_awareness();
	HRESULT ole_hr = OleInitialize(NULL);
	if (FAILED(ole_hr)) {
		wpr_log("tray: OleInitialize(STA) failed hr=0x%08lx", (unsigned long)ole_hr);
	}

	HINSTANCE hInst = GetModuleHandleW(NULL);
	int cx = GetSystemMetrics(SM_CXSMICON);
	int cy = GetSystemMetrics(SM_CYSMICON);
	if (cx <= 0) cx = 16;
	if (cy <= 0) cy = 16;

	g_tray_icon = (HICON)LoadImageW(hInst, MAKEINTRESOURCEW(1), IMAGE_ICON, cx, cy, LR_DEFAULTCOLOR);
	if (g_tray_icon) {
		g_tray_icon_owned = 1;
	} else {
		g_tray_icon = LoadIconW(hInst, MAKEINTRESOURCEW(1));
		if (!g_tray_icon) g_tray_icon = LoadIconW(NULL, IDI_APPLICATION);
		g_tray_icon_owned = 0;
	}

	g_taskbar_created = RegisterWindowMessageW(L"TaskbarCreated");

	WNDCLASSEXW wc;
	ZeroMemory(&wc, sizeof wc);
	wc.cbSize = sizeof wc;
	wc.lpfnWndProc = tray_wnd_proc;
	wc.hInstance = hInst;
	wc.lpszClassName = L"WarmpixelRemoteTrayWnd";
	wc.hIcon = g_tray_icon;
	wc.hIconSm = g_tray_icon;
	RegisterClassExW(&wc);

	HWND hwnd = CreateWindowExW(
	    0, wc.lpszClassName, L"Warmpixel Remote",
	    0, 0, 0, 0, 0, NULL, NULL, hInst, NULL);
	if (!hwnd) {
		if (g_tray_icon_owned && g_tray_icon) {
			DestroyIcon(g_tray_icon);
			g_tray_icon = NULL;
			g_tray_icon_owned = 0;
		}
		UnregisterClassW(wc.lpszClassName, hInst);
		if (SUCCEEDED(ole_hr)) OleUninitialize();
		return;
	}

	AcquireSRWLockExclusive(&g_tray_lock);
	g_tray_hwnd = hwnd;
	ReleaseSRWLockExclusive(&g_tray_lock);

	tray_add(hwnd);
	wpr_win_ui_init(ui_url, open_now);

	MSG msg;
	while (GetMessageW(&msg, NULL, 0, 0) > 0) {
		TranslateMessage(&msg);
		DispatchMessageW(&msg);
	}

	wpr_win_ui_destroy();

	AcquireSRWLockExclusive(&g_tray_lock);
	g_tray_hwnd = NULL;
	ReleaseSRWLockExclusive(&g_tray_lock);

	tray_remove(hwnd);
	if (g_tray_icon_owned && g_tray_icon) {
		DestroyIcon(g_tray_icon);
		g_tray_icon = NULL;
		g_tray_icon_owned = 0;
	}
	UnregisterClassW(wc.lpszClassName, hInst);
	if (SUCCEEDED(ole_hr)) {
		OleUninitialize();
	}
}

int wpr_tray_show_ui(void) {
	AcquireSRWLockShared(&g_tray_lock);
	HWND hwnd = g_tray_hwnd;
	ReleaseSRWLockShared(&g_tray_lock);
	if (!hwnd) return 0;
	return PostMessageW(hwnd, WPR_TRAY_SHOW_UI, 0, 0) ? 1 : 0;
}

void wpr_tray_stop(void) {
	AcquireSRWLockShared(&g_tray_lock);
	HWND hwnd = g_tray_hwnd;
	ReleaseSRWLockShared(&g_tray_lock);
	if (hwnd) {
		DWORD_PTR res = 0;
		SendMessageTimeoutW(hwnd, WPR_TRAY_STOP, 0, 0, SMTO_ABORTIFHUNG | SMTO_NORMAL, 500, &res);
	}
}

void wpr_tray_status(const char *code, const char *pass, int online) {
	AcquireSRWLockExclusive(&g_tray_lock);
	int changed = 0;
	if (g_online != (online ? 1 : 0)) {
		g_online = online ? 1 : 0;
		changed = 1;
	}
	if (code && strcmp(g_code_fmt, code) != 0) {
		copy_str(g_code_fmt, sizeof g_code_fmt, code);
		strip_spaces(g_code_raw, sizeof g_code_raw, code);
		changed = 1;
	}
	if (pass && strcmp(g_pass, pass) != 0) {
		copy_str(g_pass, sizeof g_pass, pass);
	}
	HWND hwnd = g_tray_hwnd;
	ReleaseSRWLockExclusive(&g_tray_lock);
	if (changed && hwnd) {
		PostMessageW(hwnd, WPR_TRAY_UPDATE, 0, 0);
	}
}

void wpr_tray_sessions(int n, int online) {
	if (n < 0) n = 0;
	AcquireSRWLockExclusive(&g_tray_lock);
	int changed = (g_sessions != n) || (g_online != (online ? 1 : 0));
	g_sessions = n;
	g_online = online ? 1 : 0;
	HWND hwnd = g_tray_hwnd;
	ReleaseSRWLockExclusive(&g_tray_lock);
	if (changed && hwnd) {
		PostMessageW(hwnd, WPR_TRAY_UPDATE, 0, 0);
	}
}

void wpr_tray_notify(const char *title, const char *body) {
	AcquireSRWLockExclusive(&g_tray_lock);
	copy_str(g_notify_title, sizeof g_notify_title, title);
	copy_str(g_notify_body, sizeof g_notify_body, body);
	g_notify_pending = 1;
	HWND hwnd = g_tray_hwnd;
	ReleaseSRWLockExclusive(&g_tray_lock);
	if (hwnd) {
		PostMessageW(hwnd, WPR_TRAY_NOTIFY, 0, 0);
	}
}
