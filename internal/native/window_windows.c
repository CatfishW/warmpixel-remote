// window_windows.c — native Win32 + WebView2 desktop shell for Warmpixel Remote.
//
// Provides a single persistent native window hosting the local web UI via
// Microsoft's Evergreen WebView2 Runtime (loaded dynamically from
// EmbeddedBrowserWebView.dll with zero static SDK or loader DLL dependencies):
//   - Theme-matched native Windows 11/10 titlebar via DwmSetWindowAttribute
//     (live Light #f3ead8 / Dark #1f1c18 / Session #0f0f0f transitions)
//   - Zero white flash via matching WM_ERASEBKGND / WM_PAINT and
//     ICoreWebView2Controller2::put_DefaultBackgroundColor
//   - Single-window lifecycle: closing hides to the system tray (suspending
//     WebView2 GPU compositing via put_IsVisible(FALSE)); tray clicks or
//     re-launches raise/restore the one window
//   - Session aspect-ratio fitting, true borderless fullscreen, monitor
//     refresh-rate injection (window.__wprRefreshHz + wpr-refresh-hz),
//     local-origin permission grants, and external link delegation
//   - Automatic, logged fallback to Go's browser opener if WebView2 Runtime is
//     unavailable, disabled (WPR_NO_WEBVIEW2=1), or fails to initialize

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
#include <shlobj.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "native.h"

extern void wpr_log(const char *fmt, ...);
extern void wprWinTrayOpen(void);

// ---------------------------------------------------------------------------
// Architecture & constants

#if defined(_M_ARM64) || defined(__aarch64__)
#define WPR_WV2_ARCH L"arm64"
#elif defined(_M_AMD64) || defined(__x86_64__)
#define WPR_WV2_ARCH L"x64"
#else
#define WPR_WV2_ARCH L"x86"
#endif

#define WPR_MAIN_WND_CLASS L"WarmpixelRemoteMainWnd"
#define WPR_TIMER_WV2_INIT 1
#define WPR_WV2_INIT_TIMEOUT_MS 6000

// DWM window attributes (Win10 1903+ / Win11 22000+), loaded dynamically from dwmapi.dll.
#define WPR_DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 19
#define WPR_DWMWA_USE_IMMERSIVE_DARK_MODE 20
#define WPR_DWMWA_BORDER_COLOR 34
#define WPR_DWMWA_CAPTION_COLOR 35
#define WPR_DWMWA_TEXT_COLOR 36

#ifndef WM_DPICHANGED
#define WM_DPICHANGED 0x02E0
#endif

// Default Light parchment theme (#f3ead8)
#define WPR_LIGHT_R 0xF3
#define WPR_LIGHT_G 0xEA
#define WPR_LIGHT_B 0xD8
#define WPR_LIGHT_TEXT_RGB RGB(0x3B, 0x2F, 0x24)
#define WPR_LIGHT_BORDER_RGB RGB(0xD5, 0xC5, 0xA8)

// Dark charcoal text & border (#efe4cf, #3d352a)
#define WPR_DARK_TEXT_RGB RGB(0xEF, 0xE4, 0xCF)
#define WPR_DARK_BORDER_RGB RGB(0x3D, 0x35, 0x2A)

// Session dark backdrop (#0f0f0f)
#define WPR_SESSION_R 0x0F
#define WPR_SESSION_G 0x0F
#define WPR_SESSION_B 0x0F

// ---------------------------------------------------------------------------
// WebView2 COM ABI definitions (verified verbatim against Microsoft WebView2.h 1.0.2903.40)

typedef struct WPR_EventRegistrationToken {
	int64_t value;
} WPR_EventRegistrationToken;

typedef struct WPR_COREWEBVIEW2_COLOR {
	BYTE A;
	BYTE R;
	BYTE G;
	BYTE B;
} WPR_COREWEBVIEW2_COLOR;

typedef enum WPR_COREWEBVIEW2_MOVE_FOCUS_REASON {
	WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC = 0,
	WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_NEXT = 1,
	WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_PREVIOUS = 2
} WPR_COREWEBVIEW2_MOVE_FOCUS_REASON;

typedef enum WPR_COREWEBVIEW2_PERMISSION_STATE {
	WPR_COREWEBVIEW2_PERMISSION_STATE_DEFAULT = 0,
	WPR_COREWEBVIEW2_PERMISSION_STATE_ALLOW = 1,
	WPR_COREWEBVIEW2_PERMISSION_STATE_DENY = 2
} WPR_COREWEBVIEW2_PERMISSION_STATE;

// Forward declarations
typedef struct WPR_ICoreWebView2Environment WPR_ICoreWebView2Environment;
typedef struct WPR_ICoreWebView2Controller WPR_ICoreWebView2Controller;
typedef struct WPR_ICoreWebView2Controller2 WPR_ICoreWebView2Controller2;
typedef struct WPR_ICoreWebView2 WPR_ICoreWebView2;
typedef struct WPR_ICoreWebView2Settings WPR_ICoreWebView2Settings;
typedef struct WPR_ICoreWebView2WebMessageReceivedEventArgs WPR_ICoreWebView2WebMessageReceivedEventArgs;
typedef struct WPR_ICoreWebView2PermissionRequestedEventArgs WPR_ICoreWebView2PermissionRequestedEventArgs;
typedef struct WPR_ICoreWebView2NewWindowRequestedEventArgs WPR_ICoreWebView2NewWindowRequestedEventArgs;
typedef struct WPR_ICoreWebView2NavigationStartingEventArgs WPR_ICoreWebView2NavigationStartingEventArgs;
typedef struct WPR_ICoreWebView2NavigationCompletedEventArgs WPR_ICoreWebView2NavigationCompletedEventArgs;

typedef struct WPR_EnvCompletedHandler WPR_EnvCompletedHandler;
typedef struct WPR_CtrlCompletedHandler WPR_CtrlCompletedHandler;
typedef struct WPR_WebMessageHandler WPR_WebMessageHandler;
typedef struct WPR_PermissionHandler WPR_PermissionHandler;
typedef struct WPR_NewWindowHandler WPR_NewWindowHandler;
typedef struct WPR_FullScreenHandler WPR_FullScreenHandler;
typedef struct WPR_NavStartingHandler WPR_NavStartingHandler;
typedef struct WPR_NavCompletedHandler WPR_NavCompletedHandler;
typedef struct WPR_AddScriptHandler WPR_AddScriptHandler;

// Verified IIDs from official Microsoft WebView2.h
static const GUID WPR_IID_IUnknown =
    {0x00000000, 0x0000, 0x0000, {0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}};
static const GUID WPR_IID_ICoreWebView2Controller2 =
    {0xc979903e, 0xd4ca, 0x4228, {0x92, 0xeb, 0x47, 0xee, 0x3f, 0xa9, 0x6e, 0xab}};
static const GUID WPR_IID_EnvCompleted =
    {0x4e8a3389, 0xc9d8, 0x4bd2, {0xb6, 0xb5, 0x12, 0x4f, 0xee, 0x6c, 0xc1, 0x4d}};
static const GUID WPR_IID_CtrlCompleted =
    {0x6c4819f3, 0xc9b7, 0x4260, {0x81, 0x27, 0xc9, 0xf5, 0xbd, 0xe7, 0xf6, 0x8c}};
static const GUID WPR_IID_WebMessageReceived =
    {0x57213f19, 0x00e6, 0x49fa, {0x8e, 0x07, 0x89, 0x8e, 0xa0, 0x1e, 0xcb, 0xd2}};
static const GUID WPR_IID_PermissionRequested =
    {0x15e1c6a3, 0xc72a, 0x4df3, {0x91, 0xd7, 0xd0, 0x97, 0xfb, 0xec, 0x6b, 0xfd}};
static const GUID WPR_IID_NewWindowRequested =
    {0xd4c185fe, 0xc81c, 0x4989, {0x97, 0xaf, 0x2d, 0x3f, 0xa7, 0xab, 0x56, 0x51}};
static const GUID WPR_IID_FullScreenChanged =
    {0xe45d98b1, 0xafef, 0x45be, {0x8b, 0xaf, 0x6c, 0x77, 0x28, 0x86, 0x7f, 0x73}};
static const GUID WPR_IID_NavStarting =
    {0x9adbe429, 0xf36d, 0x432b, {0x9d, 0xdc, 0xf8, 0x88, 0x1f, 0xbd, 0x76, 0xe3}};
static const GUID WPR_IID_NavCompleted =
    {0xd33a35bf, 0x1c49, 0x4f98, {0x93, 0xab, 0x00, 0x6e, 0x05, 0x33, 0xfe, 0x1c}};
static const GUID WPR_IID_AddScriptCompleted =
    {0xb99369f3, 0x9b11, 0x47b5, {0xbc, 0x6f, 0x8e, 0x78, 0x95, 0xfc, 0xea, 0x17}};

// ICoreWebView2Environment (slots 0..7)
typedef struct WPR_ICoreWebView2EnvironmentVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2Environment *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2Environment *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2Environment *This);
	HRESULT(STDMETHODCALLTYPE *CreateCoreWebView2Controller)(
	    WPR_ICoreWebView2Environment *This, HWND parentWindow, WPR_CtrlCompletedHandler *handler);
	HRESULT(STDMETHODCALLTYPE *CreateWebResourceResponse)(
	    WPR_ICoreWebView2Environment *This, void *content, int statusCode, LPCWSTR reasonPhrase, LPCWSTR headers, void **response);
	HRESULT(STDMETHODCALLTYPE *get_BrowserVersionString)(WPR_ICoreWebView2Environment *This, LPWSTR *versionInfo);
	HRESULT(STDMETHODCALLTYPE *add_NewBrowserVersionAvailable)(
	    WPR_ICoreWebView2Environment *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_NewBrowserVersionAvailable)(
	    WPR_ICoreWebView2Environment *This, WPR_EventRegistrationToken token);
} WPR_ICoreWebView2EnvironmentVtbl;

struct WPR_ICoreWebView2Environment {
	const WPR_ICoreWebView2EnvironmentVtbl *lpVtbl;
};

// ICoreWebView2Controller (slots 0..25)
typedef struct WPR_ICoreWebView2ControllerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2Controller *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2Controller *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2Controller *This);
	HRESULT(STDMETHODCALLTYPE *get_IsVisible)(WPR_ICoreWebView2Controller *This, BOOL *isVisible);
	HRESULT(STDMETHODCALLTYPE *put_IsVisible)(WPR_ICoreWebView2Controller *This, BOOL isVisible);
	HRESULT(STDMETHODCALLTYPE *get_Bounds)(WPR_ICoreWebView2Controller *This, RECT *bounds);
	HRESULT(STDMETHODCALLTYPE *put_Bounds)(WPR_ICoreWebView2Controller *This, RECT bounds);
	HRESULT(STDMETHODCALLTYPE *get_ZoomFactor)(WPR_ICoreWebView2Controller *This, double *zoomFactor);
	HRESULT(STDMETHODCALLTYPE *put_ZoomFactor)(WPR_ICoreWebView2Controller *This, double zoomFactor);
	HRESULT(STDMETHODCALLTYPE *add_ZoomFactorChanged)(WPR_ICoreWebView2Controller *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_ZoomFactorChanged)(WPR_ICoreWebView2Controller *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *SetBoundsAndZoomFactor)(WPR_ICoreWebView2Controller *This, RECT bounds, double zoomFactor);
	HRESULT(STDMETHODCALLTYPE *MoveFocus)(WPR_ICoreWebView2Controller *This, WPR_COREWEBVIEW2_MOVE_FOCUS_REASON reason);
	HRESULT(STDMETHODCALLTYPE *add_MoveFocusRequested)(WPR_ICoreWebView2Controller *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_MoveFocusRequested)(WPR_ICoreWebView2Controller *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *add_GotFocus)(WPR_ICoreWebView2Controller *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_GotFocus)(WPR_ICoreWebView2Controller *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *add_LostFocus)(WPR_ICoreWebView2Controller *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_LostFocus)(WPR_ICoreWebView2Controller *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *add_AcceleratorKeyPressed)(WPR_ICoreWebView2Controller *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_AcceleratorKeyPressed)(WPR_ICoreWebView2Controller *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *get_ParentWindow)(WPR_ICoreWebView2Controller *This, HWND *parentWindow);
	HRESULT(STDMETHODCALLTYPE *put_ParentWindow)(WPR_ICoreWebView2Controller *This, HWND parentWindow);
	HRESULT(STDMETHODCALLTYPE *NotifyParentWindowPositionChanged)(WPR_ICoreWebView2Controller *This);
	HRESULT(STDMETHODCALLTYPE *Close)(WPR_ICoreWebView2Controller *This);
	HRESULT(STDMETHODCALLTYPE *get_CoreWebView2)(WPR_ICoreWebView2Controller *This, WPR_ICoreWebView2 **coreWebView2);
} WPR_ICoreWebView2ControllerVtbl;

struct WPR_ICoreWebView2Controller {
	const WPR_ICoreWebView2ControllerVtbl *lpVtbl;
};

// ICoreWebView2Controller2 (slots 0..27)
typedef struct WPR_ICoreWebView2Controller2Vtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2Controller2 *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2Controller2 *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2Controller2 *This);
	HRESULT(STDMETHODCALLTYPE *get_IsVisible)(WPR_ICoreWebView2Controller2 *This, BOOL *isVisible);
	HRESULT(STDMETHODCALLTYPE *put_IsVisible)(WPR_ICoreWebView2Controller2 *This, BOOL isVisible);
	HRESULT(STDMETHODCALLTYPE *get_Bounds)(WPR_ICoreWebView2Controller2 *This, RECT *bounds);
	HRESULT(STDMETHODCALLTYPE *put_Bounds)(WPR_ICoreWebView2Controller2 *This, RECT bounds);
	HRESULT(STDMETHODCALLTYPE *get_ZoomFactor)(WPR_ICoreWebView2Controller2 *This, double *zoomFactor);
	HRESULT(STDMETHODCALLTYPE *put_ZoomFactor)(WPR_ICoreWebView2Controller2 *This, double zoomFactor);
	HRESULT(STDMETHODCALLTYPE *add_ZoomFactorChanged)(WPR_ICoreWebView2Controller2 *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_ZoomFactorChanged)(WPR_ICoreWebView2Controller2 *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *SetBoundsAndZoomFactor)(WPR_ICoreWebView2Controller2 *This, RECT bounds, double zoomFactor);
	HRESULT(STDMETHODCALLTYPE *MoveFocus)(WPR_ICoreWebView2Controller2 *This, WPR_COREWEBVIEW2_MOVE_FOCUS_REASON reason);
	HRESULT(STDMETHODCALLTYPE *add_MoveFocusRequested)(WPR_ICoreWebView2Controller2 *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_MoveFocusRequested)(WPR_ICoreWebView2Controller2 *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *add_GotFocus)(WPR_ICoreWebView2Controller2 *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_GotFocus)(WPR_ICoreWebView2Controller2 *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *add_LostFocus)(WPR_ICoreWebView2Controller2 *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_LostFocus)(WPR_ICoreWebView2Controller2 *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *add_AcceleratorKeyPressed)(WPR_ICoreWebView2Controller2 *This, void *eventHandler, WPR_EventRegistrationToken *token);
	HRESULT(STDMETHODCALLTYPE *remove_AcceleratorKeyPressed)(WPR_ICoreWebView2Controller2 *This, WPR_EventRegistrationToken token);
	HRESULT(STDMETHODCALLTYPE *get_ParentWindow)(WPR_ICoreWebView2Controller2 *This, HWND *parentWindow);
	HRESULT(STDMETHODCALLTYPE *put_ParentWindow)(WPR_ICoreWebView2Controller2 *This, HWND parentWindow);
	HRESULT(STDMETHODCALLTYPE *NotifyParentWindowPositionChanged)(WPR_ICoreWebView2Controller2 *This);
	HRESULT(STDMETHODCALLTYPE *Close)(WPR_ICoreWebView2Controller2 *This);
	HRESULT(STDMETHODCALLTYPE *get_CoreWebView2)(WPR_ICoreWebView2Controller2 *This, WPR_ICoreWebView2 **coreWebView2);
	HRESULT(STDMETHODCALLTYPE *get_DefaultBackgroundColor)(WPR_ICoreWebView2Controller2 *This, WPR_COREWEBVIEW2_COLOR *value);
	HRESULT(STDMETHODCALLTYPE *put_DefaultBackgroundColor)(WPR_ICoreWebView2Controller2 *This, WPR_COREWEBVIEW2_COLOR value);
} WPR_ICoreWebView2Controller2Vtbl;

struct WPR_ICoreWebView2Controller2 {
	const WPR_ICoreWebView2Controller2Vtbl *lpVtbl;
};

// ICoreWebView2Settings (slots 0..20)
typedef struct WPR_ICoreWebView2SettingsVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2Settings *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2Settings *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2Settings *This);
	HRESULT(STDMETHODCALLTYPE *get_IsScriptEnabled)(WPR_ICoreWebView2Settings *This, BOOL *isScriptEnabled);
	HRESULT(STDMETHODCALLTYPE *put_IsScriptEnabled)(WPR_ICoreWebView2Settings *This, BOOL isScriptEnabled);
	HRESULT(STDMETHODCALLTYPE *get_IsWebMessageEnabled)(WPR_ICoreWebView2Settings *This, BOOL *isWebMessageEnabled);
	HRESULT(STDMETHODCALLTYPE *put_IsWebMessageEnabled)(WPR_ICoreWebView2Settings *This, BOOL isWebMessageEnabled);
	HRESULT(STDMETHODCALLTYPE *get_AreDefaultScriptDialogsEnabled)(WPR_ICoreWebView2Settings *This, BOOL *enabled);
	HRESULT(STDMETHODCALLTYPE *put_AreDefaultScriptDialogsEnabled)(WPR_ICoreWebView2Settings *This, BOOL enabled);
	HRESULT(STDMETHODCALLTYPE *get_IsStatusBarEnabled)(WPR_ICoreWebView2Settings *This, BOOL *enabled);
	HRESULT(STDMETHODCALLTYPE *put_IsStatusBarEnabled)(WPR_ICoreWebView2Settings *This, BOOL enabled);
	HRESULT(STDMETHODCALLTYPE *get_AreDevToolsEnabled)(WPR_ICoreWebView2Settings *This, BOOL *enabled);
	HRESULT(STDMETHODCALLTYPE *put_AreDevToolsEnabled)(WPR_ICoreWebView2Settings *This, BOOL enabled);
	HRESULT(STDMETHODCALLTYPE *get_AreDefaultContextMenusEnabled)(WPR_ICoreWebView2Settings *This, BOOL *enabled);
	HRESULT(STDMETHODCALLTYPE *put_AreDefaultContextMenusEnabled)(WPR_ICoreWebView2Settings *This, BOOL enabled);
	HRESULT(STDMETHODCALLTYPE *get_AreHostObjectsAllowed)(WPR_ICoreWebView2Settings *This, BOOL *allowed);
	HRESULT(STDMETHODCALLTYPE *put_AreHostObjectsAllowed)(WPR_ICoreWebView2Settings *This, BOOL allowed);
	HRESULT(STDMETHODCALLTYPE *get_IsZoomControlEnabled)(WPR_ICoreWebView2Settings *This, BOOL *enabled);
	HRESULT(STDMETHODCALLTYPE *put_IsZoomControlEnabled)(WPR_ICoreWebView2Settings *This, BOOL enabled);
	HRESULT(STDMETHODCALLTYPE *get_IsBuiltInErrorPageEnabled)(WPR_ICoreWebView2Settings *This, BOOL *enabled);
	HRESULT(STDMETHODCALLTYPE *put_IsBuiltInErrorPageEnabled)(WPR_ICoreWebView2Settings *This, BOOL enabled);
} WPR_ICoreWebView2SettingsVtbl;

struct WPR_ICoreWebView2Settings {
	const WPR_ICoreWebView2SettingsVtbl *lpVtbl;
};

// ICoreWebView2 (slots 0..60)
typedef struct WPR_ICoreWebView2Vtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2 *This, REFIID riid, void **ppvObject);            // 0
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2 *This);                                                     // 1
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2 *This);                                                    // 2
	HRESULT(STDMETHODCALLTYPE *get_Settings)(WPR_ICoreWebView2 *This, WPR_ICoreWebView2Settings **settings);       // 3
	HRESULT(STDMETHODCALLTYPE *get_Source)(WPR_ICoreWebView2 *This, LPWSTR *uri);                                  // 4
	HRESULT(STDMETHODCALLTYPE *Navigate)(WPR_ICoreWebView2 *This, LPCWSTR uri);                                    // 5
	HRESULT(STDMETHODCALLTYPE *NavigateToString)(WPR_ICoreWebView2 *This, LPCWSTR htmlContent);                    // 6
	HRESULT(STDMETHODCALLTYPE *add_NavigationStarting)(WPR_ICoreWebView2 *This, WPR_NavStartingHandler *h, WPR_EventRegistrationToken *tok);   // 7
	HRESULT(STDMETHODCALLTYPE *remove_NavigationStarting)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                            // 8
	HRESULT(STDMETHODCALLTYPE *add_ContentLoading)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                         // 9
	HRESULT(STDMETHODCALLTYPE *remove_ContentLoading)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                                // 10
	HRESULT(STDMETHODCALLTYPE *add_SourceChanged)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                          // 11
	HRESULT(STDMETHODCALLTYPE *remove_SourceChanged)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                                 // 12
	HRESULT(STDMETHODCALLTYPE *add_HistoryChanged)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                         // 13
	HRESULT(STDMETHODCALLTYPE *remove_HistoryChanged)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                                // 14
	HRESULT(STDMETHODCALLTYPE *add_NavigationCompleted)(WPR_ICoreWebView2 *This, WPR_NavCompletedHandler *h, WPR_EventRegistrationToken *tok); // 15
	HRESULT(STDMETHODCALLTYPE *remove_NavigationCompleted)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                           // 16
	HRESULT(STDMETHODCALLTYPE *add_FrameNavigationStarting)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                // 17
	HRESULT(STDMETHODCALLTYPE *remove_FrameNavigationStarting)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                       // 18
	HRESULT(STDMETHODCALLTYPE *add_FrameNavigationCompleted)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);               // 19
	HRESULT(STDMETHODCALLTYPE *remove_FrameNavigationCompleted)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                      // 20
	HRESULT(STDMETHODCALLTYPE *add_ScriptDialogOpening)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                    // 21
	HRESULT(STDMETHODCALLTYPE *remove_ScriptDialogOpening)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                           // 22
	HRESULT(STDMETHODCALLTYPE *add_PermissionRequested)(WPR_ICoreWebView2 *This, WPR_PermissionHandler *h, WPR_EventRegistrationToken *tok);   // 23
	HRESULT(STDMETHODCALLTYPE *remove_PermissionRequested)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                           // 24
	HRESULT(STDMETHODCALLTYPE *add_ProcessFailed)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                          // 25
	HRESULT(STDMETHODCALLTYPE *remove_ProcessFailed)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                                 // 26
	HRESULT(STDMETHODCALLTYPE *AddScriptToExecuteOnDocumentCreated)(WPR_ICoreWebView2 *This, LPCWSTR js, WPR_AddScriptHandler *h);             // 27
	HRESULT(STDMETHODCALLTYPE *RemoveScriptToExecuteOnDocumentCreated)(WPR_ICoreWebView2 *This, LPCWSTR id);                                   // 28
	HRESULT(STDMETHODCALLTYPE *ExecuteScript)(WPR_ICoreWebView2 *This, LPCWSTR js, void *h);                                                   // 29
	HRESULT(STDMETHODCALLTYPE *CapturePreview)(WPR_ICoreWebView2 *This, int fmt, void *stream, void *h);                                       // 30
	HRESULT(STDMETHODCALLTYPE *Reload)(WPR_ICoreWebView2 *This);                                                                               // 31
	HRESULT(STDMETHODCALLTYPE *PostWebMessageAsJson)(WPR_ICoreWebView2 *This, LPCWSTR json);                                                   // 32
	HRESULT(STDMETHODCALLTYPE *PostWebMessageAsString)(WPR_ICoreWebView2 *This, LPCWSTR str);                                                  // 33
	HRESULT(STDMETHODCALLTYPE *add_WebMessageReceived)(WPR_ICoreWebView2 *This, WPR_WebMessageHandler *h, WPR_EventRegistrationToken *tok);    // 34
	HRESULT(STDMETHODCALLTYPE *remove_WebMessageReceived)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                            // 35
	HRESULT(STDMETHODCALLTYPE *CallDevToolsProtocolMethod)(WPR_ICoreWebView2 *This, LPCWSTR method, LPCWSTR params, void *h);                  // 36
	HRESULT(STDMETHODCALLTYPE *get_BrowserProcessId)(WPR_ICoreWebView2 *This, UINT32 *value);                                                  // 37
	HRESULT(STDMETHODCALLTYPE *get_CanGoBack)(WPR_ICoreWebView2 *This, BOOL *canGoBack);                                                       // 38
	HRESULT(STDMETHODCALLTYPE *get_CanGoForward)(WPR_ICoreWebView2 *This, BOOL *canGoForward);                                                 // 39
	HRESULT(STDMETHODCALLTYPE *GoBack)(WPR_ICoreWebView2 *This);                                                                               // 40
	HRESULT(STDMETHODCALLTYPE *GoForward)(WPR_ICoreWebView2 *This);                                                                            // 41
	HRESULT(STDMETHODCALLTYPE *GetDevToolsProtocolEventReceiver)(WPR_ICoreWebView2 *This, LPCWSTR name, void **receiver);                      // 42
	HRESULT(STDMETHODCALLTYPE *Stop)(WPR_ICoreWebView2 *This);                                                                                 // 43
	HRESULT(STDMETHODCALLTYPE *add_NewWindowRequested)(WPR_ICoreWebView2 *This, WPR_NewWindowHandler *h, WPR_EventRegistrationToken *tok);     // 44
	HRESULT(STDMETHODCALLTYPE *remove_NewWindowRequested)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                            // 45
	HRESULT(STDMETHODCALLTYPE *add_DocumentTitleChanged)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                   // 46
	HRESULT(STDMETHODCALLTYPE *remove_DocumentTitleChanged)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                          // 47
	HRESULT(STDMETHODCALLTYPE *get_DocumentTitle)(WPR_ICoreWebView2 *This, LPWSTR *title);                                                     // 48
	HRESULT(STDMETHODCALLTYPE *AddHostObjectToScript)(WPR_ICoreWebView2 *This, LPCWSTR name, VARIANT *object);                                 // 49
	HRESULT(STDMETHODCALLTYPE *RemoveHostObjectFromScript)(WPR_ICoreWebView2 *This, LPCWSTR name);                                             // 50
	HRESULT(STDMETHODCALLTYPE *OpenDevToolsWindow)(WPR_ICoreWebView2 *This);                                                                   // 51
	HRESULT(STDMETHODCALLTYPE *add_ContainsFullScreenElementChanged)(WPR_ICoreWebView2 *This, WPR_FullScreenHandler *h, WPR_EventRegistrationToken *tok); // 52
	HRESULT(STDMETHODCALLTYPE *remove_ContainsFullScreenElementChanged)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);              // 53
	HRESULT(STDMETHODCALLTYPE *get_ContainsFullScreenElement)(WPR_ICoreWebView2 *This, BOOL *containsFullScreenElement);                       // 54
	HRESULT(STDMETHODCALLTYPE *add_WebResourceRequested)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                   // 55
	HRESULT(STDMETHODCALLTYPE *remove_WebResourceRequested)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                          // 56
	HRESULT(STDMETHODCALLTYPE *AddWebResourceRequestedFilter)(WPR_ICoreWebView2 *This, LPCWSTR uri, int ctx);                                  // 57
	HRESULT(STDMETHODCALLTYPE *RemoveWebResourceRequestedFilter)(WPR_ICoreWebView2 *This, LPCWSTR uri, int ctx);                               // 58
	HRESULT(STDMETHODCALLTYPE *add_WindowCloseRequested)(WPR_ICoreWebView2 *This, void *h, WPR_EventRegistrationToken *tok);                   // 59
	HRESULT(STDMETHODCALLTYPE *remove_WindowCloseRequested)(WPR_ICoreWebView2 *This, WPR_EventRegistrationToken tok);                          // 60
} WPR_ICoreWebView2Vtbl;

struct WPR_ICoreWebView2 {
	const WPR_ICoreWebView2Vtbl *lpVtbl;
};

// EventArgs interfaces
typedef struct WPR_ICoreWebView2WebMessageReceivedEventArgsVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2WebMessageReceivedEventArgs *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2WebMessageReceivedEventArgs *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2WebMessageReceivedEventArgs *This);
	HRESULT(STDMETHODCALLTYPE *get_Source)(WPR_ICoreWebView2WebMessageReceivedEventArgs *This, LPWSTR *value);
	HRESULT(STDMETHODCALLTYPE *get_WebMessageAsJson)(WPR_ICoreWebView2WebMessageReceivedEventArgs *This, LPWSTR *value);
	HRESULT(STDMETHODCALLTYPE *TryGetWebMessageAsString)(WPR_ICoreWebView2WebMessageReceivedEventArgs *This, LPWSTR *value);
} WPR_ICoreWebView2WebMessageReceivedEventArgsVtbl;

struct WPR_ICoreWebView2WebMessageReceivedEventArgs {
	const WPR_ICoreWebView2WebMessageReceivedEventArgsVtbl *lpVtbl;
};

typedef struct WPR_ICoreWebView2PermissionRequestedEventArgsVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2PermissionRequestedEventArgs *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2PermissionRequestedEventArgs *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2PermissionRequestedEventArgs *This);
	HRESULT(STDMETHODCALLTYPE *get_Uri)(WPR_ICoreWebView2PermissionRequestedEventArgs *This, LPWSTR *uri);
	HRESULT(STDMETHODCALLTYPE *get_PermissionKind)(WPR_ICoreWebView2PermissionRequestedEventArgs *This, int *kind);
	HRESULT(STDMETHODCALLTYPE *get_IsUserInitiated)(WPR_ICoreWebView2PermissionRequestedEventArgs *This, BOOL *isUserInitiated);
	HRESULT(STDMETHODCALLTYPE *get_State)(WPR_ICoreWebView2PermissionRequestedEventArgs *This, WPR_COREWEBVIEW2_PERMISSION_STATE *state);
	HRESULT(STDMETHODCALLTYPE *put_State)(WPR_ICoreWebView2PermissionRequestedEventArgs *This, WPR_COREWEBVIEW2_PERMISSION_STATE state);
	HRESULT(STDMETHODCALLTYPE *GetDeferral)(WPR_ICoreWebView2PermissionRequestedEventArgs *This, void **deferral);
} WPR_ICoreWebView2PermissionRequestedEventArgsVtbl;

struct WPR_ICoreWebView2PermissionRequestedEventArgs {
	const WPR_ICoreWebView2PermissionRequestedEventArgsVtbl *lpVtbl;
};

typedef struct WPR_ICoreWebView2NewWindowRequestedEventArgsVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This);
	HRESULT(STDMETHODCALLTYPE *get_Uri)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, LPWSTR *uri);
	HRESULT(STDMETHODCALLTYPE *put_NewWindow)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, WPR_ICoreWebView2 *newWindow);
	HRESULT(STDMETHODCALLTYPE *get_NewWindow)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, WPR_ICoreWebView2 **newWindow);
	HRESULT(STDMETHODCALLTYPE *put_Handled)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, BOOL handled);
	HRESULT(STDMETHODCALLTYPE *get_Handled)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, BOOL *handled);
	HRESULT(STDMETHODCALLTYPE *get_IsUserInitiated)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, BOOL *isUserInitiated);
	HRESULT(STDMETHODCALLTYPE *GetDeferral)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, void **deferral);
	HRESULT(STDMETHODCALLTYPE *get_WindowFeatures)(WPR_ICoreWebView2NewWindowRequestedEventArgs *This, void **value);
} WPR_ICoreWebView2NewWindowRequestedEventArgsVtbl;

struct WPR_ICoreWebView2NewWindowRequestedEventArgs {
	const WPR_ICoreWebView2NewWindowRequestedEventArgsVtbl *lpVtbl;
};

typedef struct WPR_ICoreWebView2NavigationStartingEventArgsVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2NavigationStartingEventArgs *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2NavigationStartingEventArgs *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2NavigationStartingEventArgs *This);
	HRESULT(STDMETHODCALLTYPE *get_Uri)(WPR_ICoreWebView2NavigationStartingEventArgs *This, LPWSTR *uri);
	HRESULT(STDMETHODCALLTYPE *get_IsUserInitiated)(WPR_ICoreWebView2NavigationStartingEventArgs *This, BOOL *isUserInitiated);
	HRESULT(STDMETHODCALLTYPE *get_IsRedirected)(WPR_ICoreWebView2NavigationStartingEventArgs *This, BOOL *isRedirected);
	HRESULT(STDMETHODCALLTYPE *get_RequestHeaders)(WPR_ICoreWebView2NavigationStartingEventArgs *This, void **requestHeaders);
	HRESULT(STDMETHODCALLTYPE *get_Cancel)(WPR_ICoreWebView2NavigationStartingEventArgs *This, BOOL *cancel);
	HRESULT(STDMETHODCALLTYPE *put_Cancel)(WPR_ICoreWebView2NavigationStartingEventArgs *This, BOOL cancel);
	HRESULT(STDMETHODCALLTYPE *get_NavigationId)(WPR_ICoreWebView2NavigationStartingEventArgs *This, UINT64 *navigationId);
} WPR_ICoreWebView2NavigationStartingEventArgsVtbl;

struct WPR_ICoreWebView2NavigationStartingEventArgs {
	const WPR_ICoreWebView2NavigationStartingEventArgsVtbl *lpVtbl;
};

typedef struct WPR_ICoreWebView2NavigationCompletedEventArgsVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_ICoreWebView2NavigationCompletedEventArgs *This, REFIID riid, void **ppvObject);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_ICoreWebView2NavigationCompletedEventArgs *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_ICoreWebView2NavigationCompletedEventArgs *This);
	HRESULT(STDMETHODCALLTYPE *get_IsSuccess)(WPR_ICoreWebView2NavigationCompletedEventArgs *This, BOOL *isSuccess);
	HRESULT(STDMETHODCALLTYPE *get_WebErrorStatus)(WPR_ICoreWebView2NavigationCompletedEventArgs *This, int *webErrorStatus);
	HRESULT(STDMETHODCALLTYPE *get_NavigationId)(WPR_ICoreWebView2NavigationCompletedEventArgs *This, UINT64 *navigationId);
} WPR_ICoreWebView2NavigationCompletedEventArgsVtbl;

struct WPR_ICoreWebView2NavigationCompletedEventArgs {
	const WPR_ICoreWebView2NavigationCompletedEventArgsVtbl *lpVtbl;
};

// Direct EmbeddedBrowserWebView.dll export signature (verified from official WebView2Loader.dll):
//   checkRunningInstance = true (1)
//   runtimeType          = 0 (installed Evergreen WebView2 Runtime; 1 = embedded/fixed)
typedef HRESULT(STDMETHODCALLTYPE *pfn_CreateWebViewEnvironmentWithOptionsInternal)(
    bool checkRunningInstance,
    int runtimeType,
    PCWSTR userDataFolder,
    IUnknown *envOptions,
    WPR_EnvCompletedHandler *handler);

// Dynamic system DLL signatures
typedef HRESULT(WINAPI *pfn_DwmSetWindowAttribute)(HWND, DWORD, LPCVOID, DWORD);
typedef UINT(WINAPI *pfn_GetDpiForWindow)(HWND);

// ---------------------------------------------------------------------------
// Shell state (owned exclusively by the locked Win32 STA UI thread)

enum {
	WV2_IDLE = 0,
	WV2_INITING = 1,
	WV2_READY = 2,
	WV2_FAILED = 3
};

static WCHAR g_ui_url[2048];
static HMODULE g_wv2_dll = NULL;
static pfn_CreateWebViewEnvironmentWithOptionsInternal g_create_env = NULL;

static int g_wv2_state = WV2_IDLE;
static uint32_t g_wv2_gen = 0;

static HWND g_main_hwnd = NULL;
static int g_class_registered = 0;
static int g_closing_for_quit = 0;
static HICON g_icon_big = NULL;
static HICON g_icon_small = NULL;
static int g_icon_big_owned = 0;
static int g_icon_small_owned = 0;

static WPR_ICoreWebView2Environment *g_env = NULL;
static WPR_ICoreWebView2Controller *g_controller = NULL;
static WPR_ICoreWebView2Controller2 *g_controller2 = NULL;
static WPR_ICoreWebView2 *g_webview = NULL;

static WPR_EventRegistrationToken g_tok_msg;
static WPR_EventRegistrationToken g_tok_perm;
static WPR_EventRegistrationToken g_tok_newwin;
static WPR_EventRegistrationToken g_tok_fs;
static WPR_EventRegistrationToken g_tok_navstart;
static WPR_EventRegistrationToken g_tok_navdone;
static int g_has_tokens = 0;

static WCHAR g_refresh_script_id[128];
static int g_last_pushed_hz = 0;

// Theme state
static BYTE g_cur_r = WPR_LIGHT_R;
static BYTE g_cur_g = WPR_LIGHT_G;
static BYTE g_cur_b = WPR_LIGHT_B;
static BOOL g_cur_dark = FALSE;
static COLORREF g_bg_colorref = RGB(WPR_LIGHT_R, WPR_LIGHT_G, WPR_LIGHT_B);

static BYTE g_saved_home_r = WPR_LIGHT_R;
static BYTE g_saved_home_g = WPR_LIGHT_G;
static BYTE g_saved_home_b = WPR_LIGHT_B;
static BOOL g_saved_home_dark = FALSE;

// Session & fullscreen geometry state
static BOOL g_in_session = FALSE;
static BOOL g_has_saved_home_rect = FALSE;
static RECT g_saved_home_rect;
static BOOL g_saved_home_maximized = FALSE;
static double g_last_video_aspect = 0.0;

static BOOL g_is_fullscreen = FALSE;
static WINDOWPLACEMENT g_saved_fs_placement;
static LONG g_saved_fs_style = 0;
static LONG g_saved_fs_exstyle = 0;

static ULONGLONG g_last_fallback_tick = 0;

// Forward declarations
static void fail_webview2_and_fallback(const char *stage, HRESULT hr);
static void push_refresh_hz(void);
static void install_refresh_hz_script(int hz);
static void fit_window_to_aspect(double vw, double vh);
static void set_fullscreen(BOOL on);
static void restore_saved_home_rect(void);
void wpr_win_ui_show(void);

// ---------------------------------------------------------------------------
// Dynamic system helpers (DWM, DPI, monitor refresh rate, URI checks)

static pfn_DwmSetWindowAttribute get_dwm_set_attr(void) {
	static pfn_DwmSetWindowAttribute fn = NULL;
	static int tried = 0;
	if (!tried) {
		tried = 1;
		HMODULE h = GetModuleHandleW(L"dwmapi.dll");
		if (!h) h = LoadLibraryExW(L"dwmapi.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
		if (h) fn = (pfn_DwmSetWindowAttribute)(void *)GetProcAddress(h, "DwmSetWindowAttribute");
	}
	return fn;
}

static UINT get_window_dpi(HWND hwnd) {
	static pfn_GetDpiForWindow fn = NULL;
	static int tried = 0;
	if (!tried) {
		tried = 1;
		HMODULE u = GetModuleHandleW(L"user32.dll");
		if (u) fn = (pfn_GetDpiForWindow)(void *)GetProcAddress(u, "GetDpiForWindow");
	}
	if (fn && hwnd) {
		UINT dpi = fn(hwnd);
		if (dpi >= 72 && dpi <= 960) return dpi;
	}
	HDC hdc = GetDC(hwnd);
	UINT dpi = 96;
	if (hdc) {
		int v = GetDeviceCaps(hdc, LOGPIXELSX);
		if (v >= 72 && v <= 960) dpi = (UINT)v;
		ReleaseDC(hwnd, hdc);
	}
	return dpi;
}

static int scale_dpi(int px, UINT dpi) {
	return MulDiv(px, (int)dpi, 96);
}

static int get_window_refresh_hz(HWND hwnd) {
	HMONITOR mon = NULL;
	if (hwnd) {
		mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
	} else {
		POINT pt;
		pt.x = 0;
		pt.y = 0;
		mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
	}
	if (mon) {
		MONITORINFOEXW mi;
		ZeroMemory(&mi, sizeof mi);
		mi.cbSize = sizeof mi;
		if (GetMonitorInfoW(mon, (MONITORINFO *)&mi)) {
			DEVMODEW dm;
			ZeroMemory(&dm, sizeof dm);
			dm.dmSize = sizeof dm;
			if (EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS, &dm)) {
				if (dm.dmDisplayFrequency >= 24 && dm.dmDisplayFrequency <= 1000) {
					return (int)dm.dmDisplayFrequency;
				}
			}
		}
	}
	return 60;
}

static int wcs_starts_ci(const WCHAR *s, const WCHAR *prefix) {
	if (!s || !prefix) return 0;
	while (*prefix) {
		WCHAR a = *s++;
		WCHAR b = *prefix++;
		if (a >= L'A' && a <= L'Z') a = (WCHAR)(a - L'A' + L'a');
		if (b >= L'A' && b <= L'Z') b = (WCHAR)(b - L'A' + L'a');
		if (a != b) return 0;
	}
	return 1;
}

static int is_local_ui_uri_w(const WCHAR *uri) {
	if (!uri) return 0;
	const WCHAR *p = NULL;
	if (wcs_starts_ci(uri, L"http://127.0.0.1:")) p = uri + 17;
	else if (wcs_starts_ci(uri, L"http://localhost:")) p = uri + 17;
	else return 0;
	const WCHAR *digits = p;
	while (*p >= L'0' && *p <= L'9') p++;
	if (p == digits || (p - digits) > 5) return 0;
	return (*p == L'\0' || *p == L'/' || *p == L'?' || *p == L'#');
}

static int is_http_or_https_w(const WCHAR *uri) {
	if (!uri) return 0;
	return wcs_starts_ci(uri, L"https://") || wcs_starts_ci(uri, L"http://");
}

static void trigger_fallback_open(void) {
	ULONGLONG now = GetTickCount64();
	if (g_last_fallback_tick && (now - g_last_fallback_tick < 500)) return;
	g_last_fallback_tick = now;
	wprWinTrayOpen();
}

// ---------------------------------------------------------------------------
// Theme & titlebar coloring (DwmSetWindowAttribute + WebView2 DefaultBackgroundColor)

static void apply_webview_bg_color(void) {
	if (!g_controller2) return;
	WPR_COREWEBVIEW2_COLOR c;
	c.A = 255;
	c.R = g_cur_r;
	c.G = g_cur_g;
	c.B = g_cur_b;
	g_controller2->lpVtbl->put_DefaultBackgroundColor(g_controller2, c);
}

static void apply_window_theme(BYTE r, BYTE g, BYTE b, BOOL is_dark) {
	g_cur_r = r;
	g_cur_g = g;
	g_cur_b = b;
	g_cur_dark = is_dark ? TRUE : FALSE;
	g_bg_colorref = RGB(r, g, b);

	apply_webview_bg_color();

	if (!g_main_hwnd) return;
	pfn_DwmSetWindowAttribute set_attr = get_dwm_set_attr();
	if (set_attr) {
		BOOL dark_val = g_cur_dark ? TRUE : FALSE;
		HRESULT hr = set_attr(g_main_hwnd, WPR_DWMWA_USE_IMMERSIVE_DARK_MODE, &dark_val, sizeof dark_val);
		if (FAILED(hr)) {
			set_attr(g_main_hwnd, WPR_DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, &dark_val, sizeof dark_val);
		}
		COLORREF caption = g_bg_colorref;
		COLORREF text = g_cur_dark ? WPR_DARK_TEXT_RGB : WPR_LIGHT_TEXT_RGB;
		COLORREF border = g_cur_dark ? WPR_DARK_BORDER_RGB : WPR_LIGHT_BORDER_RGB;
		set_attr(g_main_hwnd, WPR_DWMWA_CAPTION_COLOR, &caption, sizeof caption);
		set_attr(g_main_hwnd, WPR_DWMWA_TEXT_COLOR, &text, sizeof text);
		set_attr(g_main_hwnd, WPR_DWMWA_BORDER_COLOR, &border, sizeof border);
	}
	InvalidateRect(g_main_hwnd, NULL, TRUE);
	SetWindowPos(
	    g_main_hwnd, NULL, 0, 0, 0, 0,
	    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
}

static int parse_hex_color(const char *s, BYTE *r, BYTE *g, BYTE *b) {
	if (!s) return 0;
	if (*s == '#') s++;
	if (strlen(s) != 6) return 0;
	unsigned int vals[6];
	for (int i = 0; i < 6; i++) {
		char c = s[i];
		if (c >= '0' && c <= '9') vals[i] = (unsigned int)(c - '0');
		else if (c >= 'a' && c <= 'f') vals[i] = (unsigned int)(c - 'a' + 10);
		else if (c >= 'A' && c <= 'F') vals[i] = (unsigned int)(c - 'A' + 10);
		else return 0;
	}
	*r = (BYTE)((vals[0] << 4) | vals[1]);
	*g = (BYTE)((vals[2] << 4) | vals[3]);
	*b = (BYTE)((vals[4] << 4) | vals[5]);
	return 1;
}

// ---------------------------------------------------------------------------
// Minimal safe JSON object reader (for WebView2 WebMessage JSON)

static const char *json_skip_ws(const char *p) {
	while (p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
	return p;
}

static const char *json_skip_string(const char *p) {
	if (!p || *p != '"') return p;
	p++;
	while (*p) {
		if (*p == '\\') {
			p++;
			if (*p) p++;
		} else if (*p == '"') {
			return p + 1;
		} else {
			p++;
		}
	}
	return p;
}

static const char *json_skip_value(const char *p) {
	p = json_skip_ws(p);
	if (!p || !*p) return p;
	if (*p == '"') return json_skip_string(p);
	if (*p == '{' || *p == '[') {
		char open = *p, close = (*p == '{') ? '}' : ']';
		int depth = 1;
		p++;
		while (*p && depth > 0) {
			if (*p == '"') {
				p = json_skip_string(p);
			} else {
				if (*p == open) depth++;
				else if (*p == close) depth--;
				p++;
			}
		}
		return p;
	}
	while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') {
		p++;
	}
	return p;
}

static int hex4(const char *p, unsigned int *out) {
	unsigned int v = 0;
	for (int i = 0; i < 4; i++) {
		char c = p[i];
		v <<= 4;
		if (c >= '0' && c <= '9') v |= (unsigned int)(c - '0');
		else if (c >= 'a' && c <= 'f') v |= (unsigned int)(c - 'a' + 10);
		else if (c >= 'A' && c <= 'F') v |= (unsigned int)(c - 'A' + 10);
		else return 0;
	}
	*out = v;
	return 1;
}

static void append_utf8_cp(char *dst, size_t cap, size_t *pos, unsigned int cp) {
	if (cp < 0x80) {
		if (*pos + 1 < cap) dst[(*pos)++] = (char)cp;
	} else if (cp < 0x800) {
		if (*pos + 2 < cap) {
			dst[(*pos)++] = (char)(0xC0 | (cp >> 6));
			dst[(*pos)++] = (char)(0x80 | (cp & 0x3F));
		}
	} else if (cp < 0x10000) {
		if (*pos + 3 < cap) {
			dst[(*pos)++] = (char)(0xE0 | (cp >> 12));
			dst[(*pos)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
			dst[(*pos)++] = (char)(0x80 | (cp & 0x3F));
		}
	} else if (cp <= 0x10FFFF) {
		if (*pos + 4 < cap) {
			dst[(*pos)++] = (char)(0xF0 | (cp >> 18));
			dst[(*pos)++] = (char)(0x80 | ((cp >> 12) & 0x3F));
			dst[(*pos)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
			dst[(*pos)++] = (char)(0x80 | (cp & 0x3F));
		}
	}
}

// Parse JSON string starting at p into dst (UTF-8). Returns 1 on success.
static int json_parse_string(const char *p, char *dst, size_t cap) {
	if (!p || !dst || cap == 0) return 0;
	p = json_skip_ws(p);
	if (*p != '"') return 0;
	p++;
	size_t out = 0;
	while (*p && *p != '"') {
		if (*p == '\\') {
			p++;
			if (!*p) break;
			switch (*p) {
			case '"': if (out + 1 < cap) dst[out++] = '"'; p++; break;
			case '\\': if (out + 1 < cap) dst[out++] = '\\'; p++; break;
			case '/': if (out + 1 < cap) dst[out++] = '/'; p++; break;
			case 'b': if (out + 1 < cap) dst[out++] = '\b'; p++; break;
			case 'f': if (out + 1 < cap) dst[out++] = '\f'; p++; break;
			case 'n': if (out + 1 < cap) dst[out++] = '\n'; p++; break;
			case 'r': if (out + 1 < cap) dst[out++] = '\r'; p++; break;
			case 't': if (out + 1 < cap) dst[out++] = '\t'; p++; break;
			case 'u': {
				p++;
				unsigned int cp = 0;
				if (p[0] && p[1] && p[2] && p[3] && hex4(p, &cp)) {
					p += 4;
					if (cp >= 0xD800 && cp <= 0xDBFF && p[0] == '\\' && p[1] == 'u') {
						unsigned int low = 0;
						if (p[2] && p[3] && p[4] && p[5] && hex4(p + 2, &low) && low >= 0xDC00 && low <= 0xDFFF) {
							cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
							p += 6;
						}
					}
					append_utf8_cp(dst, cap, &out, cp);
				}
				break;
			}
			default:
				if (out + 1 < cap) dst[out++] = *p;
				p++;
				break;
			}
		} else {
			if (out + 1 < cap) dst[out++] = *p;
			p++;
		}
	}
	dst[out] = 0;
	return (*p == '"') ? 1 : 0;
}

// Allocate UTF-8 string from JSON string literal (caller frees). Returns NULL on failure.
static char *json_parse_string_alloc(const char *p) {
	p = json_skip_ws(p);
	if (!p || *p != '"') return NULL;
	const char *end = json_skip_string(p);
	size_t max_len = (size_t)(end - p) + 4;
	char *buf = (char *)malloc(max_len);
	if (!buf) return NULL;
	if (!json_parse_string(p, buf, max_len)) {
		free(buf);
		return NULL;
	}
	return buf;
}

static const char *json_find_field(const char *json, const char *key) {
	const char *p = json_skip_ws(json);
	if (!p || *p != '{') return NULL;
	p++;
	while (*p) {
		p = json_skip_ws(p);
		if (*p == '}' || !*p) return NULL;
		if (*p != '"') return NULL;
		char kbuf[64];
		if (!json_parse_string(p, kbuf, sizeof kbuf)) return NULL;
		p = json_skip_string(p);
		p = json_skip_ws(p);
		if (*p != ':') return NULL;
		p = json_skip_ws(p + 1);
		if (strcmp(kbuf, key) == 0) return p;
		p = json_skip_value(p);
		p = json_skip_ws(p);
		if (*p == ',') p++;
	}
	return NULL;
}

static int json_parse_bool(const char *p, BOOL *out) {
	p = json_skip_ws(p);
	if (!p) return 0;
	if (strncmp(p, "true", 4) == 0) {
		*out = TRUE;
		return 1;
	}
	if (strncmp(p, "false", 5) == 0) {
		*out = FALSE;
		return 1;
	}
	return 0;
}

static int json_parse_double(const char *p, double *out) {
	p = json_skip_ws(p);
	if (!p) return 0;
	char *end = NULL;
	double v = strtod(p, &end);
	if (!end || end == p) return 0;
	*out = v;
	return 1;
}

// ---------------------------------------------------------------------------
// Zero-dependency Evergreen WebView2 Runtime discovery & loading

static int file_exists_w(const WCHAR *path) {
	if (!path || !path[0]) return 0;
	DWORD attr = GetFileAttributesW(path);
	return (attr != INVALID_FILE_ATTRIBUTES) && ((attr & FILE_ATTRIBUTE_DIRECTORY) == 0);
}

static int make_dll_from_ver_dir(const WCHAR *ver_dir, WCHAR *out, size_t cap) {
	if (!ver_dir || !ver_dir[0] || !out || cap == 0) return 0;
	size_t len = wcslen(ver_dir);
	while (len > 0 && (ver_dir[len - 1] == L'\\' || ver_dir[len - 1] == L'/')) len--;
	if (len == 0) return 0;
	int n = _snwprintf(out, cap, L"%.*ls\\EBWebView\\%ls\\EmbeddedBrowserWebView.dll", (int)len, ver_dir, WPR_WV2_ARCH);
	if (n <= 0 || (size_t)n >= cap) return 0;
	return file_exists_w(out);
}

static int read_reg_str(HKEY root, const WCHAR *subkey, REGSAM wow_flag, const WCHAR *valname, WCHAR *out, size_t cap) {
	if (!out || cap == 0) return 0;
	out[0] = 0;
	HKEY hk = NULL;
	if (RegOpenKeyExW(root, subkey, 0, KEY_READ | wow_flag, &hk) != ERROR_SUCCESS) return 0;
	DWORD type = 0;
	DWORD cb = (DWORD)(cap * sizeof(WCHAR));
	LONG rc = RegQueryValueExW(hk, valname, NULL, &type, (LPBYTE)out, &cb);
	RegCloseKey(hk);
	if (rc != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ) || cb < sizeof(WCHAR)) {
		out[0] = 0;
		return 0;
	}
	size_t n = (size_t)cb / sizeof(WCHAR);
	out[n < cap ? n : cap - 1] = 0;
	if (type == REG_EXPAND_SZ) {
		WCHAR exp[MAX_PATH * 2];
		DWORD en = ExpandEnvironmentStringsW(out, exp, MAX_PATH * 2);
		if (en > 0 && en < MAX_PATH * 2) {
			wcsncpy(out, exp, cap - 1);
			out[cap - 1] = 0;
		}
	}
	return out[0] != 0;
}

static int try_clients_key(HKEY root, const WCHAR *subkey, REGSAM wow_flag, WCHAR *out, size_t cap) {
	WCHAR pv[128];
	WCHAR loc[MAX_PATH];
	ZeroMemory(pv, sizeof pv);
	ZeroMemory(loc, sizeof loc);
	if (!read_reg_str(root, subkey, wow_flag, L"pv", pv, 128)) return 0;
	if (wcscmp(pv, L"0.0.0.0") == 0) return 0;

	if (read_reg_str(root, subkey, wow_flag, L"location", loc, MAX_PATH)) {
		WCHAR joined[MAX_PATH * 2];
		size_t llen = wcslen(loc);
		while (llen > 0 && (loc[llen - 1] == L'\\' || loc[llen - 1] == L'/')) llen--;
		if (llen > 0) {
			_snwprintf(joined, MAX_PATH * 2, L"%.*ls\\%ls", (int)llen, loc, pv);
			joined[MAX_PATH * 2 - 1] = 0;
			if (make_dll_from_ver_dir(joined, out, cap)) return 1;
			if (make_dll_from_ver_dir(loc, out, cap)) return 1;
		}
	}

	static const WCHAR *const env_roots[] = {L"ProgramFiles(x86)", L"ProgramFiles", L"LocalAppData"};
	for (size_t i = 0; i < sizeof(env_roots) / sizeof(env_roots[0]); i++) {
		WCHAR base[MAX_PATH];
		DWORD n = GetEnvironmentVariableW(env_roots[i], base, MAX_PATH);
		if (n == 0 || n >= MAX_PATH) continue;
		WCHAR vdir[MAX_PATH * 2];
		_snwprintf(vdir, MAX_PATH * 2, L"%ls\\Microsoft\\EdgeWebView\\Application\\%ls", base, pv);
		vdir[MAX_PATH * 2 - 1] = 0;
		if (make_dll_from_ver_dir(vdir, out, cap)) return 1;
	}
	return 0;
}

static int parse_ver4(const WCHAR *s, unsigned int v[4]) {
	v[0] = v[1] = v[2] = v[3] = 0;
	if (!s || !*s) return 0;
	int part = 0;
	int digits = 0;
	for (const WCHAR *p = s; *p; p++) {
		if (*p >= L'0' && *p <= L'9') {
			if (part >= 4) return 0;
			v[part] = v[part] * 10u + (unsigned int)(*p - L'0');
			digits = 1;
		} else if (*p == L'.') {
			if (!digits || part >= 3) return 0;
			part++;
			digits = 0;
		} else {
			return 0;
		}
	}
	return digits && part >= 2;
}

static int cmp_ver4(const unsigned int a[4], const unsigned int b[4]) {
	for (int i = 0; i < 4; i++) {
		if (a[i] != b[i]) return (a[i] > b[i]) ? 1 : -1;
	}
	return 0;
}

static int scan_edgewebview_dir(const WCHAR *env_var, WCHAR *out, size_t cap) {
	WCHAR base[MAX_PATH];
	DWORD n = GetEnvironmentVariableW(env_var, base, MAX_PATH);
	if (n == 0 || n >= MAX_PATH) return 0;
	WCHAR pat[MAX_PATH * 2];
	_snwprintf(pat, MAX_PATH * 2, L"%ls\\Microsoft\\EdgeWebView\\Application\\*", base);
	pat[MAX_PATH * 2 - 1] = 0;

	WIN32_FIND_DATAW fd;
	HANDLE h = FindFirstFileW(pat, &fd);
	if (h == INVALID_HANDLE_VALUE) return 0;

	int found = 0;
	unsigned int best_v[4] = {0, 0, 0, 0};
	WCHAR best_dll[MAX_PATH * 2];
	best_dll[0] = 0;

	do {
		if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
		if (fd.cFileName[0] == L'.') continue;
		unsigned int cur_v[4];
		if (!parse_ver4(fd.cFileName, cur_v)) continue;
		WCHAR vdir[MAX_PATH * 2];
		WCHAR cand[MAX_PATH * 2];
		_snwprintf(vdir, MAX_PATH * 2, L"%ls\\Microsoft\\EdgeWebView\\Application\\%ls", base, fd.cFileName);
		vdir[MAX_PATH * 2 - 1] = 0;
		if (!make_dll_from_ver_dir(vdir, cand, MAX_PATH * 2)) continue;
		if (!found || cmp_ver4(cur_v, best_v) > 0) {
			memcpy(best_v, cur_v, sizeof best_v);
			wcsncpy(best_dll, cand, MAX_PATH * 2 - 1);
			best_dll[MAX_PATH * 2 - 1] = 0;
			found = 1;
		}
	} while (FindNextFileW(h, &fd));
	FindClose(h);

	if (found) {
		wcsncpy(out, best_dll, cap - 1);
		out[cap - 1] = 0;
		return 1;
	}
	return 0;
}

static int find_webview2_dll(WCHAR *out, size_t cap) {
	static const WCHAR *const kClientState =
	    L"SOFTWARE\\Microsoft\\EdgeUpdate\\ClientState\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
	static const WCHAR *const kClientsWow =
	    L"SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
	static const WCHAR *const kClients =
	    L"SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

	// 1. Official WebView2Loader primary lookup: ClientState\<GUID>\EBWebView
	const struct {
		HKEY root;
		REGSAM wow;
	} cs_checks[] = {
	    {HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY},
	    {HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY},
	    {HKEY_CURRENT_USER, KEY_WOW64_32KEY},
	    {HKEY_CURRENT_USER, KEY_WOW64_64KEY},
	};
	for (size_t i = 0; i < sizeof(cs_checks) / sizeof(cs_checks[0]); i++) {
		WCHAR ebdir[MAX_PATH * 2];
		ebdir[0] = 0;
		if (read_reg_str(cs_checks[i].root, kClientState, cs_checks[i].wow, L"EBWebView", ebdir, MAX_PATH * 2)) {
			if (make_dll_from_ver_dir(ebdir, out, cap)) return 1;
		}
	}

	// 2. Clients\<GUID> (pv + location): WOW6432Node HKLM, HKLM, HKCU
	if (try_clients_key(HKEY_LOCAL_MACHINE, kClientsWow, KEY_WOW64_64KEY, out, cap)) return 1;
	if (try_clients_key(HKEY_LOCAL_MACHINE, kClients, KEY_WOW64_32KEY, out, cap)) return 1;
	if (try_clients_key(HKEY_LOCAL_MACHINE, kClients, KEY_WOW64_64KEY, out, cap)) return 1;
	if (try_clients_key(HKEY_CURRENT_USER, kClients, KEY_WOW64_32KEY, out, cap)) return 1;
	if (try_clients_key(HKEY_CURRENT_USER, kClients, KEY_WOW64_64KEY, out, cap)) return 1;

	// 3. Fallback directory scan of EdgeWebView\Application\*
	if (scan_edgewebview_dir(L"ProgramFiles(x86)", out, cap)) return 1;
	if (scan_edgewebview_dir(L"ProgramFiles", out, cap)) return 1;
	if (scan_edgewebview_dir(L"LocalAppData", out, cap)) return 1;

	return 0;
}

static int load_webview2_loader(void) {
	if (g_create_env) return 1;
	WCHAR dll_path[MAX_PATH * 2];
	ZeroMemory(dll_path, sizeof dll_path);
	if (!find_webview2_dll(dll_path, MAX_PATH * 2)) {
		wpr_log("webview2: EmbeddedBrowserWebView.dll not found in registry or Program Files");
		return 0;
	}
	HMODULE h = LoadLibraryExW(dll_path, NULL, LOAD_WITH_ALTERED_SEARCH_PATH);
	if (!h) h = LoadLibraryW(dll_path);
	if (!h) {
		wpr_log("webview2: LoadLibrary failed err=%lu", (unsigned long)GetLastError());
		return 0;
	}
	pfn_CreateWebViewEnvironmentWithOptionsInternal fn =
	    (pfn_CreateWebViewEnvironmentWithOptionsInternal)(void *)GetProcAddress(
	        h, "CreateWebViewEnvironmentWithOptionsInternal");
	if (!fn) {
		wpr_log("webview2: CreateWebViewEnvironmentWithOptionsInternal export missing");
		FreeLibrary(h);
		return 0;
	}
	g_wv2_dll = h;
	g_create_env = fn;
	return 1;
}

static int build_user_data_dir(WCHAR *out, size_t cap) {
	WCHAR base[MAX_PATH];
	ZeroMemory(base, sizeof base);
	DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", base, MAX_PATH);
	if (n == 0 || n >= MAX_PATH) {
		if (FAILED(SHGetFolderPathW(NULL, CSIDL_LOCAL_APPDATA, NULL, 0, base))) return 0;
	}
	WCHAR parent[MAX_PATH * 2];
	_snwprintf(parent, MAX_PATH * 2, L"%ls\\Warmpixel Remote", base);
	parent[MAX_PATH * 2 - 1] = 0;
	CreateDirectoryW(parent, NULL);

	_snwprintf(out, cap, L"%ls\\webview2-profile", parent);
	out[cap - 1] = 0;
	CreateDirectoryW(out, NULL);
	return 1;
}

// ---------------------------------------------------------------------------
// COM callback handler implementations (ref-counted + generation-guarded)

static HRESULT com_qi_common(void *self, REFIID riid, const GUID *own_iid, void **ppv, volatile LONG *ref) {
	if (!ppv) return E_POINTER;
	if (IsEqualIID(riid, &WPR_IID_IUnknown) || IsEqualIID(riid, own_iid)) {
		*ppv = self;
		InterlockedIncrement(ref);
		return S_OK;
	}
	*ppv = NULL;
	return E_NOINTERFACE;
}

// 1. AddScriptToExecuteOnDocumentCreatedCompletedHandler
typedef struct WPR_AddScriptHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_AddScriptHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_AddScriptHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_AddScriptHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(WPR_AddScriptHandler *This, HRESULT errorCode, LPCWSTR id);
} WPR_AddScriptHandlerVtbl;

struct WPR_AddScriptHandler {
	const WPR_AddScriptHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static HRESULT STDMETHODCALLTYPE add_script_qi(WPR_AddScriptHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_AddScriptCompleted, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE add_script_addref(WPR_AddScriptHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE add_script_release(WPR_AddScriptHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE add_script_invoke(WPR_AddScriptHandler *This, HRESULT errorCode, LPCWSTR id) {
	if (This->gen == g_wv2_gen && SUCCEEDED(errorCode) && id && id[0]) {
		wcsncpy(g_refresh_script_id, id, (sizeof(g_refresh_script_id) / sizeof(WCHAR)) - 1);
		g_refresh_script_id[(sizeof(g_refresh_script_id) / sizeof(WCHAR)) - 1] = 0;
	}
	return S_OK;
}
static const WPR_AddScriptHandlerVtbl g_add_script_vtbl = {
    add_script_qi, add_script_addref, add_script_release, add_script_invoke
};

// 2. WebMessageReceivedEventHandler
typedef struct WPR_WebMessageHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_WebMessageHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_WebMessageHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_WebMessageHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(
	    WPR_WebMessageHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2WebMessageReceivedEventArgs *args);
} WPR_WebMessageHandlerVtbl;

struct WPR_WebMessageHandler {
	const WPR_WebMessageHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static void handle_web_message_json(const char *json) {
	const char *tv = json_find_field(json, "t");
	if (!tv) return;
	char type[32];
	if (!json_parse_string(tv, type, sizeof type)) return;

	if (strcmp(type, "theme") == 0) {
		const char *bgv = json_find_field(json, "bg");
		char hex[32];
		BYTE r = 0, g = 0, b = 0;
		if (bgv && json_parse_string(bgv, hex, sizeof hex) && parse_hex_color(hex, &r, &g, &b)) {
			double lum = 0.299 * (double)r + 0.587 * (double)g + 0.114 * (double)b;
			BOOL dark = (lum < 128.0) ? TRUE : FALSE;
			g_saved_home_r = r;
			g_saved_home_g = g;
			g_saved_home_b = b;
			g_saved_home_dark = dark;
			if (!g_in_session) {
				apply_window_theme(r, g, b, dark);
			}
		}
	} else if (strcmp(type, "session") == 0) {
		const char *onv = json_find_field(json, "on");
		BOOL on = FALSE;
		if (!onv || !json_parse_bool(onv, &on)) return;
		if (on == g_in_session) return;
		g_in_session = on;
		g_last_video_aspect = 0.0;

		if (on) {
			if (g_main_hwnd && !g_is_fullscreen && !IsIconic(g_main_hwnd)) {
				g_saved_home_maximized = IsZoomed(g_main_hwnd) ? TRUE : FALSE;
				if (!g_saved_home_maximized) {
					GetWindowRect(g_main_hwnd, &g_saved_home_rect);
				} else {
					WINDOWPLACEMENT wp;
					ZeroMemory(&wp, sizeof wp);
					wp.length = sizeof wp;
					if (GetWindowPlacement(g_main_hwnd, &wp)) {
						g_saved_home_rect = wp.rcNormalPosition;
					} else {
						GetWindowRect(g_main_hwnd, &g_saved_home_rect);
					}
				}
				g_has_saved_home_rect = TRUE;
			}
			apply_window_theme(WPR_SESSION_R, WPR_SESSION_G, WPR_SESSION_B, TRUE);
			push_refresh_hz();
		} else {
			if (g_is_fullscreen) {
				set_fullscreen(FALSE);
			}
			apply_window_theme(g_saved_home_r, g_saved_home_g, g_saved_home_b, g_saved_home_dark);
			restore_saved_home_rect();
		}
	} else if (strcmp(type, "video-aspect") == 0) {
		const char *wv = json_find_field(json, "w");
		const char *hv = json_find_field(json, "h");
		double vw = 0.0, vh = 0.0;
		if (wv && hv && json_parse_double(wv, &vw) && json_parse_double(hv, &vh)) {
			fit_window_to_aspect(vw, vh);
		}
	} else if (strcmp(type, "copy") == 0) {
		const char *textv = json_find_field(json, "text");
		if (textv) {
			char *text = json_parse_string_alloc(textv);
			if (text) {
				if (text[0]) wpr_clip_set_text(text);
				free(text);
			}
		}
	}
}

static HRESULT STDMETHODCALLTYPE webmsg_qi(WPR_WebMessageHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_WebMessageReceived, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE webmsg_addref(WPR_WebMessageHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE webmsg_release(WPR_WebMessageHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE webmsg_invoke(
    WPR_WebMessageHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2WebMessageReceivedEventArgs *args) {
	(void)sender;
	if (This->gen != g_wv2_gen || !args) return S_OK;

	LPWSTR src = NULL;
	if (FAILED(args->lpVtbl->get_Source(args, &src)) || !src) return S_OK;
	int ok = is_local_ui_uri_w(src);
	CoTaskMemFree(src);
	if (!ok) return S_OK;

	LPWSTR wjson = NULL;
	if (SUCCEEDED(args->lpVtbl->get_WebMessageAsJson(args, &wjson)) && wjson) {
		int need = WideCharToMultiByte(CP_UTF8, 0, wjson, -1, NULL, 0, NULL, NULL);
		if (need > 1) {
			char *utf8 = (char *)malloc((size_t)need);
			if (utf8) {
				WideCharToMultiByte(CP_UTF8, 0, wjson, -1, utf8, need, NULL, NULL);
				handle_web_message_json(utf8);
				free(utf8);
			}
		}
		CoTaskMemFree(wjson);
	}
	return S_OK;
}
static const WPR_WebMessageHandlerVtbl g_webmsg_vtbl = {
    webmsg_qi, webmsg_addref, webmsg_release, webmsg_invoke
};

// 3. PermissionRequestedEventHandler
typedef struct WPR_PermissionHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_PermissionHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_PermissionHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_PermissionHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(
	    WPR_PermissionHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2PermissionRequestedEventArgs *args);
} WPR_PermissionHandlerVtbl;

struct WPR_PermissionHandler {
	const WPR_PermissionHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static HRESULT STDMETHODCALLTYPE perm_qi(WPR_PermissionHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_PermissionRequested, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE perm_addref(WPR_PermissionHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE perm_release(WPR_PermissionHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE perm_invoke(
    WPR_PermissionHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2PermissionRequestedEventArgs *args) {
	(void)sender;
	if (This->gen != g_wv2_gen || !args) return S_OK;
	LPWSTR uri = NULL;
	if (SUCCEEDED(args->lpVtbl->get_Uri(args, &uri)) && uri) {
		if (is_local_ui_uri_w(uri)) {
			args->lpVtbl->put_State(args, WPR_COREWEBVIEW2_PERMISSION_STATE_ALLOW);
		}
		CoTaskMemFree(uri);
	}
	return S_OK;
}
static const WPR_PermissionHandlerVtbl g_perm_vtbl = {
    perm_qi, perm_addref, perm_release, perm_invoke
};

// 4. NewWindowRequestedEventHandler
typedef struct WPR_NewWindowHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_NewWindowHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_NewWindowHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_NewWindowHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(
	    WPR_NewWindowHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2NewWindowRequestedEventArgs *args);
} WPR_NewWindowHandlerVtbl;

struct WPR_NewWindowHandler {
	const WPR_NewWindowHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static HRESULT STDMETHODCALLTYPE newwin_qi(WPR_NewWindowHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_NewWindowRequested, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE newwin_addref(WPR_NewWindowHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE newwin_release(WPR_NewWindowHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE newwin_invoke(
    WPR_NewWindowHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2NewWindowRequestedEventArgs *args) {
	(void)sender;
	if (This->gen != g_wv2_gen || !args) return S_OK;
	args->lpVtbl->put_Handled(args, TRUE);
	LPWSTR uri = NULL;
	if (SUCCEEDED(args->lpVtbl->get_Uri(args, &uri)) && uri) {
		if (is_http_or_https_w(uri)) {
			ShellExecuteW(NULL, L"open", uri, NULL, NULL, SW_SHOWNORMAL);
		}
		CoTaskMemFree(uri);
	}
	return S_OK;
}
static const WPR_NewWindowHandlerVtbl g_newwin_vtbl = {
    newwin_qi, newwin_addref, newwin_release, newwin_invoke
};

// 5. ContainsFullScreenElementChangedEventHandler
typedef struct WPR_FullScreenHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_FullScreenHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_FullScreenHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_FullScreenHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(WPR_FullScreenHandler *This, WPR_ICoreWebView2 *sender, IUnknown *args);
} WPR_FullScreenHandlerVtbl;

struct WPR_FullScreenHandler {
	const WPR_FullScreenHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static HRESULT STDMETHODCALLTYPE fs_qi(WPR_FullScreenHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_FullScreenChanged, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE fs_addref(WPR_FullScreenHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE fs_release(WPR_FullScreenHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE fs_invoke(WPR_FullScreenHandler *This, WPR_ICoreWebView2 *sender, IUnknown *args) {
	(void)args;
	if (This->gen != g_wv2_gen || !sender) return S_OK;
	BOOL fs = FALSE;
	if (SUCCEEDED(sender->lpVtbl->get_ContainsFullScreenElement(sender, &fs))) {
		set_fullscreen(fs);
	}
	return S_OK;
}
static const WPR_FullScreenHandlerVtbl g_fs_vtbl = {
    fs_qi, fs_addref, fs_release, fs_invoke
};

// 6. NavigationStartingEventHandler (open external http/https links in default browser)
typedef struct WPR_NavStartingHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_NavStartingHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_NavStartingHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_NavStartingHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(
	    WPR_NavStartingHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2NavigationStartingEventArgs *args);
} WPR_NavStartingHandlerVtbl;

struct WPR_NavStartingHandler {
	const WPR_NavStartingHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static HRESULT STDMETHODCALLTYPE navstart_qi(WPR_NavStartingHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_NavStarting, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE navstart_addref(WPR_NavStartingHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE navstart_release(WPR_NavStartingHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE navstart_invoke(
    WPR_NavStartingHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2NavigationStartingEventArgs *args) {
	(void)sender;
	if (This->gen != g_wv2_gen || !args) return S_OK;
	BOOL user_init = FALSE;
	LPWSTR uri = NULL;
	if (SUCCEEDED(args->lpVtbl->get_IsUserInitiated(args, &user_init)) && user_init &&
	    SUCCEEDED(args->lpVtbl->get_Uri(args, &uri)) && uri) {
		if (is_http_or_https_w(uri) && !is_local_ui_uri_w(uri)) {
			args->lpVtbl->put_Cancel(args, TRUE);
			ShellExecuteW(NULL, L"open", uri, NULL, NULL, SW_SHOWNORMAL);
		}
		CoTaskMemFree(uri);
	}
	return S_OK;
}
static const WPR_NavStartingHandlerVtbl g_navstart_vtbl = {
    navstart_qi, navstart_addref, navstart_release, navstart_invoke
};

// 7. NavigationCompletedEventHandler (push refresh Hz after load/reload)
typedef struct WPR_NavCompletedHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_NavCompletedHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_NavCompletedHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_NavCompletedHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(
	    WPR_NavCompletedHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2NavigationCompletedEventArgs *args);
} WPR_NavCompletedHandlerVtbl;

struct WPR_NavCompletedHandler {
	const WPR_NavCompletedHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static HRESULT STDMETHODCALLTYPE navdone_qi(WPR_NavCompletedHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_NavCompleted, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE navdone_addref(WPR_NavCompletedHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE navdone_release(WPR_NavCompletedHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE navdone_invoke(
    WPR_NavCompletedHandler *This, WPR_ICoreWebView2 *sender, WPR_ICoreWebView2NavigationCompletedEventArgs *args) {
	(void)sender;
	(void)args;
	if (This->gen != g_wv2_gen) return S_OK;
	push_refresh_hz();
	return S_OK;
}
static const WPR_NavCompletedHandlerVtbl g_navdone_vtbl = {
    navdone_qi, navdone_addref, navdone_release, navdone_invoke
};

// 8. CreateCoreWebView2ControllerCompletedHandler
typedef struct WPR_CtrlCompletedHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_CtrlCompletedHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_CtrlCompletedHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_CtrlCompletedHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(
	    WPR_CtrlCompletedHandler *This, HRESULT errorCode, WPR_ICoreWebView2Controller *controller);
} WPR_CtrlCompletedHandlerVtbl;

struct WPR_CtrlCompletedHandler {
	const WPR_CtrlCompletedHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static void resize_webview(void) {
	if (!g_controller || !g_main_hwnd) return;
	RECT rc;
	if (GetClientRect(g_main_hwnd, &rc)) {
		g_controller->lpVtbl->put_Bounds(g_controller, rc);
	}
}

static HRESULT STDMETHODCALLTYPE ctrl_qi(WPR_CtrlCompletedHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_CtrlCompleted, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE ctrl_addref(WPR_CtrlCompletedHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE ctrl_release(WPR_CtrlCompletedHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE ctrl_invoke(
    WPR_CtrlCompletedHandler *This, HRESULT errorCode, WPR_ICoreWebView2Controller *ctrl) {
	if (This->gen != g_wv2_gen || !g_main_hwnd) {
		if (ctrl) ctrl->lpVtbl->Close(ctrl);
		return S_OK;
	}
	if (FAILED(errorCode) || !ctrl) {
		fail_webview2_and_fallback("ControllerCompleted", FAILED(errorCode) ? errorCode : E_POINTER);
		return S_OK;
	}

	KillTimer(g_main_hwnd, WPR_TIMER_WV2_INIT);

	ctrl->lpVtbl->AddRef(ctrl);
	g_controller = ctrl;

	WPR_ICoreWebView2Controller2 *ctrl2 = NULL;
	if (SUCCEEDED(ctrl->lpVtbl->QueryInterface(ctrl, &WPR_IID_ICoreWebView2Controller2, (void **)&ctrl2)) && ctrl2) {
		g_controller2 = ctrl2;
		apply_webview_bg_color();
	}

	WPR_ICoreWebView2 *wv = NULL;
	HRESULT hr = ctrl->lpVtbl->get_CoreWebView2(ctrl, &wv);
	if (FAILED(hr) || !wv) {
		fail_webview2_and_fallback("get_CoreWebView2", FAILED(hr) ? hr : E_POINTER);
		return S_OK;
	}
	g_webview = wv;

	// Configure settings
	WPR_ICoreWebView2Settings *settings = NULL;
	if (SUCCEEDED(wv->lpVtbl->get_Settings(wv, &settings)) && settings) {
		const char *inspect = getenv("WPR_WEB_INSPECT");
		BOOL allow_devtools = (inspect && *inspect && strcmp(inspect, "0") != 0) ? TRUE : FALSE;
		settings->lpVtbl->put_IsScriptEnabled(settings, TRUE);
		settings->lpVtbl->put_IsWebMessageEnabled(settings, TRUE);
		settings->lpVtbl->put_AreDefaultScriptDialogsEnabled(settings, TRUE);
		settings->lpVtbl->put_IsStatusBarEnabled(settings, FALSE);
		settings->lpVtbl->put_IsZoomControlEnabled(settings, FALSE);
		settings->lpVtbl->put_AreDevToolsEnabled(settings, allow_devtools);
		settings->lpVtbl->Release(settings);
	}

	// Register event handlers
	WPR_WebMessageHandler *mh = (WPR_WebMessageHandler *)calloc(1, sizeof *mh);
	if (mh) {
		mh->lpVtbl = &g_webmsg_vtbl;
		mh->ref = 1;
		mh->gen = g_wv2_gen;
		wv->lpVtbl->add_WebMessageReceived(wv, mh, &g_tok_msg);
		mh->lpVtbl->Release(mh);
	}
	WPR_PermissionHandler *ph = (WPR_PermissionHandler *)calloc(1, sizeof *ph);
	if (ph) {
		ph->lpVtbl = &g_perm_vtbl;
		ph->ref = 1;
		ph->gen = g_wv2_gen;
		wv->lpVtbl->add_PermissionRequested(wv, ph, &g_tok_perm);
		ph->lpVtbl->Release(ph);
	}
	WPR_NewWindowHandler *nh = (WPR_NewWindowHandler *)calloc(1, sizeof *nh);
	if (nh) {
		nh->lpVtbl = &g_newwin_vtbl;
		nh->ref = 1;
		nh->gen = g_wv2_gen;
		wv->lpVtbl->add_NewWindowRequested(wv, nh, &g_tok_newwin);
		nh->lpVtbl->Release(nh);
	}
	WPR_FullScreenHandler *fh = (WPR_FullScreenHandler *)calloc(1, sizeof *fh);
	if (fh) {
		fh->lpVtbl = &g_fs_vtbl;
		fh->ref = 1;
		fh->gen = g_wv2_gen;
		wv->lpVtbl->add_ContainsFullScreenElementChanged(wv, fh, &g_tok_fs);
		fh->lpVtbl->Release(fh);
	}
	WPR_NavStartingHandler *nsh = (WPR_NavStartingHandler *)calloc(1, sizeof *nsh);
	if (nsh) {
		nsh->lpVtbl = &g_navstart_vtbl;
		nsh->ref = 1;
		nsh->gen = g_wv2_gen;
		wv->lpVtbl->add_NavigationStarting(wv, nsh, &g_tok_navstart);
		nsh->lpVtbl->Release(nsh);
	}
	WPR_NavCompletedHandler *nch = (WPR_NavCompletedHandler *)calloc(1, sizeof *nch);
	if (nch) {
		nch->lpVtbl = &g_navdone_vtbl;
		nch->ref = 1;
		nch->gen = g_wv2_gen;
		wv->lpVtbl->add_NavigationCompleted(wv, nch, &g_tok_navdone);
		nch->lpVtbl->Release(nch);
	}
	g_has_tokens = 1;

	// Inject refresh rate before initial page load
	int hz = get_window_refresh_hz(g_main_hwnd);
	g_last_pushed_hz = hz;
	install_refresh_hz_script(hz);

	resize_webview();
	BOOL vis = IsWindowVisible(g_main_hwnd) && !IsIconic(g_main_hwnd);
	ctrl->lpVtbl->put_IsVisible(ctrl, vis ? TRUE : FALSE);

	g_wv2_state = WV2_READY;
	wv->lpVtbl->Navigate(wv, g_ui_url);

	if (vis && GetForegroundWindow() == g_main_hwnd) {
		ctrl->lpVtbl->MoveFocus(ctrl, WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
	}
	return S_OK;
}
static const WPR_CtrlCompletedHandlerVtbl g_ctrl_vtbl = {
    ctrl_qi, ctrl_addref, ctrl_release, ctrl_invoke
};

// 9. CreateCoreWebView2EnvironmentCompletedHandler
typedef struct WPR_EnvCompletedHandlerVtbl {
	HRESULT(STDMETHODCALLTYPE *QueryInterface)(WPR_EnvCompletedHandler *This, REFIID riid, void **ppv);
	ULONG(STDMETHODCALLTYPE *AddRef)(WPR_EnvCompletedHandler *This);
	ULONG(STDMETHODCALLTYPE *Release)(WPR_EnvCompletedHandler *This);
	HRESULT(STDMETHODCALLTYPE *Invoke)(
	    WPR_EnvCompletedHandler *This, HRESULT errorCode, WPR_ICoreWebView2Environment *env);
} WPR_EnvCompletedHandlerVtbl;

struct WPR_EnvCompletedHandler {
	const WPR_EnvCompletedHandlerVtbl *lpVtbl;
	volatile LONG ref;
	uint32_t gen;
};

static HRESULT STDMETHODCALLTYPE env_qi(WPR_EnvCompletedHandler *This, REFIID riid, void **ppv) {
	return com_qi_common(This, riid, &WPR_IID_EnvCompleted, ppv, &This->ref);
}
static ULONG STDMETHODCALLTYPE env_addref(WPR_EnvCompletedHandler *This) {
	return (ULONG)InterlockedIncrement(&This->ref);
}
static ULONG STDMETHODCALLTYPE env_release(WPR_EnvCompletedHandler *This) {
	ULONG r = (ULONG)InterlockedDecrement(&This->ref);
	if (r == 0) free(This);
	return r;
}
static HRESULT STDMETHODCALLTYPE env_invoke(
    WPR_EnvCompletedHandler *This, HRESULT errorCode, WPR_ICoreWebView2Environment *env) {
	if (This->gen != g_wv2_gen || !g_main_hwnd) return S_OK;
	if (FAILED(errorCode) || !env) {
		fail_webview2_and_fallback("EnvironmentCompleted", FAILED(errorCode) ? errorCode : E_POINTER);
		return S_OK;
	}
	env->lpVtbl->AddRef(env);
	g_env = env;

	WPR_CtrlCompletedHandler *ch = (WPR_CtrlCompletedHandler *)calloc(1, sizeof *ch);
	if (!ch) {
		fail_webview2_and_fallback("CtrlHandler alloc", E_OUTOFMEMORY);
		return S_OK;
	}
	ch->lpVtbl = &g_ctrl_vtbl;
	ch->ref = 1;
	ch->gen = g_wv2_gen;
	HRESULT hr = env->lpVtbl->CreateCoreWebView2Controller(env, g_main_hwnd, ch);
	ch->lpVtbl->Release(ch);
	if (FAILED(hr)) {
		fail_webview2_and_fallback("CreateCoreWebView2Controller", hr);
	}
	return S_OK;
}
static const WPR_EnvCompletedHandlerVtbl g_env_vtbl = {
    env_qi, env_addref, env_release, env_invoke
};

// ---------------------------------------------------------------------------
// Refresh Hz injection, fullscreen, and aspect-ratio fitting

static void install_refresh_hz_script(int hz) {
	if (!g_webview) return;
	if (g_refresh_script_id[0]) {
		g_webview->lpVtbl->RemoveScriptToExecuteOnDocumentCreated(g_webview, g_refresh_script_id);
		g_refresh_script_id[0] = 0;
	}
	WCHAR js[96];
	_snwprintf(js, 96, L"window.__wprRefreshHz = %d;", hz);
	js[95] = 0;
	WPR_AddScriptHandler *sh = (WPR_AddScriptHandler *)calloc(1, sizeof *sh);
	if (sh) {
		sh->lpVtbl = &g_add_script_vtbl;
		sh->ref = 1;
		sh->gen = g_wv2_gen;
		g_webview->lpVtbl->AddScriptToExecuteOnDocumentCreated(g_webview, js, sh);
		sh->lpVtbl->Release(sh);
	} else {
		g_webview->lpVtbl->AddScriptToExecuteOnDocumentCreated(g_webview, js, NULL);
	}
}

static void push_refresh_hz(void) {
	if (!g_webview || !g_main_hwnd) return;
	int hz = get_window_refresh_hz(g_main_hwnd);
	if (hz != g_last_pushed_hz) {
		g_last_pushed_hz = hz;
		install_refresh_hz_script(hz);
	}
	WCHAR js[160];
	_snwprintf(
	    js, 160,
	    L"window.__wprRefreshHz = %d; window.dispatchEvent(new CustomEvent('wpr-refresh-hz',{detail:%d}));",
	    hz, hz);
	js[159] = 0;
	g_webview->lpVtbl->ExecuteScript(g_webview, js, NULL);
}

static void fit_window_to_aspect(double vw, double vh) {
	if (!g_main_hwnd || !g_in_session || g_is_fullscreen || vw < 16.0 || vh < 16.0) return;
	if (IsIconic(g_main_hwnd) || IsZoomed(g_main_hwnd)) return;

	double aspect = vw / vh;
	if (aspect < 0.35) aspect = 0.35;
	if (aspect > 3.6) aspect = 3.6;
	if (g_last_video_aspect > 0.0 && fabs(aspect - g_last_video_aspect) / g_last_video_aspect < 0.015) return;
	g_last_video_aspect = aspect;

	HMONITOR mon = MonitorFromWindow(g_main_hwnd, MONITOR_DEFAULTTONEAREST);
	if (!mon) return;
	MONITORINFO mi;
	ZeroMemory(&mi, sizeof mi);
	mi.cbSize = sizeof mi;
	if (!GetMonitorInfoW(mon, &mi)) return;

	RECT work = mi.rcWork;
	RECT wr, cr;
	if (!GetWindowRect(g_main_hwnd, &wr) || !GetClientRect(g_main_hwnd, &cr)) return;

	int chrome_w = (wr.right - wr.left) - (cr.right - cr.left);
	int chrome_h = (wr.bottom - wr.top) - (cr.bottom - cr.top);
	int work_w = work.right - work.left;
	int work_h = work.bottom - work.top;

	UINT dpi = get_window_dpi(g_main_hwnd);
	int min_w = scale_dpi(360, dpi);
	int min_h = scale_dpi(220, dpi);

	int max_w = (int)floor((double)(work_w - chrome_w) * 0.94);
	int max_h = (int)floor((double)(work_h - chrome_h) * 0.92);
	if (max_w < min_w || max_h < min_h) return;

	int target_w = max_w;
	int target_h = (int)floor((double)target_w / aspect);
	if (target_h > max_h) {
		target_h = max_h;
		target_w = (int)floor((double)target_h * aspect);
	}
	if (target_w < min_w) target_w = min_w;
	if (target_h < min_h) target_h = min_h;

	int new_w = target_w + chrome_w;
	int new_h = target_h + chrome_h;
	int cx = (wr.left + wr.right) / 2;
	int cy = (wr.top + wr.bottom) / 2;
	int new_x = cx - new_w / 2;
	int new_y = cy - new_h / 2;

	if (new_x < work.left) new_x = work.left;
	if (new_y < work.top) new_y = work.top;
	if (new_x + new_w > work.right) new_x = work.right - new_w;
	if (new_y + new_h > work.bottom) new_y = work.bottom - new_h;
	if (new_x < work.left) new_x = work.left;
	if (new_y < work.top) new_y = work.top;

	SetWindowPos(g_main_hwnd, NULL, new_x, new_y, new_w, new_h, SWP_NOZORDER | SWP_NOACTIVATE);
}

static void set_fullscreen(BOOL on) {
	if (!g_main_hwnd) return;
	on = on ? TRUE : FALSE;
	if (on == g_is_fullscreen) return;

	if (on) {
		ZeroMemory(&g_saved_fs_placement, sizeof g_saved_fs_placement);
		g_saved_fs_placement.length = sizeof g_saved_fs_placement;
		GetWindowPlacement(g_main_hwnd, &g_saved_fs_placement);
		g_saved_fs_style = GetWindowLongW(g_main_hwnd, GWL_STYLE);
		g_saved_fs_exstyle = GetWindowLongW(g_main_hwnd, GWL_EXSTYLE);

		HMONITOR mon = MonitorFromWindow(g_main_hwnd, MONITOR_DEFAULTTONEAREST);
		MONITORINFO mi;
		ZeroMemory(&mi, sizeof mi);
		mi.cbSize = sizeof mi;
		if (!mon || !GetMonitorInfoW(mon, &mi)) return;

		LONG style = g_saved_fs_style & ~(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU);
		LONG exstyle = g_saved_fs_exstyle & ~(WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_STATICEDGE);
		SetWindowLongW(g_main_hwnd, GWL_STYLE, style);
		SetWindowLongW(g_main_hwnd, GWL_EXSTYLE, exstyle);

		RECT r = mi.rcMonitor;
		g_is_fullscreen = TRUE;
		SetWindowPos(
		    g_main_hwnd, HWND_TOP, r.left, r.top, r.right - r.left, r.bottom - r.top,
		    SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
	} else {
		g_is_fullscreen = FALSE;
		SetWindowLongW(g_main_hwnd, GWL_STYLE, g_saved_fs_style);
		SetWindowLongW(g_main_hwnd, GWL_EXSTYLE, g_saved_fs_exstyle);
		SetWindowPlacement(g_main_hwnd, &g_saved_fs_placement);
		SetWindowPos(
		    g_main_hwnd, NULL, 0, 0, 0, 0,
		    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
		apply_window_theme(g_cur_r, g_cur_g, g_cur_b, g_cur_dark);
	}

	resize_webview();
	push_refresh_hz();
	if (g_webview) {
		LPCWSTR js = g_is_fullscreen
		    ? L"window.dispatchEvent(new CustomEvent('wpr-native-fullscreen',{detail:true}));"
		    : L"window.dispatchEvent(new CustomEvent('wpr-native-fullscreen',{detail:false}));";
		g_webview->lpVtbl->ExecuteScript(g_webview, js, NULL);
	}

	if (!g_is_fullscreen) {
		if (g_in_session && g_last_video_aspect > 0.0) {
			double ar = g_last_video_aspect;
			g_last_video_aspect = 0.0;
			fit_window_to_aspect(ar * 1000.0, 1000.0);
		} else if (!g_in_session && g_has_saved_home_rect) {
			restore_saved_home_rect();
		}
	}
}

static void restore_saved_home_rect(void) {
	if (!g_main_hwnd || !g_has_saved_home_rect) return;
	if (g_saved_home_maximized) {
		ShowWindow(g_main_hwnd, SW_MAXIMIZE);
	} else {
		if (IsZoomed(g_main_hwnd)) {
			ShowWindow(g_main_hwnd, SW_RESTORE);
		}
		int w = g_saved_home_rect.right - g_saved_home_rect.left;
		int h = g_saved_home_rect.bottom - g_saved_home_rect.top;
		if (w >= 320 && h >= 240) {
			int x = g_saved_home_rect.left;
			int y = g_saved_home_rect.top;
			HMONITOR mon = MonitorFromRect(&g_saved_home_rect, MONITOR_DEFAULTTONEAREST);
			MONITORINFO mi;
			ZeroMemory(&mi, sizeof mi);
			mi.cbSize = sizeof mi;
			if (mon && GetMonitorInfoW(mon, &mi)) {
				if (x + w > mi.rcWork.right) x = mi.rcWork.right - w;
				if (y + h > mi.rcWork.bottom) y = mi.rcWork.bottom - h;
				if (x < mi.rcWork.left) x = mi.rcWork.left;
				if (y < mi.rcWork.top) y = mi.rcWork.top;
			}
			SetWindowPos(g_main_hwnd, NULL, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
		}
	}
	g_has_saved_home_rect = FALSE;
}

// ---------------------------------------------------------------------------
// Cleanup & fallback

static void release_webview_com(void) {
	if (g_webview && g_has_tokens) {
		g_webview->lpVtbl->remove_WebMessageReceived(g_webview, g_tok_msg);
		g_webview->lpVtbl->remove_PermissionRequested(g_webview, g_tok_perm);
		g_webview->lpVtbl->remove_NewWindowRequested(g_webview, g_tok_newwin);
		g_webview->lpVtbl->remove_ContainsFullScreenElementChanged(g_webview, g_tok_fs);
		g_webview->lpVtbl->remove_NavigationStarting(g_webview, g_tok_navstart);
		g_webview->lpVtbl->remove_NavigationCompleted(g_webview, g_tok_navdone);
		g_has_tokens = 0;
	}
	g_refresh_script_id[0] = 0;
	g_last_pushed_hz = 0;

	if (g_webview) {
		g_webview->lpVtbl->Release(g_webview);
		g_webview = NULL;
	}
	if (g_controller2) {
		g_controller2->lpVtbl->Release(g_controller2);
		g_controller2 = NULL;
	}
	if (g_controller) {
		g_controller->lpVtbl->Close(g_controller);
		g_controller->lpVtbl->Release(g_controller);
		g_controller = NULL;
	}
	if (g_env) {
		g_env->lpVtbl->Release(g_env);
		g_env = NULL;
	}
}

static void fail_webview2_and_fallback(const char *stage, HRESULT hr) {
	wpr_log("webview2: %s failed (hr=0x%08lx); falling back to browser", stage, (unsigned long)hr);
	g_wv2_gen++;
	g_wv2_state = WV2_FAILED;
	release_webview_com();
	if (g_main_hwnd) {
		HWND old = g_main_hwnd;
		KillTimer(old, WPR_TIMER_WV2_INIT);
		g_main_hwnd = NULL;
		g_closing_for_quit = 1;
		DestroyWindow(old);
		g_closing_for_quit = 0;
	}
	trigger_fallback_open();
}

// ---------------------------------------------------------------------------
// Main window procedure & window lifecycle

static void raise_window_foreground(HWND hwnd) {
	if (!hwnd) return;
	HWND fg = GetForegroundWindow();
	DWORD cur_tid = GetCurrentThreadId();
	DWORD fg_tid = fg ? GetWindowThreadProcessId(fg, NULL) : 0;
	BOOL attached = FALSE;
	if (fg_tid && fg_tid != cur_tid) {
		attached = AttachThreadInput(fg_tid, cur_tid, TRUE);
	}
	BringWindowToTop(hwnd);
	SetForegroundWindow(hwnd);
	SetActiveWindow(hwnd);
	if (attached) {
		AttachThreadInput(fg_tid, cur_tid, FALSE);
	}
}

static LRESULT CALLBACK main_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
	switch (msg) {
	case WM_ERASEBKGND: {
		HDC hdc = (HDC)wp;
		RECT rc;
		if (hdc && GetClientRect(hwnd, &rc)) {
			SetDCBrushColor(hdc, g_bg_colorref);
			FillRect(hdc, &rc, (HBRUSH)GetStockObject(DC_BRUSH));
			return 1;
		}
		break;
	}
	case WM_PAINT: {
		PAINTSTRUCT ps;
		HDC hdc = BeginPaint(hwnd, &ps);
		if (hdc) {
			SetDCBrushColor(hdc, g_bg_colorref);
			FillRect(hdc, &ps.rcPaint, (HBRUSH)GetStockObject(DC_BRUSH));
		}
		EndPaint(hwnd, &ps);
		return 0;
	}
	case WM_GETMINMAXINFO: {
		MINMAXINFO *mmi = (MINMAXINFO *)lp;
		if (mmi) {
			UINT dpi = get_window_dpi(hwnd);
			int mw = g_in_session ? 360 : 440;
			int mh = g_in_session ? 220 : 560;
			mmi->ptMinTrackSize.x = scale_dpi(mw, dpi);
			mmi->ptMinTrackSize.y = scale_dpi(mh, dpi);
		}
		return 0;
	}
	case WM_SIZE:
		if (wp == SIZE_MINIMIZED && g_controller) {
			g_controller->lpVtbl->put_IsVisible(g_controller, FALSE);
		}
		if (wp != SIZE_MINIMIZED) {
			if (g_controller && IsWindowVisible(hwnd)) {
				g_controller->lpVtbl->put_IsVisible(g_controller, TRUE);
			}
			resize_webview();
		}
		return 0;
	case WM_MOVE:
	case WM_MOVING:
		if (g_controller) {
			g_controller->lpVtbl->NotifyParentWindowPositionChanged(g_controller);
		}
		return 0;
	case WM_DPICHANGED: {
		const RECT *suggested = (const RECT *)lp;
		if (suggested) {
			SetWindowPos(
			    hwnd, NULL, suggested->left, suggested->top,
			    suggested->right - suggested->left, suggested->bottom - suggested->top,
			    SWP_NOZORDER | SWP_NOACTIVATE);
		}
		resize_webview();
		if (g_controller) {
			g_controller->lpVtbl->NotifyParentWindowPositionChanged(g_controller);
		}
		push_refresh_hz();
		return 0;
	}
	case WM_DISPLAYCHANGE:
		push_refresh_hz();
		return 0;
	case WM_ACTIVATE:
		if (LOWORD(wp) != WA_INACTIVE) {
			if (g_controller) {
				g_controller->lpVtbl->MoveFocus(g_controller, WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
			}
			push_refresh_hz();
		}
		return 0;
	case WM_SETFOCUS:
		if (g_controller) {
			g_controller->lpVtbl->MoveFocus(g_controller, WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
		}
		return 0;
	case WM_TIMER:
		if (wp == WPR_TIMER_WV2_INIT) {
			KillTimer(hwnd, WPR_TIMER_WV2_INIT);
			if (g_wv2_state == WV2_INITING) {
				fail_webview2_and_fallback("init timeout (6s)", HRESULT_FROM_WIN32(ERROR_TIMEOUT));
			}
			return 0;
		}
		break;
	case WM_CLOSE:
		if (!g_closing_for_quit) {
			if (g_is_fullscreen) {
				set_fullscreen(FALSE);
			}
			ShowWindow(hwnd, SW_HIDE);
			if (g_controller) {
				g_controller->lpVtbl->put_IsVisible(g_controller, FALSE);
			}
			return 0;
		}
		DestroyWindow(hwnd);
		return 0;
	case WM_DESTROY:
		if (hwnd == g_main_hwnd) {
			g_main_hwnd = NULL;
		}
		return 0;
	default:
		break;
	}
	return DefWindowProcW(hwnd, msg, wp, lp);
}

static void load_window_icons(HINSTANCE hInst) {
	if (g_icon_big || g_icon_small) return;
	int bx = GetSystemMetrics(SM_CXICON);
	int by = GetSystemMetrics(SM_CYICON);
	if (bx <= 0) bx = 32;
	if (by <= 0) by = 32;
	g_icon_big = (HICON)LoadImageW(hInst, MAKEINTRESOURCEW(1), IMAGE_ICON, bx, by, LR_DEFAULTCOLOR);
	if (g_icon_big) {
		g_icon_big_owned = 1;
	} else {
		g_icon_big = LoadIconW(hInst, MAKEINTRESOURCEW(1));
		if (!g_icon_big) g_icon_big = LoadIconW(NULL, IDI_APPLICATION);
		g_icon_big_owned = 0;
	}

	int sx = GetSystemMetrics(SM_CXSMICON);
	int sy = GetSystemMetrics(SM_CYSMICON);
	if (sx <= 0) sx = 16;
	if (sy <= 0) sy = 16;
	g_icon_small = (HICON)LoadImageW(hInst, MAKEINTRESOURCEW(1), IMAGE_ICON, sx, sy, LR_DEFAULTCOLOR);
	if (g_icon_small) {
		g_icon_small_owned = 1;
	} else {
		g_icon_small = g_icon_big;
		g_icon_small_owned = 0;
	}
}

static HWND create_main_window(void) {
	HINSTANCE hInst = GetModuleHandleW(NULL);
	load_window_icons(hInst);

	if (!g_class_registered) {
		WNDCLASSEXW wc;
		ZeroMemory(&wc, sizeof wc);
		wc.cbSize = sizeof wc;
		wc.style = CS_HREDRAW | CS_VREDRAW;
		wc.lpfnWndProc = main_wnd_proc;
		wc.hInstance = hInst;
		wc.hIcon = g_icon_big;
		wc.hIconSm = g_icon_small;
		wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
		wc.hbrBackground = NULL; // Painted directly with active theme color in WM_ERASEBKGND
		wc.lpszClassName = WPR_MAIN_WND_CLASS;
		if (RegisterClassExW(&wc)) {
			g_class_registered = 1;
		}
	}

	POINT zero_pt;
	zero_pt.x = 0;
	zero_pt.y = 0;
	RECT work;
	ZeroMemory(&work, sizeof work);
	HMONITOR mon = MonitorFromPoint(zero_pt, MONITOR_DEFAULTTOPRIMARY);
	MONITORINFO mi;
	ZeroMemory(&mi, sizeof mi);
	mi.cbSize = sizeof mi;
	if (mon && GetMonitorInfoW(mon, &mi)) {
		work = mi.rcWork;
	} else if (!SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0)) {
		work.left = 0;
		work.top = 0;
		work.right = 1280;
		work.bottom = 800;
	}

	UINT dpi = get_window_dpi(NULL);
	int win_w = scale_dpi(1120, dpi);
	int win_h = scale_dpi(760, dpi);
	int work_w = work.right - work.left;
	int work_h = work.bottom - work.top;
	if (win_w > (work_w * 94) / 100) win_w = (work_w * 94) / 100;
	if (win_h > (work_h * 92) / 100) win_h = (work_h * 92) / 100;
	if (win_w < scale_dpi(440, dpi)) win_w = scale_dpi(440, dpi);
	if (win_h < scale_dpi(560, dpi)) win_h = scale_dpi(560, dpi);

	int x = work.left + (work_w - win_w) / 2;
	int y = work.top + (work_h - win_h) / 2;

	HWND hwnd = CreateWindowExW(
	    0, WPR_MAIN_WND_CLASS, L"Warmpixel Remote",
	    WS_OVERLAPPEDWINDOW,
	    x, y, win_w, win_h,
	    NULL, NULL, hInst, NULL);
	if (!hwnd) return NULL;

	g_main_hwnd = hwnd;
	apply_window_theme(g_saved_home_r, g_saved_home_g, g_saved_home_b, g_saved_home_dark);
	return hwnd;
}

// ---------------------------------------------------------------------------
// Public internal API called from tray_windows.c (on the locked STA UI thread)

void wpr_win_ui_init(const char *url, int open_now) {
	g_ui_url[0] = 0;
	if (url && url[0]) {
		MultiByteToWideChar(CP_UTF8, 0, url, -1, g_ui_url, (int)(sizeof(g_ui_url) / sizeof(WCHAR)));
		g_ui_url[(sizeof(g_ui_url) / sizeof(WCHAR)) - 1] = 0;
	}
	const char *no_wv2 = getenv("WPR_NO_WEBVIEW2");
	if (no_wv2 && strcmp(no_wv2, "1") == 0) {
		g_wv2_state = WV2_FAILED;
	}
	if (open_now) {
		wpr_win_ui_show();
	}
}

void wpr_win_ui_show(void) {
	if (g_wv2_state == WV2_FAILED || !g_ui_url[0]) {
		trigger_fallback_open();
		return;
	}

	if (g_main_hwnd) {
		if (IsIconic(g_main_hwnd)) {
			ShowWindow(g_main_hwnd, SW_RESTORE);
		} else {
			ShowWindow(g_main_hwnd, SW_SHOW);
		}
		if (g_controller) {
			g_controller->lpVtbl->put_IsVisible(g_controller, TRUE);
			resize_webview();
		}
		raise_window_foreground(g_main_hwnd);
		if (g_controller) {
			g_controller->lpVtbl->MoveFocus(g_controller, WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
		}
		push_refresh_hz();
		return;
	}

	if (!load_webview2_loader()) {
		g_wv2_state = WV2_FAILED;
		trigger_fallback_open();
		return;
	}

	WCHAR profile_dir[MAX_PATH * 2];
	ZeroMemory(profile_dir, sizeof profile_dir);
	if (!build_user_data_dir(profile_dir, MAX_PATH * 2)) {
		wpr_log("webview2: failed to resolve LocalAppData profile directory");
		g_wv2_state = WV2_FAILED;
		trigger_fallback_open();
		return;
	}

	if (!create_main_window()) {
		wpr_log("webview2: CreateWindowExW failed err=%lu", (unsigned long)GetLastError());
		g_wv2_state = WV2_FAILED;
		trigger_fallback_open();
		return;
	}

	g_wv2_state = WV2_INITING;
	g_wv2_gen++;

	WPR_EnvCompletedHandler *eh = (WPR_EnvCompletedHandler *)calloc(1, sizeof *eh);
	if (!eh) {
		fail_webview2_and_fallback("EnvHandler alloc", E_OUTOFMEMORY);
		return;
	}
	eh->lpVtbl = &g_env_vtbl;
	eh->ref = 1;
	eh->gen = g_wv2_gen;

	// Official WebView2Loader call: checkRunningInstance=true, runtimeType=0 (Evergreen installed)
	HRESULT hr = g_create_env(true, 0, profile_dir, NULL, eh);
	eh->lpVtbl->Release(eh);
	if (FAILED(hr)) {
		fail_webview2_and_fallback("CreateWebViewEnvironmentWithOptionsInternal", hr);
		return;
	}

	// Guard against synchronous callback failure inside g_create_env
	if (!g_main_hwnd || g_wv2_state == WV2_FAILED) {
		return;
	}
	if (g_wv2_state == WV2_INITING) {
		SetTimer(g_main_hwnd, WPR_TIMER_WV2_INIT, WPR_WV2_INIT_TIMEOUT_MS, NULL);
	}

	ShowWindow(g_main_hwnd, SW_SHOW);
	UpdateWindow(g_main_hwnd);
	raise_window_foreground(g_main_hwnd);
	if (g_controller) {
		g_controller->lpVtbl->put_IsVisible(g_controller, TRUE);
		resize_webview();
		g_controller->lpVtbl->MoveFocus(g_controller, WPR_COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
	}
}

void wpr_win_ui_destroy(void) {
	g_wv2_gen++;
	release_webview_com();
	if (g_main_hwnd) {
		HWND old = g_main_hwnd;
		KillTimer(old, WPR_TIMER_WV2_INIT);
		g_main_hwnd = NULL;
		g_closing_for_quit = 1;
		DestroyWindow(old);
		g_closing_for_quit = 0;
	}
	if (g_icon_small_owned && g_icon_small) {
		DestroyIcon(g_icon_small);
	}
	g_icon_small = NULL;
	g_icon_small_owned = 0;
	if (g_icon_big_owned && g_icon_big) {
		DestroyIcon(g_icon_big);
	}
	g_icon_big = NULL;
	g_icon_big_owned = 0;
	if (g_class_registered) {
		UnregisterClassW(WPR_MAIN_WND_CLASS, GetModuleHandleW(NULL));
		g_class_registered = 0;
	}
	g_wv2_state = WV2_IDLE;
}
