// native_windows.c — Windows implementation of native.h (everything except video,
// which lives in video_windows.c).
//
//   displays   DXGI adapters/outputs + QueryDisplayConfig friendly names
//   audio      WASAPI loopback on the default render endpoint, 48 kHz stereo float32
//   cursor     GetCursorInfo poller (~30 Hz) -> straight RGBA shapes
//   input      SendInput from a dedicated thread (callers only enqueue)
//   privacy    topmost black windows with WDA_EXCLUDEFROMCAPTURE (Win10 2004+)
//   block      WH_KEYBOARD_LL / WH_MOUSE_LL hooks that drop non-injected events
//   power      LockWorkStation / ExitWindowsEx / SetSuspendState / SendSAS
//   clipboard  CF_UNICODETEXT <-> UTF-8, "PNG" / CF_DIB(V5) <-> PNG via WIC
#include "wpr_windows.h"

#include <audioclient.h>
#include <mfapi.h>
#include <mmdeviceapi.h>
#include <mmreg.h>
#include <math.h>
#include <stdarg.h>
#include <wincodec.h>

// GUIDs that mingw headers only declare (or only define for C++).
static const GUID WPR_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = WPR_GUID(0x00000003, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71);
static const GUID WPR_KSDATAFORMAT_SUBTYPE_PCM = WPR_GUID(0x00000001, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71);

#ifndef SPEAKER_FRONT_LEFT
#define SPEAKER_FRONT_LEFT 0x1
#define SPEAKER_FRONT_RIGHT 0x2
#endif
#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000
#endif
#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif
#ifndef DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
#define DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 ((DPI_AWARENESS_CONTEXT)-4)
#endif

// ---------------------------------------------------------------------------
// basics

int wpr_debug = 0;

void wpr_log(const char *fmt, ...) {
	va_list ap;
	va_start(ap, fmt);
	fputs("wpr: ", stderr);
	vfprintf(stderr, fmt, ap);
	fputc('\n', stderr);
	fflush(stderr);
	va_end(ap);
}

void wpr_set_err(char *err, int errlen, const char *fmt, ...) {
	if (!err || errlen <= 0) return;
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(err, (size_t)errlen, fmt, ap);
	va_end(ap);
	err[errlen - 1] = 0;
}

int wpr_com_enter(void) {
	HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
	return hr == S_OK || hr == S_FALSE;
}

void wpr_com_leave(int entered) {
	if (entered) CoUninitialize();
}

FARPROC wpr_sys_proc(const wchar_t *dll, const char *name) {
	HMODULE h = GetModuleHandleW(dll);
	if (!h) h = LoadLibraryExW(dll, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
	if (!h) return NULL;
	return GetProcAddress(h, name);
}

typedef LONG(WINAPI *pfn_RtlGetVersion)(PRTL_OSVERSIONINFOW);

DWORD wpr_os_build(void) {
	static volatile LONG build = 0;
	if (build) return (DWORD)build;
	RTL_OSVERSIONINFOW vi;
	ZeroMemory(&vi, sizeof vi);
	vi.dwOSVersionInfoSize = sizeof vi;
	pfn_RtlGetVersion f = (pfn_RtlGetVersion)(void *)wpr_sys_proc(L"ntdll.dll", "RtlGetVersion");
	if (f && f(&vi) == 0) InterlockedExchange(&build, (LONG)vi.dwBuildNumber);
	return (DWORD)build;
}

static volatile LONGLONG g_qpf;

int64_t wpr_now_us(void) {
	LONGLONG f = g_qpf;
	if (!f) {
		LARGE_INTEGER x;
		QueryPerformanceFrequency(&x);
		f = x.QuadPart;
		g_qpf = f;
	}
	LARGE_INTEGER c;
	QueryPerformanceCounter(&c);
	return (int64_t)((c.QuadPart / f) * 1000000 + (c.QuadPart % f) * 1000000 / f);
}

// Desktop handle each thread switched to (owned by us; closed on the next switch).
static DWORD g_desk_tls = TLS_OUT_OF_INDEXES;
static INIT_ONCE g_desk_once = INIT_ONCE_STATIC_INIT;

static BOOL CALLBACK desk_once_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
	(void)once;
	(void)param;
	(void)ctx;
	g_desk_tls = TlsAlloc();
	return TRUE;
}

int wpr_attach_input_desktop(void) {
	InitOnceExecuteOnce(&g_desk_once, desk_once_cb, NULL, NULL);
	HDESK in = OpenInputDesktop(0, FALSE, GENERIC_ALL);
	if (!in) in = OpenInputDesktop(0, FALSE, MAXIMUM_ALLOWED);
	if (!in) return 0;
	HDESK cur = GetThreadDesktop(GetCurrentThreadId());
	WCHAR a[128] = {0}, b[128] = {0};
	DWORD n = 0;
	GetUserObjectInformationW(in, UOI_NAME, a, sizeof a - sizeof(WCHAR), &n);
	if (cur) GetUserObjectInformationW(cur, UOI_NAME, b, sizeof b - sizeof(WCHAR), &n);
	if (cur && wcscmp(a, b) == 0) {
		CloseDesktop(in);
		return 0;
	}
	if (!SetThreadDesktop(in)) {
		CloseDesktop(in);
		return 0;
	}
	if (g_desk_tls != TLS_OUT_OF_INDEXES) {
		HDESK prev = (HDESK)TlsGetValue(g_desk_tls);
		if (prev) CloseDesktop(prev);
		TlsSetValue(g_desk_tls, in);
	}
	WPR_DBG("thread %lu switched to desktop %ls", GetCurrentThreadId(), a);
	return 1;
}

void wpr_utf16_to_utf8(const WCHAR *src, char *dst, int dstlen) {
	if (!dst || dstlen <= 0) return;
	dst[0] = 0;
	if (!src) return;
	int n = (int)wcslen(src);
	while (n > 0) {
		int r = WideCharToMultiByte(CP_UTF8, 0, src, n, dst, dstlen - 1, NULL, NULL);
		if (r > 0) {
			dst[r] = 0;
			return;
		}
		n--;
		if (n > 0 && IS_HIGH_SURROGATE(src[n - 1])) n--;
	}
}

// malloc'd UTF-8 from n UTF-16 units (no terminator needed).
static char *utf16n_to_utf8_alloc(const WCHAR *w, int n) {
	if (n <= 0) {
		char *e = malloc(1);
		if (e) e[0] = 0;
		return e;
	}
	int len = WideCharToMultiByte(CP_UTF8, 0, w, n, NULL, 0, NULL, NULL);
	if (len <= 0) return NULL;
	char *s = malloc((size_t)len + 1);
	if (!s) return NULL;
	WideCharToMultiByte(CP_UTF8, 0, w, n, s, len, NULL, NULL);
	s[len] = 0;
	return s;
}

// malloc'd NUL-terminated UTF-16 from UTF-8; *outn = units without the terminator.
static WCHAR *utf8_to_utf16_alloc(const char *s, int *outn) {
	if (!s) s = "";
	int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
	if (n <= 0) return NULL;
	WCHAR *w = malloc((size_t)n * sizeof(WCHAR));
	if (!w) return NULL;
	MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
	if (outn) *outn = n - 1;
	return w;
}

// ---------------------------------------------------------------------------
// init

typedef BOOL(WINAPI *pfn_SetProcessDpiAwarenessContext)(DPI_AWARENESS_CONTEXT);
typedef HRESULT(WINAPI *pfn_SetProcessDpiAwareness)(int);

static INIT_ONCE g_init_once = INIT_ONCE_STATIC_INIT;
static int g_mf_ok;

static BOOL CALLBACK init_once_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
	(void)once;
	(void)param;
	(void)ctx;
	const char *d = getenv("WPR_DEBUG");
	wpr_debug = d && *d && strcmp(d, "0") != 0;
	wpr_now_us();

	// Per-monitor v2 DPI awareness: every coordinate we hand out or accept is in
	// physical pixels (DXGI, GetCursorInfo, SendInput, monitor rects).
	pfn_SetProcessDpiAwarenessContext spdac =
	    (pfn_SetProcessDpiAwarenessContext)(void *)GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetProcessDpiAwarenessContext");
	BOOL dpi = FALSE;
	if (spdac) {
		dpi = spdac(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
		if (!dpi && GetLastError() == ERROR_ACCESS_DENIED) dpi = TRUE; // already set (manifest)
		if (!dpi) dpi = spdac(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE);
	}
	if (!dpi) {
		pfn_SetProcessDpiAwareness spda = (pfn_SetProcessDpiAwareness)(void *)wpr_sys_proc(L"shcore.dll", "SetProcessDpiAwareness");
		if (spda) dpi = SUCCEEDED(spda(2 /* PROCESS_PER_MONITOR_DPI_AWARE */));
		if (!dpi) SetProcessDPIAware();
	}

	int com = wpr_com_enter();
	HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
	g_mf_ok = SUCCEEDED(hr);
	wpr_com_leave(com);
	WPR_DBG("init: build %lu, MFStartup 0x%08lx", wpr_os_build(), (unsigned long)hr);
	return TRUE;
}

void wpr_ensure_init(void) { InitOnceExecuteOnce(&g_init_once, init_once_cb, NULL, NULL); }

int wpr_init(void) {
	wpr_ensure_init();
	return g_mf_ok ? 0 : -1;
}

// ---------------------------------------------------------------------------
// displays

int wpr_enum_outputs(wpr_output_info *out, int max) {
	IDXGIFactory1 *f = NULL;
	if (FAILED(CreateDXGIFactory1(&IID_IDXGIFactory1, (void **)&f)) || !f) return 0;
	int n = 0;
	for (UINT a = 0; n < max; a++) {
		IDXGIAdapter1 *ad = NULL;
		if (FAILED(IDXGIFactory1_EnumAdapters1(f, a, &ad)) || !ad) break;
		DXGI_ADAPTER_DESC1 ad1;
		ZeroMemory(&ad1, sizeof ad1);
		IDXGIAdapter1_GetDesc1(ad, &ad1);
		for (UINT k = 0; n < max; k++) {
			IDXGIOutput *o = NULL;
			if (FAILED(IDXGIAdapter1_EnumOutputs(ad, k, &o)) || !o) break;
			DXGI_OUTPUT_DESC od;
			if (SUCCEEDED(IDXGIOutput_GetDesc(o, &od)) && od.AttachedToDesktop) {
				int dup = 0;
				for (int i = 0; i < n; i++) {
					// Hybrid GPUs can expose the same GDI output under two adapters; clone mode
					// gives two outputs with the same desktop rectangle. Keep the first.
					if (wcscmp(out[i].dev, od.DeviceName) == 0 || EqualRect(&out[i].rect, &od.DesktopCoordinates)) dup = 1;
				}
				if (!dup) {
					wpr_output_info *d = &out[n++];
					ZeroMemory(d, sizeof *d);
					d->id = ((uint32_t)a << 8) | (uint32_t)k;
					d->adapter = (int)a;
					d->output = (int)k;
					d->luid = ad1.AdapterLuid;
					d->rect = od.DesktopCoordinates;
					d->mon = od.Monitor;
					d->rotation = od.Rotation;
					lstrcpynW(d->dev, od.DeviceName, 32);
					MONITORINFO mi;
					mi.cbSize = sizeof mi;
					if (GetMonitorInfoW(od.Monitor, &mi)) {
						d->primary = (mi.dwFlags & MONITORINFOF_PRIMARY) ? 1 : 0;
					} else {
						d->primary = od.DesktopCoordinates.left == 0 && od.DesktopCoordinates.top == 0;
					}
				}
			}
			IDXGIOutput_Release(o);
		}
		IDXGIAdapter1_Release(ad);
	}
	IDXGIFactory1_Release(f);
	return n;
}

static SRWLOCK g_outs_lock = SRWLOCK_INIT;
static wpr_output_info g_outs[16];
static int g_outs_n;
static int64_t g_outs_t;

int wpr_output_rect(uint32_t id, RECT *rc) {
	int found = 0;
	AcquireSRWLockExclusive(&g_outs_lock);
	int64_t now = wpr_now_us();
	int refreshed = 0;
	if (g_outs_n == 0 || now - g_outs_t > 2000000) {
		g_outs_n = wpr_enum_outputs(g_outs, 16);
		g_outs_t = now;
		refreshed = 1;
	}
	for (int pass = 0; pass < 2 && !found; pass++) {
		for (int i = 0; i < g_outs_n; i++) {
			if (g_outs[i].id == id) {
				*rc = g_outs[i].rect;
				found = 1;
				break;
			}
		}
		if (!found && !refreshed) {
			g_outs_n = wpr_enum_outputs(g_outs, 16);
			g_outs_t = now;
			refreshed = 1;
		} else {
			break;
		}
	}
	if (!found) {
		for (int i = 0; i < g_outs_n; i++) {
			if (g_outs[i].primary) {
				*rc = g_outs[i].rect;
				found = 1;
			}
		}
	}
	ReleaseSRWLockExclusive(&g_outs_lock);
	if (!found) {
		rc->left = 0;
		rc->top = 0;
		rc->right = GetSystemMetrics(SM_CXSCREEN);
		rc->bottom = GetSystemMetrics(SM_CYSCREEN);
	}
	return found;
}

// Friendly monitor name + precise refresh rate from the display configuration.
static void display_extra(const WCHAR *gdi, WCHAR *name, int namelen, int *hz) {
	name[0] = 0;
	UINT32 np = 0, nm = 0;
	if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &np, &nm) == ERROR_SUCCESS && np && nm) {
		DISPLAYCONFIG_PATH_INFO *paths = calloc(np, sizeof *paths);
		DISPLAYCONFIG_MODE_INFO *modes = calloc(nm, sizeof *modes);
		if (paths && modes && QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &np, paths, &nm, modes, NULL) == ERROR_SUCCESS) {
			for (UINT32 i = 0; i < np; i++) {
				DISPLAYCONFIG_SOURCE_DEVICE_NAME src;
				ZeroMemory(&src, sizeof src);
				src.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
				src.header.size = sizeof src;
				src.header.adapterId = paths[i].sourceInfo.adapterId;
				src.header.id = paths[i].sourceInfo.id;
				if (DisplayConfigGetDeviceInfo(&src.header) != ERROR_SUCCESS || wcscmp(src.viewGdiDeviceName, gdi) != 0) continue;
				DISPLAYCONFIG_RATIONAL rr = paths[i].targetInfo.refreshRate;
				if (rr.Denominator && rr.Numerator) {
					int r = (int)(((double)rr.Numerator / rr.Denominator) + 0.5);
					if (r > 1) *hz = r;
				}
				DISPLAYCONFIG_TARGET_DEVICE_NAME tgt;
				ZeroMemory(&tgt, sizeof tgt);
				tgt.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
				tgt.header.size = sizeof tgt;
				tgt.header.adapterId = paths[i].targetInfo.adapterId;
				tgt.header.id = paths[i].targetInfo.id;
				if (DisplayConfigGetDeviceInfo(&tgt.header) == ERROR_SUCCESS) {
					if (tgt.monitorFriendlyDeviceName[0]) {
						lstrcpynW(name, tgt.monitorFriendlyDeviceName, namelen);
					} else {
						DISPLAYCONFIG_VIDEO_OUTPUT_TECHNOLOGY t = tgt.outputTechnology;
						if (t == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL || t == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED ||
						    t == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED || t == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS)
							lstrcpynW(name, L"Built-in Display", namelen);
					}
				}
				break;
			}
		}
		free(paths);
		free(modes);
	}
	if (!name[0]) {
		DISPLAY_DEVICEW dd;
		ZeroMemory(&dd, sizeof dd);
		dd.cb = sizeof dd;
		if (EnumDisplayDevicesW(gdi, 0, &dd, 0) && dd.DeviceString[0]) lstrcpynW(name, dd.DeviceString, namelen);
	}
}

int wpr_list_displays(wpr_display *out, int max) {
	wpr_ensure_init();
	if (!out || max <= 0) return 0;
	wpr_output_info oi[16];
	int n = wpr_enum_outputs(oi, 16);
	int c = 0;
	for (int i = 0; i < n && c < max; i++) {
		wpr_display *d = &out[c++];
		memset(d, 0, sizeof *d);
		d->id = oi[i].id;
		d->x = oi[i].rect.left;
		d->y = oi[i].rect.top;
		d->w = oi[i].rect.right - oi[i].rect.left;
		d->h = oi[i].rect.bottom - oi[i].rect.top;
		d->pw = d->w;
		d->ph = d->h;
		d->primary = oi[i].primary;
		int hz = 0;
		DEVMODEW dm;
		ZeroMemory(&dm, sizeof dm);
		dm.dmSize = sizeof dm;
		if (EnumDisplaySettingsW(oi[i].dev, ENUM_CURRENT_SETTINGS, &dm) && dm.dmDisplayFrequency > 1) hz = (int)dm.dmDisplayFrequency;
		WCHAR name[128];
		display_extra(oi[i].dev, name, 128, &hz);
		if (!name[0]) _snwprintf(name, 128, L"Display %d", c);
		name[127] = 0;
		d->refresh_hz = hz > 1 ? hz : 60;
		wpr_utf16_to_utf8(name, d->name, (int)sizeof d->name);
	}
	return c;
}

// Windows has no per-app capture/injection consent; UIPI limits are noted in docs.
int wpr_perm(int which) {
	(void)which;
	return 1;
}

void wpr_perm_request(int which) { (void)which; }

typedef HANDLE(WINAPI *pfn_AvSetMmThreadCharacteristicsW)(LPCWSTR, LPDWORD);

void wpr_boost_thread(const wchar_t *mmcss_task, int prio) {
	pfn_AvSetMmThreadCharacteristicsW av = (pfn_AvSetMmThreadCharacteristicsW)(void *)wpr_sys_proc(L"avrt.dll", "AvSetMmThreadCharacteristicsW");
	DWORD idx = 0;
	if (!(av && mmcss_task && av(mmcss_task, &idx))) SetThreadPriority(GetCurrentThread(), prio);
}

// ---------------------------------------------------------------------------
// cursor shape watcher

typedef struct {
	uintptr_t handle;
	HANDLE thread, stop;
	SRWLOCK cb;
	int dead;
	HCURSOR last;
	uint64_t last_hash;
} cursor_watch;

static wpr_registry g_cursor_reg = {SRWLOCK_INIT, {0}, {0}};

static uint64_t fnv64(const uint8_t *p, size_t n, uint64_t h) {
	for (size_t i = 0; i < n; i++) {
		h ^= p[i];
		h *= 1099511628211ULL;
	}
	return h;
}

static uint8_t *dib_bits32(HDC dc, HBITMAP bmp, int w, int h) {
	BITMAPINFO bi;
	ZeroMemory(&bi, sizeof bi);
	bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
	bi.bmiHeader.biWidth = w;
	bi.bmiHeader.biHeight = -h;
	bi.bmiHeader.biPlanes = 1;
	bi.bmiHeader.biBitCount = 32;
	bi.bmiHeader.biCompression = BI_RGB;
	uint8_t *buf = malloc((size_t)w * h * 4);
	if (!buf) return NULL;
	if (GetDIBits(dc, bmp, 0, (UINT)h, buf, &bi, DIB_RGB_COLORS) != h) {
		free(buf);
		return NULL;
	}
	return buf;
}

// 1 bpp rows, top-down; returns bit accessor info. *one_set: bit value 1 means "set".
static uint8_t *dib_bits1(HDC dc, HBITMAP bmp, int w, int h, int *stride) {
	struct {
		BITMAPINFOHEADER h;
		RGBQUAD pal[2];
	} bi;
	ZeroMemory(&bi, sizeof bi);
	bi.h.biSize = sizeof(BITMAPINFOHEADER);
	bi.h.biWidth = w;
	bi.h.biHeight = -h;
	bi.h.biPlanes = 1;
	bi.h.biBitCount = 1;
	bi.h.biCompression = BI_RGB;
	*stride = ((w + 31) / 32) * 4;
	uint8_t *buf = malloc((size_t)*stride * h);
	if (!buf) return NULL;
	if (GetDIBits(dc, bmp, 0, (UINT)h, buf, (BITMAPINFO *)&bi, DIB_RGB_COLORS) != h) {
		free(buf);
		return NULL;
	}
	// Normalise so that a 1 bit always means "white" (set).
	int one_white = (bi.pal[1].rgbRed | bi.pal[1].rgbGreen | bi.pal[1].rgbBlue) != 0;
	if (!one_white) {
		for (size_t i = 0; i < (size_t)*stride * h; i++) buf[i] = (uint8_t)~buf[i];
	}
	return buf;
}

static int bit_at(const uint8_t *rows, int stride, int x, int y) { return (rows[(size_t)y * stride + (x >> 3)] >> (7 - (x & 7))) & 1; }

// Converts any HCURSOR to straight RGBA. Monochrome "invert" pixels (I-beam etc.)
// become black with a white outline so they stay visible on any background.
static uint8_t *cursor_to_rgba(HCURSOR hc, int *ow, int *oh, int *hx, int *hy) {
	ICONINFO ii;
	if (!GetIconInfo(hc, &ii)) return NULL;
	*hx = (int)ii.xHotspot;
	*hy = (int)ii.yHotspot;
	uint8_t *out = NULL;
	HDC dc = CreateCompatibleDC(NULL);
	BITMAP bm;
	if (ii.hbmColor && GetObjectW(ii.hbmColor, sizeof bm, &bm)) {
		int w = bm.bmWidth, h = bm.bmHeight;
		if (w > 0 && h > 0 && w <= 512 && h <= 512) {
			uint8_t *col = dib_bits32(dc, ii.hbmColor, w, h);
			int ms = 0;
			uint8_t *mask = ii.hbmMask ? dib_bits1(dc, ii.hbmMask, w, h, &ms) : NULL;
			if (col && (out = malloc((size_t)w * h * 4))) {
				int has_alpha = 0;
				for (int i = 0; i < w * h; i++) {
					if (col[i * 4 + 3]) {
						has_alpha = 1;
						break;
					}
				}
				for (int y = 0; y < h; y++) {
					for (int x = 0; x < w; x++) {
						const uint8_t *s = col + ((size_t)y * w + x) * 4;
						uint8_t *d = out + ((size_t)y * w + x) * 4;
						d[0] = s[2];
						d[1] = s[1];
						d[2] = s[0];
						if (has_alpha) {
							d[3] = s[3];
						} else {
							int m = mask ? bit_at(mask, ms, x, y) : 0;
							d[3] = (!m || (s[0] | s[1] | s[2])) ? 255 : 0;
						}
					}
				}
				*ow = w;
				*oh = h;
			}
			free(col);
			free(mask);
		}
	} else if (ii.hbmMask && GetObjectW(ii.hbmMask, sizeof bm, &bm)) {
		int w = bm.bmWidth, h = bm.bmHeight / 2;
		if (w > 0 && h > 0 && w <= 512 && h <= 512) {
			int ms = 0;
			uint8_t *mask = dib_bits1(dc, ii.hbmMask, w, h * 2, &ms);
			uint8_t *inv = calloc((size_t)w * h, 1);
			if (mask && inv && (out = calloc((size_t)w * h * 4, 1))) {
				for (int y = 0; y < h; y++) {
					for (int x = 0; x < w; x++) {
						int a = bit_at(mask, ms, x, y), xr = bit_at(mask, ms, x, y + h);
						uint8_t *d = out + ((size_t)y * w + x) * 4;
						if (!a) { // opaque black or white
							uint8_t v = xr ? 255 : 0;
							d[0] = d[1] = d[2] = v;
							d[3] = 255;
						} else if (xr) { // invert screen
							d[3] = 255;
							inv[(size_t)y * w + x] = 1;
						}
					}
				}
				for (int y = 0; y < h; y++) {
					for (int x = 0; x < w; x++) {
						uint8_t *d = out + ((size_t)y * w + x) * 4;
						if (d[3]) continue;
						int adj = 0;
						for (int dy = -1; dy <= 1 && !adj; dy++) {
							for (int dx = -1; dx <= 1; dx++) {
								int nx = x + dx, ny = y + dy;
								if (nx >= 0 && ny >= 0 && nx < w && ny < h && inv[(size_t)ny * w + nx]) {
									adj = 1;
									break;
								}
							}
						}
						if (adj) {
							d[0] = d[1] = d[2] = 255;
							d[3] = 200;
						}
					}
				}
				*ow = w;
				*oh = h;
			}
			free(mask);
			free(inv);
		}
	}
	DeleteDC(dc);
	if (ii.hbmColor) DeleteObject(ii.hbmColor);
	if (ii.hbmMask) DeleteObject(ii.hbmMask);
	return out;
}

static void cursor_tick(cursor_watch *c) {
	CURSORINFO ci;
	ZeroMemory(&ci, sizeof ci);
	ci.cbSize = sizeof ci;
	if (!GetCursorInfo(&ci)) return;
	if (!(ci.flags & CURSOR_SHOWING) || !ci.hCursor || ci.hCursor == c->last) return;
	int w = 0, h = 0, hx = 0, hy = 0;
	uint8_t *rgba = cursor_to_rgba(ci.hCursor, &w, &h, &hx, &hy);
	if (!rgba) return;
	c->last = ci.hCursor;
	uint64_t hs = fnv64(rgba, (size_t)w * h * 4, 1469598103934665603ULL);
	hs ^= ((uint64_t)(uint32_t)hx << 32) ^ ((uint64_t)(uint32_t)hy << 16) ^ ((uint64_t)w << 8) ^ (uint64_t)h;
	if (hs != c->last_hash) {
		c->last_hash = hs;
		AcquireSRWLockShared(&c->cb);
		if (!c->dead) wprOnCursor(c->handle, rgba, w, h, hx, hy);
		ReleaseSRWLockShared(&c->cb);
	}
	free(rgba);
}

static DWORD WINAPI cursor_thread(LPVOID p) {
	cursor_watch *c = p;
	do {
		cursor_tick(c);
	} while (WaitForSingleObject(c->stop, 33) == WAIT_TIMEOUT);
	return 0;
}

int64_t wpr_cursor_start(uintptr_t h) {
	wpr_ensure_init();
	cursor_watch *c = calloc(1, sizeof *c);
	if (!c) return 0;
	c->handle = h;
	InitializeSRWLock(&c->cb);
	c->stop = CreateEventW(NULL, TRUE, FALSE, NULL);
	c->thread = c->stop ? CreateThread(NULL, 0, cursor_thread, c, 0, NULL) : NULL;
	if (!c->thread) {
		if (c->stop) CloseHandle(c->stop);
		free(c);
		return 0;
	}
	int64_t id = reg_add(&g_cursor_reg, c);
	if (!id) {
		AcquireSRWLockExclusive(&c->cb);
		c->dead = 1;
		ReleaseSRWLockExclusive(&c->cb);
		SetEvent(c->stop);
		WaitForSingleObject(c->thread, INFINITE);
		CloseHandle(c->thread);
		CloseHandle(c->stop);
		free(c);
	}
	return id;
}

void wpr_cursor_stop(int64_t id) {
	cursor_watch *c = reg_take(&g_cursor_reg, id);
	if (!c) return;
	AcquireSRWLockExclusive(&c->cb);
	c->dead = 1;
	ReleaseSRWLockExclusive(&c->cb);
	SetEvent(c->stop);
	if (WaitForSingleObject(c->thread, 3000) != WAIT_OBJECT_0) return; // leak rather than free under a live thread
	CloseHandle(c->thread);
	CloseHandle(c->stop);
	free(c);
}

int wpr_cursor_pos(int32_t *x, int32_t *y, int32_t *visible) {
	wpr_ensure_init();
	CURSORINFO ci;
	ZeroMemory(&ci, sizeof ci);
	ci.cbSize = sizeof ci;
	if (GetCursorInfo(&ci)) {
		*x = ci.ptScreenPos.x;
		*y = ci.ptScreenPos.y;
		*visible = (ci.flags & CURSOR_SHOWING) ? 1 : 0;
		return 1;
	}
	POINT p;
	if (GetPhysicalCursorPos(&p)) {
		*x = p.x;
		*y = p.y;
		*visible = 1;
		return 1;
	}
	return 0;
}

// ---------------------------------------------------------------------------
// audio: WASAPI loopback of the default render device

typedef struct {
	IMMDeviceEnumerator *en;
	IMMDevice *dev;
	IAudioClient *ac;
	IAudioCaptureClient *cc;
	HANDLE evt;
	WCHAR *devid;
	int convert;  // 1 = device mix format, we convert; 0 = engine converts to 48k stereo f32
	int channels; // source format (convert mode)
	int rate;
	int bits;
	int is_float;
	int block;
} audio_sess;

typedef struct {
	uintptr_t handle;
	HANDLE thread, stop, ready;
	SRWLOCK cb;
	int dead;
	int init_ok;
	char err[256];
	float *tmp;   // converted source-rate stereo
	size_t tmpcap;
	float *out;   // 48 kHz stereo
	size_t outcap;
	double rs_t;  // resampler position
	float rs_prev[2];
	int rs_have;
} audio_cap;

static wpr_registry g_audio_reg = {SRWLOCK_INIT, {0}, {0}};

static void audio_close(audio_sess *s) {
	if (s->ac) IAudioClient_Stop(s->ac);
	if (s->cc) IAudioCaptureClient_Release(s->cc);
	if (s->ac) IAudioClient_Release(s->ac);
	if (s->dev) IMMDevice_Release(s->dev);
	if (s->en) IMMDeviceEnumerator_Release(s->en);
	if (s->evt) CloseHandle(s->evt);
	if (s->devid) CoTaskMemFree(s->devid);
	ZeroMemory(s, sizeof *s);
}

static HRESULT audio_try_init(audio_sess *s, const WAVEFORMATEX *fmt, DWORD flags) {
	if (s->ac) {
		IAudioClient_Release(s->ac);
		s->ac = NULL;
	}
	HRESULT hr = IMMDevice_Activate(s->dev, &IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&s->ac);
	if (FAILED(hr)) return hr;
	hr = IAudioClient_Initialize(s->ac, AUDCLNT_SHAREMODE_SHARED, flags, 200000 /* 20 ms */, 0, fmt, NULL);
	if (FAILED(hr)) {
		IAudioClient_Release(s->ac);
		s->ac = NULL;
	}
	return hr;
}

static HRESULT audio_open(audio_sess *s) {
	HRESULT hr = CoCreateInstance(&CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL, &IID_IMMDeviceEnumerator, (void **)&s->en);
	if (FAILED(hr)) return hr;
	hr = IMMDeviceEnumerator_GetDefaultAudioEndpoint(s->en, eRender, eConsole, &s->dev);
	if (FAILED(hr)) return hr;
	IMMDevice_GetId(s->dev, &s->devid);

	WAVEFORMATEXTENSIBLE want;
	ZeroMemory(&want, sizeof want);
	want.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
	want.Format.nChannels = 2;
	want.Format.nSamplesPerSec = 48000;
	want.Format.wBitsPerSample = 32;
	want.Format.nBlockAlign = 8;
	want.Format.nAvgBytesPerSec = 48000 * 8;
	want.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
	want.Samples.wValidBitsPerSample = 32;
	want.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
	want.SubFormat = WPR_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

	const DWORD base = AUDCLNT_STREAMFLAGS_LOOPBACK;
	const DWORD conv = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
	int use_event = 1;
	hr = audio_try_init(s, &want.Format, base | conv | AUDCLNT_STREAMFLAGS_EVENTCALLBACK);
	if (FAILED(hr)) {
		use_event = 0;
		hr = audio_try_init(s, &want.Format, base | conv);
	}
	if (FAILED(hr)) {
		// Engine conversion refused: take the mix format and convert ourselves.
		WAVEFORMATEX *mix = NULL;
		IAudioClient *probe = NULL;
		hr = IMMDevice_Activate(s->dev, &IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&probe);
		if (FAILED(hr)) return hr;
		hr = IAudioClient_GetMixFormat(probe, &mix);
		IAudioClient_Release(probe);
		if (FAILED(hr) || !mix) return FAILED(hr) ? hr : E_FAIL;
		s->convert = 1;
		s->channels = mix->nChannels;
		s->rate = (int)mix->nSamplesPerSec;
		s->bits = mix->wBitsPerSample;
		s->block = mix->nBlockAlign;
		s->is_float = mix->wFormatTag == WAVE_FORMAT_IEEE_FLOAT;
		if (mix->wFormatTag == WAVE_FORMAT_EXTENSIBLE && mix->cbSize >= 22) {
			const WAVEFORMATEXTENSIBLE *x = (const WAVEFORMATEXTENSIBLE *)mix;
			s->is_float = IsEqualGUID(&x->SubFormat, &WPR_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT);
			if (!s->is_float && !IsEqualGUID(&x->SubFormat, &WPR_KSDATAFORMAT_SUBTYPE_PCM)) {
				CoTaskMemFree(mix);
				return AUDCLNT_E_UNSUPPORTED_FORMAT;
			}
		}
		use_event = 1;
		hr = audio_try_init(s, mix, base | AUDCLNT_STREAMFLAGS_EVENTCALLBACK);
		if (FAILED(hr)) {
			use_event = 0;
			hr = audio_try_init(s, mix, base);
		}
		CoTaskMemFree(mix);
		if (FAILED(hr)) return hr;
	}
	if (use_event) {
		s->evt = CreateEventW(NULL, FALSE, FALSE, NULL);
		if (!s->evt || FAILED(IAudioClient_SetEventHandle(s->ac, s->evt))) {
			if (s->evt) CloseHandle(s->evt);
			s->evt = NULL;
		}
	}
	hr = IAudioClient_GetService(s->ac, &IID_IAudioCaptureClient, (void **)&s->cc);
	if (FAILED(hr)) return hr;
	hr = IAudioClient_Start(s->ac);
	WPR_DBG("audio: loopback started convert=%d rate=%d ch=%d event=%d hr=0x%08lx", s->convert, s->rate, s->channels, s->evt != NULL,
	        (unsigned long)hr);
	return hr;
}

static float *grow_f(float **p, size_t *cap, size_t n) {
	if (n > *cap) {
		float *np = realloc(*p, n * 2 * sizeof(float));
		if (!np) return NULL;
		*p = np;
		*cap = n * 2;
	}
	return *p;
}

static float sample_at(const audio_sess *s, const BYTE *frame, int ch) {
	const BYTE *p = frame + ch * (s->bits / 8);
	if (s->is_float) {
		if (s->bits == 32) {
			float f;
			memcpy(&f, p, 4);
			return f;
		}
		if (s->bits == 64) {
			double d;
			memcpy(&d, p, 8);
			return (float)d;
		}
		return 0;
	}
	switch (s->bits) {
	case 16: {
		int16_t v;
		memcpy(&v, p, 2);
		return v / 32768.0f;
	}
	case 24: {
		int32_t v = (int32_t)((uint32_t)p[0] << 8 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 24) >> 8;
		return v / 8388608.0f;
	}
	case 32: {
		int32_t v;
		memcpy(&v, p, 4);
		return v / 2147483648.0f;
	}
	default:
		return 0;
	}
}

static void audio_emit(audio_cap *a, float *pcm, int frames) {
	if (frames <= 0) return;
	AcquireSRWLockShared(&a->cb);
	if (!a->dead) wprOnAudio(a->handle, pcm, frames);
	ReleaseSRWLockShared(&a->cb);
}

static void audio_deliver(audio_cap *a, const audio_sess *s, const BYTE *data, UINT32 frames, int silent) {
	if (!frames) return;
	if (!s->convert) {
		if (silent || !data) {
			if (!grow_f(&a->out, &a->outcap, (size_t)frames * 2)) return;
			memset(a->out, 0, (size_t)frames * 2 * sizeof(float));
			audio_emit(a, a->out, (int)frames);
		} else {
			audio_emit(a, (float *)data, (int)frames);
		}
		return;
	}
	// 1. downmix to stereo float at the source rate
	if (!grow_f(&a->tmp, &a->tmpcap, (size_t)frames * 2)) return;
	float *t = a->tmp;
	for (UINT32 i = 0; i < frames; i++) {
		float l = 0, r = 0;
		if (!silent && data) {
			const BYTE *f = data + (size_t)i * s->block;
			if (s->channels <= 1) {
				l = r = sample_at(s, f, 0);
			} else {
				l = sample_at(s, f, 0);
				r = sample_at(s, f, 1);
				if (s->channels >= 3) { // FL FR FC LFE BL BR SL SR
					float c = sample_at(s, f, 2) * 0.7071f;
					l += c;
					r += c;
				}
				for (int ch = 4; ch < s->channels && ch < 8; ch++) {
					float v = sample_at(s, f, ch) * 0.5f;
					if (ch % 2 == 0) l += v;
					else r += v;
				}
				if (l > 1) l = 1;
				if (l < -1) l = -1;
				if (r > 1) r = 1;
				if (r < -1) r = -1;
			}
		}
		t[2 * i] = l;
		t[2 * i + 1] = r;
	}
	if (s->rate == 48000) {
		audio_emit(a, t, (int)frames);
		return;
	}
	// 2. linear resample to 48 kHz (stateful across packets)
	double step = (double)s->rate / 48000.0;
	size_t maxout = (size_t)((frames + 2) / step) + 4;
	if (!grow_f(&a->out, &a->outcap, maxout * 2)) return;
	if (!a->rs_have) {
		a->rs_prev[0] = t[0];
		a->rs_prev[1] = t[1];
		a->rs_have = 1;
		a->rs_t = 0;
	}
	size_t n = 0;
	double tt = a->rs_t;
	while (tt < (double)(frames - 1) && n < maxout) {
		int i = (int)floor(tt);
		double fr = tt - i;
		float l0 = i < 0 ? a->rs_prev[0] : t[2 * i], r0 = i < 0 ? a->rs_prev[1] : t[2 * i + 1];
		float l1 = t[2 * (i + 1)], r1 = t[2 * (i + 1) + 1];
		a->out[2 * n] = (float)(l0 + (l1 - l0) * fr);
		a->out[2 * n + 1] = (float)(r0 + (r1 - r0) * fr);
		n++;
		tt += step;
	}
	a->rs_t = tt - frames;
	a->rs_prev[0] = t[2 * (frames - 1)];
	a->rs_prev[1] = t[2 * (frames - 1) + 1];
	audio_emit(a, a->out, (int)n);
}

static int audio_default_changed(audio_sess *s) {
	IMMDevice *d = NULL;
	if (FAILED(IMMDeviceEnumerator_GetDefaultAudioEndpoint(s->en, eRender, eConsole, &d)) || !d) return 0;
	WCHAR *id = NULL;
	int changed = 0;
	if (SUCCEEDED(IMMDevice_GetId(d, &id)) && id && s->devid) changed = wcscmp(id, s->devid) != 0;
	if (id) CoTaskMemFree(id);
	IMMDevice_Release(d);
	return changed;
}

// Returns when stopped (1) or when the session must be re-created (0).
static int audio_run(audio_cap *a, audio_sess *s) {
	DWORD last_check = GetTickCount();
	for (;;) {
		DWORD w;
		if (s->evt) {
			HANDLE hs[2] = {a->stop, s->evt};
			w = WaitForMultipleObjects(2, hs, FALSE, 10);
		} else {
			w = WaitForSingleObject(a->stop, 5);
		}
		if (w == WAIT_OBJECT_0) return 1;
		for (;;) {
			UINT32 n = 0;
			HRESULT hr = IAudioCaptureClient_GetNextPacketSize(s->cc, &n);
			if (FAILED(hr)) return 0;
			if (n == 0) break;
			BYTE *data = NULL;
			UINT32 frames = 0;
			DWORD flags = 0;
			hr = IAudioCaptureClient_GetBuffer(s->cc, &data, &frames, &flags, NULL, NULL);
			if (FAILED(hr)) return 0;
			if (hr == AUDCLNT_S_BUFFER_EMPTY) break;
			audio_deliver(a, s, data, frames, (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0);
			IAudioCaptureClient_ReleaseBuffer(s->cc, frames);
		}
		DWORD now = GetTickCount();
		if (now - last_check > 1000) {
			last_check = now;
			if (audio_default_changed(s)) {
				WPR_DBG("audio: default render device changed");
				return 0;
			}
		}
	}
}

static DWORD WINAPI audio_thread(LPVOID p) {
	audio_cap *a = p;
	HRESULT co = CoInitializeEx(NULL, COINIT_MULTITHREADED);
	wpr_boost_thread(L"Pro Audio", THREAD_PRIORITY_TIME_CRITICAL);
	int first = 1;
	while (WaitForSingleObject(a->stop, 0) == WAIT_TIMEOUT) {
		audio_sess s;
		ZeroMemory(&s, sizeof s);
		HRESULT hr = audio_open(&s);
		if (first) {
			first = 0;
			a->init_ok = SUCCEEDED(hr);
			if (!a->init_ok) wpr_set_err(a->err, sizeof a->err, "WASAPI loopback init failed (0x%08lx)", (unsigned long)hr);
			SetEvent(a->ready);
			if (!a->init_ok) {
				audio_close(&s);
				break;
			}
		} else if (FAILED(hr)) {
			audio_close(&s);
			WaitForSingleObject(a->stop, 500);
			continue;
		}
		a->rs_have = 0;
		int stopped = audio_run(a, &s);
		audio_close(&s);
		if (stopped) break;
		WaitForSingleObject(a->stop, 100);
	}
	if (SUCCEEDED(co)) CoUninitialize();
	return 0;
}

static void audio_free(audio_cap *a) {
	if (a->thread) CloseHandle(a->thread);
	if (a->stop) CloseHandle(a->stop);
	if (a->ready) CloseHandle(a->ready);
	free(a->tmp);
	free(a->out);
	free(a);
}

int64_t wpr_audio_start(uintptr_t h, char *err, int errlen) {
	wpr_ensure_init();
	audio_cap *a = calloc(1, sizeof *a);
	if (!a) {
		wpr_set_err(err, errlen, "out of memory");
		return 0;
	}
	a->handle = h;
	InitializeSRWLock(&a->cb);
	a->stop = CreateEventW(NULL, TRUE, FALSE, NULL);
	a->ready = CreateEventW(NULL, TRUE, FALSE, NULL);
	a->thread = (a->stop && a->ready) ? CreateThread(NULL, 0, audio_thread, a, 0, NULL) : NULL;
	if (!a->thread) {
		wpr_set_err(err, errlen, "CreateThread failed");
		audio_free(a);
		return 0;
	}
	if (WaitForSingleObject(a->ready, 5000) != WAIT_OBJECT_0 || !a->init_ok) {
		wpr_set_err(err, errlen, "%s", a->err[0] ? a->err : "audio init timeout");
		AcquireSRWLockExclusive(&a->cb);
		a->dead = 1;
		ReleaseSRWLockExclusive(&a->cb);
		SetEvent(a->stop);
		if (WaitForSingleObject(a->thread, 3000) == WAIT_OBJECT_0) audio_free(a);
		return 0;
	}
	int64_t id = reg_add(&g_audio_reg, a);
	if (!id) {
		AcquireSRWLockExclusive(&a->cb);
		a->dead = 1;
		ReleaseSRWLockExclusive(&a->cb);
		SetEvent(a->stop);
		if (WaitForSingleObject(a->thread, 3000) == WAIT_OBJECT_0) audio_free(a);
		wpr_set_err(err, errlen, "too many audio captures");
	}
	return id;
}

void wpr_audio_stop(int64_t id) {
	audio_cap *a = reg_take(&g_audio_reg, id);
	if (!a) return;
	AcquireSRWLockExclusive(&a->cb);
	a->dead = 1;
	ReleaseSRWLockExclusive(&a->cb);
	SetEvent(a->stop);
	if (WaitForSingleObject(a->thread, 3000) == WAIT_OBJECT_0) audio_free(a);
}

// ---------------------------------------------------------------------------
// input injection: callers enqueue, one thread calls SendInput

enum { IN_ABS = 1, IN_REL, IN_BTN, IN_WHEEL, IN_KEY, IN_TEXT, IN_RELEASE_ALL };

typedef struct {
	int type;
	uint32_t u;
	int32_t a, b;
	double x, y;
	WCHAR *text;
} in_ev;

#define INQ 4096
static in_ev g_inq[INQ];
static int g_inq_head, g_inq_n;
static SRWLOCK g_inq_lock = SRWLOCK_INIT;
static HANDLE g_inq_evt;
static INIT_ONCE g_in_once = INIT_ONCE_STATIC_INIT;

// Owned by the input thread only.
static uint8_t g_keys[512]; // scancode | 0x100 for extended; 0x1FF = Pause (VK)
static uint8_t g_btns;      // bit per button 0..4
static double g_wacc_x, g_wacc_y;

// The input worker is shared by all controllers. Count failures without
// recording keys, pointer positions or the foreground window title.
static volatile LONG g_input_failures;
uint32_t wpr_input_failures(void) {
	return (uint32_t)InterlockedCompareExchange(&g_input_failures, 0, 0);
}

static void send_inputs(INPUT *in, UINT n) {
	if (!n) return;
	UINT r = SendInput(n, in, sizeof(INPUT));
	if (r < n && wpr_attach_input_desktop()) r += SendInput(n - r, in + r, sizeof(INPUT));
	// UIPI can reject SendInput without a useful GetLastError value.
	if (r < n) InterlockedIncrement(&g_input_failures);
}

static void key_input(INPUT *in, uint32_t code, int down) {
	ZeroMemory(in, sizeof *in);
	in->type = INPUT_KEYBOARD;
	in->ki.dwExtraInfo = WPR_EVENT_MAGIC;
	if (code == 0xE11D) { // Pause: E1 1D 45 cannot be expressed as a scancode event
		in->ki.wVk = VK_PAUSE;
		in->ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
		g_keys[0x1FF] = down ? 1 : 0;
		return;
	}
	if (code == 0xF1 || code == 0xF2) { // Hanja / Hangul have no make/break codes
		in->ki.wVk = code == 0xF1 ? VK_HANJA : VK_HANGUL;
		in->ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
		g_keys[code] = down ? 1 : 0;
		return;
	}
	int ext = (code & 0xFF00) == 0xE000;
	WORD scan = (WORD)(code & 0xFF);
	in->ki.wScan = scan;
	in->ki.dwFlags = KEYEVENTF_SCANCODE | (ext ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
	g_keys[scan | (ext ? 0x100 : 0)] = down ? 1 : 0;
}

static void mouse_button_input(INPUT *in, int b, int down) {
	ZeroMemory(in, sizeof *in);
	in->type = INPUT_MOUSE;
	in->mi.dwExtraInfo = WPR_EVENT_MAGIC;
	switch (b) {
	case 0: in->mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
	case 1: in->mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
	case 2: in->mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
	case 3:
	case 4:
		in->mi.dwFlags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP;
		in->mi.mouseData = b == 3 ? XBUTTON1 : XBUTTON2;
		break;
	default: return;
	}
	if (down) g_btns |= (uint8_t)(1u << b);
	else g_btns &= (uint8_t)~(1u << b);
}

static void do_text(const WCHAR *w) {
	INPUT buf[64];
	UINT n = 0;
	for (size_t i = 0; w[i]; i++) {
		WCHAR c = w[i];
		INPUT grp[4];
		UINT gn = 0;
		if (c == '\r' || c == '\n' || c == '\t') {
			if (c == '\r' && w[i + 1] == '\n') continue;
			uint32_t sc = c == '\t' ? 0x0F : 0x1C;
			key_input(&grp[gn++], sc, 1);
			key_input(&grp[gn++], sc, 0);
		} else {
			int pair = IS_HIGH_SURROGATE(c) && IS_LOW_SURROGATE(w[i + 1]);
			WCHAR units[2] = {c, pair ? w[i + 1] : 0};
			int nu = pair ? 2 : 1;
			for (int k = 0; k < nu; k++) {
				INPUT *d = &grp[gn++];
				ZeroMemory(d, sizeof *d);
				d->type = INPUT_KEYBOARD;
				d->ki.wScan = units[k];
				d->ki.dwFlags = KEYEVENTF_UNICODE;
				d->ki.dwExtraInfo = WPR_EVENT_MAGIC;
			}
			for (int k = 0; k < nu; k++) {
				INPUT *d = &grp[gn++];
				ZeroMemory(d, sizeof *d);
				d->type = INPUT_KEYBOARD;
				d->ki.wScan = units[k];
				d->ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
				d->ki.dwExtraInfo = WPR_EVENT_MAGIC;
			}
			if (pair) i++;
		}
		if (n + gn > 64) {
			send_inputs(buf, n);
			n = 0;
		}
		memcpy(buf + n, grp, gn * sizeof(INPUT));
		n += gn;
	}
	send_inputs(buf, n);
}

static void in_process(in_ev *e) {
	INPUT in;
	ZeroMemory(&in, sizeof in);
	switch (e->type) {
	case IN_ABS: {
		RECT rc;
		wpr_output_rect(e->u, &rc);
		double nx = e->x < 0 ? 0 : (e->x > 0.99999 ? 0.99999 : e->x);
		double ny = e->y < 0 ? 0 : (e->y > 0.99999 ? 0.99999 : e->y);
		int px = rc.left + (int)(nx * (rc.right - rc.left));
		int py = rc.top + (int)(ny * (rc.bottom - rc.top));
		int vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
		int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN), vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
		if (vw <= 0 || vh <= 0) return;
		// Aim at the pixel centre: Windows maps an absolute value a to pixel floor(a * vw / 65536).
		int64_t ax = ((int64_t)(px - vx) * 2 + 1) * 65536 / (2 * (int64_t)vw);
		int64_t ay = ((int64_t)(py - vy) * 2 + 1) * 65536 / (2 * (int64_t)vh);
		in.type = INPUT_MOUSE;
		in.mi.dx = (LONG)(ax < 0 ? 0 : (ax > 65535 ? 65535 : ax));
		in.mi.dy = (LONG)(ay < 0 ? 0 : (ay > 65535 ? 65535 : ay));
		in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
		in.mi.dwExtraInfo = WPR_EVENT_MAGIC;
		send_inputs(&in, 1);
		break;
	}
	case IN_REL:
		in.type = INPUT_MOUSE;
		in.mi.dx = e->a;
		in.mi.dy = e->b;
		in.mi.dwFlags = MOUSEEVENTF_MOVE;
		in.mi.dwExtraInfo = WPR_EVENT_MAGIC;
		send_inputs(&in, 1);
		break;
	case IN_BTN:
		if (e->a < 0 || e->a > 4) return;
		mouse_button_input(&in, e->a, e->b);
		send_inputs(&in, 1);
		break;
	case IN_WHEEL: {
		// ~100 px of DOM delta per 120-unit notch; DOM dy > 0 scrolls down = negative wheel data.
		INPUT w[2];
		UINT n = 0;
		g_wacc_y += -(double)e->b * 1.2;
		g_wacc_x += (double)e->a * 1.2;
		int uy = (int)g_wacc_y, ux = (int)g_wacc_x;
		g_wacc_y -= uy;
		g_wacc_x -= ux;
		if (uy) {
			ZeroMemory(&w[n], sizeof w[n]);
			w[n].type = INPUT_MOUSE;
			w[n].mi.dwFlags = MOUSEEVENTF_WHEEL;
			w[n].mi.mouseData = (DWORD)uy;
			w[n].mi.dwExtraInfo = WPR_EVENT_MAGIC;
			n++;
		}
		if (ux) {
			ZeroMemory(&w[n], sizeof w[n]);
			w[n].type = INPUT_MOUSE;
			w[n].mi.dwFlags = MOUSEEVENTF_HWHEEL;
			w[n].mi.mouseData = (DWORD)ux;
			w[n].mi.dwExtraInfo = WPR_EVENT_MAGIC;
			n++;
		}
		send_inputs(w, n);
		break;
	}
	case IN_KEY:
		key_input(&in, e->u, e->a);
		send_inputs(&in, 1);
		break;
	case IN_TEXT:
		if (e->text) do_text(e->text);
		break;
	case IN_RELEASE_ALL: {
		INPUT ups[16];
		UINT n = 0;
		for (int k = 0; k < 512; k++) {
			if (!g_keys[k]) continue;
			uint32_t code = k == 0x1FF ? 0xE11D : (k & 0x100) ? (0xE000u | (uint32_t)(k & 0xFF)) : (uint32_t)k;
			key_input(&ups[n++], code, 0);
			if (n == 16) {
				send_inputs(ups, n);
				n = 0;
			}
		}
		for (int b = 0; b < 5; b++) {
			if (!(g_btns & (1u << b))) continue;
			mouse_button_input(&ups[n++], b, 0);
			if (n == 16) {
				send_inputs(ups, n);
				n = 0;
			}
		}
		send_inputs(ups, n);
		g_wacc_x = g_wacc_y = 0;
		break;
	}
	default:
		break;
	}
}

static DWORD WINAPI input_thread(LPVOID p) {
	(void)p;
	SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
	for (;;) {
		WaitForSingleObject(g_inq_evt, INFINITE);
		for (;;) {
			in_ev e;
			AcquireSRWLockExclusive(&g_inq_lock);
			if (!g_inq_n) {
				ReleaseSRWLockExclusive(&g_inq_lock);
				break;
			}
			e = g_inq[g_inq_head];
			g_inq_head = (g_inq_head + 1) % INQ;
			g_inq_n--;
			// Coalesce a backlog of moves (only happens if SendInput fell behind).
			while (g_inq_n && (e.type == IN_ABS || e.type == IN_REL) && g_inq[g_inq_head].type == e.type) {
				in_ev nx = g_inq[g_inq_head];
				if (e.type == IN_ABS && nx.u != e.u) break;
				if (e.type == IN_ABS) {
					e = nx;
				} else {
					e.a += nx.a;
					e.b += nx.b;
				}
				g_inq_head = (g_inq_head + 1) % INQ;
				g_inq_n--;
			}
			ReleaseSRWLockExclusive(&g_inq_lock);
			in_process(&e);
			free(e.text);
		}
	}
	return 0;
}

static BOOL CALLBACK in_once_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
	(void)once;
	(void)param;
	(void)ctx;
	g_inq_evt = CreateEventW(NULL, FALSE, FALSE, NULL);
	if (!g_inq_evt) return FALSE;
	HANDLE t = CreateThread(NULL, 0, input_thread, NULL, 0, NULL);
	if (!t) {
		CloseHandle(g_inq_evt);
		g_inq_evt = NULL;
		return FALSE; // Let the next input retry initialization.
	}
	CloseHandle(t);
	return TRUE;
}

static void in_push(in_ev *e) {
	wpr_ensure_init();
	if (!InitOnceExecuteOnce(&g_in_once, in_once_cb, NULL, NULL)) {
		InterlockedIncrement(&g_input_failures);
		free(e->text);
		return;
	}
	int ok = 0;
	AcquireSRWLockExclusive(&g_inq_lock);
	if (g_inq_n < INQ) {
		g_inq[(g_inq_head + g_inq_n) % INQ] = *e;
		g_inq_n++;
		ok = 1;
	}
	ReleaseSRWLockExclusive(&g_inq_lock);
	if (!ok) {
		InterlockedIncrement(&g_input_failures);
		free(e->text);
		return;
	}
	SetEvent(g_inq_evt);
}

void wpr_mouse_abs(uint32_t display_id, double nx, double ny) {
	in_ev e = {IN_ABS, display_id, 0, 0, nx, ny, NULL};
	in_push(&e);
}

void wpr_mouse_rel(int32_t dx, int32_t dy) {
	in_ev e = {IN_REL, 0, dx, dy, 0, 0, NULL};
	in_push(&e);
}

void wpr_mouse_button(int button, int down) {
	in_ev e = {IN_BTN, 0, button, down ? 1 : 0, 0, 0, NULL};
	in_push(&e);
}

void wpr_mouse_wheel(int32_t dx, int32_t dy) {
	in_ev e = {IN_WHEEL, 0, dx, dy, 0, 0, NULL};
	in_push(&e);
}

void wpr_key(uint32_t code, int down) {
	in_ev e = {IN_KEY, code, down ? 1 : 0, 0, 0, 0, NULL};
	in_push(&e);
}

void wpr_text(const char *utf8) {
	if (!utf8 || !*utf8) return;
	int n = 0;
	WCHAR *w = utf8_to_utf16_alloc(utf8, &n);
	if (!w || !n) {
		free(w);
		return;
	}
	in_ev e = {IN_TEXT, 0, 0, 0, 0, 0, w};
	in_push(&e);
}

void wpr_release_all(void) {
	in_ev e = {IN_RELEASE_ALL, 0, 0, 0, 0, 0, NULL};
	in_push(&e);
}

// ---------------------------------------------------------------------------
// UI thread: privacy shields + clipboard owner window

#define WM_WPR_PRIVACY (WM_APP + 1)
#define WM_WPR_REBUILD (WM_APP + 2)

static INIT_ONCE g_ui_once = INIT_ONCE_STATIC_INIT;
static HWND g_ctl;
static HANDLE g_ui_ready;
static HWND g_shields[16];
static int g_nshields;
static int g_priv_on;
static int g_rebuild_pending;

static const WCHAR k_shield_label[] = L"Warmpixel Remote · 隐私屏已开启";

typedef UINT(WINAPI *pfn_GetDpiForWindow)(HWND);

static void shield_paint(HWND h) {
	PAINTSTRUCT ps;
	HDC dc = BeginPaint(h, &ps);
	RECT rc;
	GetClientRect(h, &rc);
	FillRect(dc, &rc, (HBRUSH)GetStockObject(BLACK_BRUSH));
	pfn_GetDpiForWindow gdfw = (pfn_GetDpiForWindow)(void *)GetProcAddress(GetModuleHandleW(L"user32.dll"), "GetDpiForWindow");
	UINT dpi = gdfw ? gdfw(h) : 96;
	if (!dpi) dpi = 96;
	HFONT f = CreateFontW(-MulDiv(14, (int)dpi, 96), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS,
	                      CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI");
	HGDIOBJ old = f ? SelectObject(dc, f) : NULL;
	SetBkMode(dc, TRANSPARENT);
	SetTextColor(dc, RGB(89, 89, 89));
	RECT tr = rc;
	tr.bottom -= MulDiv(40, (int)dpi, 96);
	DrawTextW(dc, k_shield_label, -1, &tr, DT_CENTER | DT_BOTTOM | DT_SINGLELINE | DT_NOPREFIX);
	if (old) SelectObject(dc, old);
	if (f) DeleteObject(f);
	EndPaint(h, &ps);
}

static LRESULT CALLBACK shield_proc(HWND h, UINT m, WPARAM w, LPARAM l) {
	switch (m) {
	case WM_PAINT: shield_paint(h); return 0;
	case WM_ERASEBKGND: return 1;
	case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
	case WM_NCHITTEST: return HTTRANSPARENT;
	case WM_CLOSE: return 0;
	case WM_DISPLAYCHANGE:
		if (!g_rebuild_pending) {
			g_rebuild_pending = 1;
			PostMessageW(g_ctl, WM_WPR_REBUILD, 0, 0);
		}
		return 0;
	default: return DefWindowProcW(h, m, w, l);
	}
}

typedef struct {
	RECT r[16];
	int n;
} mon_list;

static BOOL CALLBACK mon_cb(HMONITOR m, HDC dc, LPRECT rc, LPARAM lp) {
	(void)m;
	(void)dc;
	mon_list *ml = (mon_list *)lp;
	if (ml->n < 16) ml->r[ml->n++] = *rc;
	return TRUE;
}

static void shields_destroy(void) {
	for (int i = 0; i < g_nshields; i++) DestroyWindow(g_shields[i]);
	g_nshields = 0;
}

static int shields_create(void) {
	mon_list ml;
	ZeroMemory(&ml, sizeof ml);
	EnumDisplayMonitors(NULL, NULL, mon_cb, (LPARAM)&ml);
	for (int i = 0; i < ml.n; i++) {
		RECT r = ml.r[i];
		HWND h = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT, L"WPRShield", L"",
		                         WS_POPUP, r.left, r.top, r.right - r.left, r.bottom - r.top, NULL, NULL, GetModuleHandleW(NULL), NULL);
		if (!h) {
			shields_destroy();
			return 0;
		}
		g_shields[g_nshields++] = h;
		SetLayeredWindowAttributes(h, 0, 255, LWA_ALPHA);
		DWORD aff = 0;
		if (!SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE) || !GetWindowDisplayAffinity(h, &aff) || aff != WDA_EXCLUDEFROMCAPTURE) {
			WPR_DBG("privacy: SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) failed (%lu)", GetLastError());
			shields_destroy();
			return 0;
		}
	}
	for (int i = 0; i < g_nshields; i++) {
		ShowWindow(g_shields[i], SW_SHOWNOACTIVATE);
		SetWindowPos(g_shields[i], HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
	}
	return g_nshields > 0;
}

static LRESULT privacy_apply(int on) {
	if (on) {
		if (wpr_os_build() < 19041) return 0; // WDA_EXCLUDEFROMCAPTURE needs Windows 10 2004+
		if (!g_nshields && !shields_create()) return 0;
		g_priv_on = 1;
		SetTimer(g_ctl, 1, 500, NULL);
		return 1;
	}
	g_priv_on = 0;
	KillTimer(g_ctl, 1);
	shields_destroy();
	return 1;
}

static LRESULT CALLBACK ctl_proc(HWND h, UINT m, WPARAM w, LPARAM l) {
	switch (m) {
	case WM_WPR_PRIVACY: return privacy_apply((int)w);
	case WM_WPR_REBUILD:
		g_rebuild_pending = 0;
		if (g_priv_on) {
			shields_destroy();
			if (!shields_create()) WPR_DBG("privacy: rebuild after display change failed");
		}
		return 0;
	case WM_TIMER:
		if (g_priv_on) { // stay above other topmost windows (taskbar, popups)
			for (int i = 0; i < g_nshields; i++)
				SetWindowPos(g_shields[i], HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
		}
		return 0;
	default: return DefWindowProcW(h, m, w, l);
	}
}

static DWORD WINAPI ui_thread(LPVOID p) {
	(void)p;
	HRESULT co = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
	HINSTANCE hi = GetModuleHandleW(NULL);
	WNDCLASSEXW wc;
	ZeroMemory(&wc, sizeof wc);
	wc.cbSize = sizeof wc;
	wc.lpfnWndProc = ctl_proc;
	wc.hInstance = hi;
	wc.lpszClassName = L"WPRControl";
	RegisterClassExW(&wc);
	wc.lpfnWndProc = shield_proc;
	wc.lpszClassName = L"WPRShield";
	wc.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
	wc.hCursor = NULL;
	RegisterClassExW(&wc);
	g_ctl = CreateWindowExW(0, L"WPRControl", L"WPR", 0, 0, 0, 0, 0, HWND_MESSAGE, NULL, hi, NULL);
	SetEvent(g_ui_ready);
	MSG msg;
	while (GetMessageW(&msg, NULL, 0, 0) > 0) {
		TranslateMessage(&msg);
		DispatchMessageW(&msg);
	}
	if (SUCCEEDED(co)) CoUninitialize();
	return 0;
}

static BOOL CALLBACK ui_once_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
	(void)once;
	(void)param;
	(void)ctx;
	g_ui_ready = CreateEventW(NULL, TRUE, FALSE, NULL);
	HANDLE t = CreateThread(NULL, 0, ui_thread, NULL, 0, NULL);
	if (t) {
		WaitForSingleObject(g_ui_ready, 5000);
		CloseHandle(t);
	}
	return TRUE;
}

static HWND ui_hwnd(void) {
	wpr_ensure_init();
	InitOnceExecuteOnce(&g_ui_once, ui_once_cb, NULL, NULL);
	return g_ctl;
}

int wpr_privacy(int on) {
	HWND h = ui_hwnd();
	if (!h) return 0;
	DWORD_PTR res = 0;
	if (!SendMessageTimeoutW(h, WM_WPR_PRIVACY, (WPARAM)(on ? 1 : 0), 0, SMTO_NORMAL, 5000, &res)) return 0;
	return res ? 1 : 0;
}

// ---------------------------------------------------------------------------
// block local input: low-level hooks drop events that were not injected by us

#define WM_WPR_HOOK (WM_APP + 10)

static INIT_ONCE g_hook_once = INIT_ONCE_STATIC_INIT;
static DWORD g_hook_tid;
static HANDLE g_hook_ready, g_hook_done;
static volatile LONG g_block_on;
static HHOOK g_kbd_hook, g_mouse_hook;
static int g_hook_ok;

static LRESULT CALLBACK ll_kbd(int code, WPARAM w, LPARAM l) {
	if (code == HC_ACTION && g_block_on) {
		const KBDLLHOOKSTRUCT *k = (const KBDLLHOOKSTRUCT *)l;
		if (k->dwExtraInfo != WPR_EVENT_MAGIC && !(k->flags & LLKHF_INJECTED)) return 1;
	}
	return CallNextHookEx(NULL, code, w, l);
}

static LRESULT CALLBACK ll_mouse(int code, WPARAM w, LPARAM l) {
	if (code == HC_ACTION && g_block_on) {
		const MSLLHOOKSTRUCT *m = (const MSLLHOOKSTRUCT *)l;
		if (m->dwExtraInfo != WPR_EVENT_MAGIC && !(m->flags & LLMHF_INJECTED)) return 1;
	}
	return CallNextHookEx(NULL, code, w, l);
}

static DWORD WINAPI hook_thread(LPVOID p) {
	(void)p;
	SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
	MSG msg;
	PeekMessageW(&msg, NULL, WM_USER, WM_USER, PM_NOREMOVE); // create the queue
	SetEvent(g_hook_ready);
	while (GetMessageW(&msg, NULL, 0, 0) > 0) {
		if (msg.hwnd == NULL && msg.message == WM_WPR_HOOK) {
			if (msg.wParam) {
				HINSTANCE hi = GetModuleHandleW(NULL);
				if (!g_kbd_hook) g_kbd_hook = SetWindowsHookExW(WH_KEYBOARD_LL, ll_kbd, hi, 0);
				if (!g_mouse_hook) g_mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, ll_mouse, hi, 0);
				g_hook_ok = g_kbd_hook && g_mouse_hook;
			} else {
				if (g_kbd_hook) UnhookWindowsHookEx(g_kbd_hook);
				if (g_mouse_hook) UnhookWindowsHookEx(g_mouse_hook);
				g_kbd_hook = g_mouse_hook = NULL;
				g_hook_ok = 1;
			}
			SetEvent(g_hook_done);
			continue;
		}
		TranslateMessage(&msg);
		DispatchMessageW(&msg);
	}
	return 0;
}

static BOOL CALLBACK hook_once_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
	(void)once;
	(void)param;
	(void)ctx;
	g_hook_ready = CreateEventW(NULL, TRUE, FALSE, NULL);
	g_hook_done = CreateEventW(NULL, FALSE, FALSE, NULL);
	HANDLE t = CreateThread(NULL, 0, hook_thread, NULL, 0, &g_hook_tid);
	if (t) {
		WaitForSingleObject(g_hook_ready, 5000);
		CloseHandle(t);
	} else {
		g_hook_tid = 0;
	}
	return TRUE;
}

static SRWLOCK g_block_lock = SRWLOCK_INIT;

int wpr_block_input(int on) {
	wpr_ensure_init();
	InitOnceExecuteOnce(&g_hook_once, hook_once_cb, NULL, NULL);
	if (!g_hook_tid) return 0;
	AcquireSRWLockExclusive(&g_block_lock);
	if (!on) InterlockedExchange(&g_block_on, 0);
	ResetEvent(g_hook_done);
	int ok = 0;
	if (PostThreadMessageW(g_hook_tid, WM_WPR_HOOK, (WPARAM)(on ? 1 : 0), 0) && WaitForSingleObject(g_hook_done, 3000) == WAIT_OBJECT_0)
		ok = g_hook_ok;
	if (on && ok) InterlockedExchange(&g_block_on, 1);
	ReleaseSRWLockExclusive(&g_block_lock);
	return on ? ok : 1;
}

// ---------------------------------------------------------------------------
// power / session

static void enable_privilege(const wchar_t *name) {
	HANDLE tok = NULL;
	if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &tok)) return;
	TOKEN_PRIVILEGES tp;
	ZeroMemory(&tp, sizeof tp);
	tp.PrivilegeCount = 1;
	if (LookupPrivilegeValueW(NULL, name, &tp.Privileges[0].Luid)) {
		tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
		AdjustTokenPrivileges(tok, FALSE, &tp, 0, NULL, NULL);
	}
	CloseHandle(tok);
}

static int running_as_system(void) {
	BYTE sid[SECURITY_MAX_SID_SIZE];
	DWORD n = sizeof sid;
	BOOL member = FALSE;
	if (!CreateWellKnownSid(WinLocalSystemSid, NULL, sid, &n)) return 0;
	if (!CheckTokenMembership(NULL, sid, &member)) return 0;
	return member ? 1 : 0;
}

typedef BOOLEAN(WINAPI *pfn_SetSuspendState)(BOOLEAN, BOOLEAN, BOOLEAN);
typedef VOID(WINAPI *pfn_SendSAS)(BOOL);

static DWORD WINAPI suspend_thread(LPVOID p) {
	pfn_SetSuspendState f = (pfn_SetSuspendState)p;
	f(FALSE, FALSE, FALSE); // returns after resume
	return 0;
}

int wpr_power(int action) {
	wpr_ensure_init();
	const DWORD reason = SHTDN_REASON_MAJOR_OTHER | SHTDN_REASON_MINOR_OTHER | SHTDN_REASON_FLAG_PLANNED;
	switch (action) {
	case 0: return LockWorkStation() ? 1 : 0;
	case 1: return ExitWindowsEx(EWX_LOGOFF, reason) ? 1 : 0;
	case 2:
	case 3: {
		enable_privilege(SE_SHUTDOWN_NAME);
		UINT flags = (action == 2 ? EWX_REBOOT : (EWX_SHUTDOWN | EWX_POWEROFF)) | EWX_FORCEIFHUNG;
		if (ExitWindowsEx(flags, reason)) return 1;
		return InitiateSystemShutdownExW(NULL, NULL, 0, TRUE, action == 2, reason) ? 1 : 0;
	}
	case 4: {
		enable_privilege(SE_SHUTDOWN_NAME);
		pfn_SetSuspendState f = (pfn_SetSuspendState)(void *)wpr_sys_proc(L"powrprof.dll", "SetSuspendState");
		if (!f) return 0;
		HANDLE t = CreateThread(NULL, 0, suspend_thread, (LPVOID)(void *)f, 0, NULL);
		if (!t) return 0;
		CloseHandle(t);
		return 1;
	}
	case 5: {
		// Needs SYSTEM, or the "SoftwareSASGeneration" policy for user-mode callers.
		pfn_SendSAS f = (pfn_SendSAS)(void *)wpr_sys_proc(L"sas.dll", "SendSAS");
		if (!f) return 0;
		f(running_as_system() ? FALSE : TRUE);
		return 1;
	}
	default: return 0;
	}
}

// ---------------------------------------------------------------------------
// clipboard

static int clip_open(void) {
	HWND h = ui_hwnd();
	for (int i = 0; i < 25; i++) {
		if (OpenClipboard(h)) return 1;
		Sleep(4);
	}
	return 0;
}

int64_t wpr_clip_seq(void) { return (int64_t)GetClipboardSequenceNumber(); }

char *wpr_clip_get_text(void) {
	if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return NULL;
	if (!clip_open()) return NULL;
	char *res = NULL;
	HANDLE h = GetClipboardData(CF_UNICODETEXT);
	if (h) {
		const WCHAR *w = GlobalLock(h);
		if (w) {
			size_t max = GlobalSize(h) / sizeof(WCHAR);
			size_t n = 0;
			while (n < max && w[n]) n++;
			WCHAR *t = malloc((n + 1) * sizeof(WCHAR));
			if (t) {
				size_t m = 0;
				for (size_t i = 0; i < n; i++) {
					if (w[i] == '\r' && i + 1 < n && w[i + 1] == '\n') continue; // CRLF -> LF
					t[m++] = w[i];
				}
				res = utf16n_to_utf8_alloc(t, (int)m);
				free(t);
			}
			GlobalUnlock(h);
		}
	}
	CloseClipboard();
	return res;
}

int wpr_clip_set_text(const char *utf8) {
	int n = 0;
	WCHAR *w = utf8_to_utf16_alloc(utf8 ? utf8 : "", &n);
	if (!w) return 0;
	size_t extra = 0;
	for (int i = 0; i < n; i++)
		if (w[i] == '\n' && (i == 0 || w[i - 1] != '\r')) extra++;
	HGLOBAL g = GlobalAlloc(GMEM_MOVEABLE, ((size_t)n + extra + 1) * sizeof(WCHAR));
	if (!g) {
		free(w);
		return 0;
	}
	WCHAR *d = GlobalLock(g);
	if (!d) {
		GlobalFree(g);
		free(w);
		return 0;
	}
	size_t m = 0;
	for (int i = 0; i < n; i++) {
		if (w[i] == '\n' && (i == 0 || w[i - 1] != '\r')) d[m++] = '\r'; // LF -> CRLF
		d[m++] = w[i];
	}
	d[m] = 0;
	GlobalUnlock(g);
	free(w);
	if (!clip_open()) {
		GlobalFree(g);
		return 0;
	}
	EmptyClipboard();
	int ok = SetClipboardData(CF_UNICODETEXT, g) != NULL;
	if (!ok) GlobalFree(g);
	CloseClipboard();
	return ok;
}

static IWICImagingFactory *wic_factory(void) {
	IWICImagingFactory *f = NULL;
	if (FAILED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, &IID_IWICImagingFactory, (void **)&f))) return NULL;
	return f;
}

// Decode any WIC-supported image (PNG, BMP...) to straight 32bpp BGRA.
static uint8_t *wic_decode_bgra(IWICImagingFactory *f, const uint8_t *buf, size_t n, UINT *ow, UINT *oh) {
	uint8_t *px = NULL;
	IWICStream *st = NULL;
	IWICBitmapDecoder *dec = NULL;
	IWICBitmapFrameDecode *fr = NULL;
	IWICFormatConverter *cv = NULL;
	if (n > 0x7fffffff) return NULL;
	if (FAILED(IWICImagingFactory_CreateStream(f, &st))) goto done;
	if (FAILED(IWICStream_InitializeFromMemory(st, (BYTE *)buf, (DWORD)n))) goto done;
	if (FAILED(IWICImagingFactory_CreateDecoderFromStream(f, (IStream *)st, NULL, WICDecodeMetadataCacheOnDemand, &dec))) goto done;
	if (FAILED(IWICBitmapDecoder_GetFrame(dec, 0, &fr))) goto done;
	if (FAILED(IWICImagingFactory_CreateFormatConverter(f, &cv))) goto done;
	if (FAILED(IWICFormatConverter_Initialize(cv, (IWICBitmapSource *)fr, &GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, NULL, 0.0,
	                                          WICBitmapPaletteTypeCustom)))
		goto done;
	UINT w = 0, h = 0;
	if (FAILED(IWICFormatConverter_GetSize(cv, &w, &h)) || !w || !h || (uint64_t)w * h > 64ull * 1024 * 1024) goto done;
	px = malloc((size_t)w * h * 4);
	if (!px) goto done;
	if (FAILED(IWICFormatConverter_CopyPixels(cv, NULL, w * 4, w * h * 4, px))) {
		free(px);
		px = NULL;
		goto done;
	}
	*ow = w;
	*oh = h;
done:
	if (cv) IWICFormatConverter_Release(cv);
	if (fr) IWICBitmapFrameDecode_Release(fr);
	if (dec) IWICBitmapDecoder_Release(dec);
	if (st) IWICStream_Release(st);
	return px;
}

static uint8_t *wic_encode_png(IWICImagingFactory *f, const uint8_t *px, UINT w, UINT h, int *outlen) {
	uint8_t *out = NULL;
	IStream *st = NULL;
	IWICBitmapEncoder *enc = NULL;
	IWICBitmapFrameEncode *fr = NULL;
	IPropertyBag2 *props = NULL;
	if (FAILED(CreateStreamOnHGlobal(NULL, TRUE, &st))) goto done;
	if (FAILED(IWICImagingFactory_CreateEncoder(f, &GUID_ContainerFormatPng, NULL, &enc))) goto done;
	if (FAILED(IWICBitmapEncoder_Initialize(enc, st, WICBitmapEncoderNoCache))) goto done;
	if (FAILED(IWICBitmapEncoder_CreateNewFrame(enc, &fr, &props))) goto done;
	if (FAILED(IWICBitmapFrameEncode_Initialize(fr, props))) goto done;
	if (FAILED(IWICBitmapFrameEncode_SetSize(fr, w, h))) goto done;
	WICPixelFormatGUID pf = GUID_WICPixelFormat32bppBGRA;
	if (FAILED(IWICBitmapFrameEncode_SetPixelFormat(fr, &pf)) || !IsEqualGUID(&pf, &GUID_WICPixelFormat32bppBGRA)) goto done;
	if (FAILED(IWICBitmapFrameEncode_WritePixels(fr, h, w * 4, w * h * 4, (BYTE *)px))) goto done;
	if (FAILED(IWICBitmapFrameEncode_Commit(fr))) goto done;
	if (FAILED(IWICBitmapEncoder_Commit(enc))) goto done;
	STATSTG ss;
	ZeroMemory(&ss, sizeof ss);
	if (FAILED(IStream_Stat(st, &ss, STATFLAG_NONAME)) || ss.cbSize.QuadPart == 0 || ss.cbSize.QuadPart > 0x7fffffff) goto done;
	HGLOBAL hg = NULL;
	if (FAILED(GetHGlobalFromStream(st, &hg))) goto done;
	const void *p = GlobalLock(hg);
	if (p) {
		out = malloc((size_t)ss.cbSize.QuadPart);
		if (out) {
			memcpy(out, p, (size_t)ss.cbSize.QuadPart);
			*outlen = (int)ss.cbSize.QuadPart;
		}
		GlobalUnlock(hg);
	}
done:
	if (props) IPropertyBag2_Release(props);
	if (fr) IWICBitmapFrameEncode_Release(fr);
	if (enc) IWICBitmapEncoder_Release(enc);
	if (st) IStream_Release(st);
	return out;
}

static void put_le16(uint8_t *p, uint16_t v) {
	p[0] = (uint8_t)v;
	p[1] = (uint8_t)(v >> 8);
}

static void put_le32(uint8_t *p, uint32_t v) {
	p[0] = (uint8_t)v;
	p[1] = (uint8_t)(v >> 8);
	p[2] = (uint8_t)(v >> 16);
	p[3] = (uint8_t)(v >> 24);
}

// CF_DIB / CF_DIBV5 -> PNG (wraps the DIB in a BMP file header and lets WIC decode it).
static uint8_t *dib_to_png(const uint8_t *dib, size_t n, int *outlen) {
	if (n < sizeof(BITMAPINFOHEADER) || n > 0x7fff0000) return NULL;
	BITMAPINFOHEADER bh;
	memcpy(&bh, dib, sizeof bh);
	if (bh.biSize < 40 || bh.biSize > n) return NULL;
	size_t extra = 0;
	if (bh.biSize == 40 && bh.biCompression == BI_BITFIELDS) extra = 12;
	if (bh.biSize == 40 && bh.biCompression == 6 /* BI_ALPHABITFIELDS */) extra = 16;
	size_t colors = bh.biClrUsed;
	if (!colors && bh.biBitCount <= 8) colors = (size_t)1 << bh.biBitCount;
	size_t off = 14 + bh.biSize + extra + colors * 4;
	size_t total = 14 + n;
	uint8_t *bmp = malloc(total);
	if (!bmp) return NULL;
	put_le16(bmp, 0x4D42);
	put_le32(bmp + 2, (uint32_t)total);
	put_le32(bmp + 6, 0);
	put_le32(bmp + 10, (uint32_t)off);
	memcpy(bmp + 14, dib, n);
	uint8_t *png = NULL;
	int com = wpr_com_enter();
	IWICImagingFactory *f = wic_factory();
	if (f) {
		UINT w = 0, h = 0;
		uint8_t *px = wic_decode_bgra(f, bmp, total, &w, &h);
		if (px) {
			int anyalpha = 0;
			for (size_t i = 0; i < (size_t)w * h; i++) {
				if (px[i * 4 + 3]) {
					anyalpha = 1;
					break;
				}
			}
			if (!anyalpha) // 32 bpp DIBs often carry an all-zero alpha byte
				for (size_t i = 0; i < (size_t)w * h; i++) px[i * 4 + 3] = 255;
			png = wic_encode_png(f, px, w, h, outlen);
			free(px);
		}
		IWICImagingFactory_Release(f);
	}
	wpr_com_leave(com);
	free(bmp);
	return png;
}

static size_t png_trim(const uint8_t *p, size_t n) {
	if (n < 8 || memcmp(p, "\x89PNG\r\n\x1a\n", 8) != 0) return 0;
	for (size_t i = n >= 12 ? n - 12 : 0; i >= 8; i--) { // last IEND chunk (GlobalSize may round up)
		if (memcmp(p + i + 4, "IEND", 4) == 0) return i + 12;
		if (i == 8) break;
	}
	return n;
}

uint8_t *wpr_clip_get_png(int *len) {
	if (len) *len = 0;
	UINT cf_png = RegisterClipboardFormatW(L"PNG");
	UINT cf_png2 = RegisterClipboardFormatW(L"image/png");
	UINT cf = 0;
	if (cf_png && IsClipboardFormatAvailable(cf_png)) cf = cf_png;
	else if (cf_png2 && IsClipboardFormatAvailable(cf_png2)) cf = cf_png2;
	UINT cfd = IsClipboardFormatAvailable(CF_DIBV5) ? CF_DIBV5 : (IsClipboardFormatAvailable(CF_DIB) ? CF_DIB : 0);
	if (!cf && !cfd) return NULL;
	if (!clip_open()) return NULL;
	uint8_t *out = NULL, *dib = NULL;
	size_t outn = 0, dibn = 0;
	if (cf) {
		HANDLE h = GetClipboardData(cf);
		const uint8_t *p = h ? GlobalLock(h) : NULL;
		if (p) {
			size_t n = png_trim(p, GlobalSize(h));
			if (n && (out = malloc(n))) {
				memcpy(out, p, n);
				outn = n;
			}
			GlobalUnlock(h);
		}
	}
	if (!out && cfd) {
		HANDLE h = GetClipboardData(cfd);
		const uint8_t *p = h ? GlobalLock(h) : NULL;
		if (p) {
			size_t n = GlobalSize(h);
			if (n && (dib = malloc(n))) {
				memcpy(dib, p, n);
				dibn = n;
			}
			GlobalUnlock(h);
		}
	}
	CloseClipboard();
	if (!out && dib) { // encode outside the clipboard lock
		int pn = 0;
		out = dib_to_png(dib, dibn, &pn);
		outn = (size_t)pn;
	}
	free(dib);
	if (out && len) *len = (int)outn;
	return out;
}

int wpr_clip_set_png(const uint8_t *png, int len) {
	if (!png || len <= 0) return 0;
	UINT cf_png = RegisterClipboardFormatW(L"PNG");
	HGLOBAL gp = GlobalAlloc(GMEM_MOVEABLE, (SIZE_T)len);
	void *gpp = gp ? GlobalLock(gp) : NULL;
	if (!gpp) {
		if (gp) GlobalFree(gp);
		return 0;
	}
	memcpy(gpp, png, (size_t)len);
	GlobalUnlock(gp);

	// CF_DIB for apps that do not read "PNG": 32 bpp bottom-up, composited over white.
	HGLOBAL gd = NULL;
	int com = wpr_com_enter();
	IWICImagingFactory *f = wic_factory();
	if (f) {
		UINT w = 0, h = 0;
		uint8_t *px = wic_decode_bgra(f, png, (size_t)len, &w, &h);
		if (px) {
			size_t sz = sizeof(BITMAPINFOHEADER) + (size_t)w * h * 4;
			gd = GlobalAlloc(GMEM_MOVEABLE, sz);
			uint8_t *d = gd ? GlobalLock(gd) : NULL;
			if (d) {
				BITMAPINFOHEADER bh;
				ZeroMemory(&bh, sizeof bh);
				bh.biSize = sizeof bh;
				bh.biWidth = (LONG)w;
				bh.biHeight = (LONG)h;
				bh.biPlanes = 1;
				bh.biBitCount = 32;
				bh.biCompression = BI_RGB;
				bh.biSizeImage = w * h * 4;
				memcpy(d, &bh, sizeof bh);
				uint8_t *bits = d + sizeof bh;
				for (UINT y = 0; y < h; y++) {
					const uint8_t *s = px + (size_t)y * w * 4;
					uint8_t *o = bits + (size_t)(h - 1 - y) * w * 4;
					for (UINT x = 0; x < w; x++) {
						unsigned a = s[x * 4 + 3];
						for (int c = 0; c < 3; c++) o[x * 4 + c] = (uint8_t)((s[x * 4 + c] * a + 255 * (255 - a) + 127) / 255);
						o[x * 4 + 3] = 255;
					}
				}
				GlobalUnlock(gd);
			}
			free(px);
		}
		IWICImagingFactory_Release(f);
	}
	wpr_com_leave(com);

	if (!clip_open()) {
		GlobalFree(gp);
		if (gd) GlobalFree(gd);
		return 0;
	}
	EmptyClipboard();
	int ok = 0;
	if (cf_png && SetClipboardData(cf_png, gp)) ok = 1;
	else GlobalFree(gp);
	if (gd) {
		if (SetClipboardData(CF_DIB, gd)) ok = 1;
		else GlobalFree(gd);
	}
	CloseClipboard();
	return ok;
}

// ---------------------------------------------------------------------------
// Adaptive host display resolution matching (UU-Remote style fullscreen fit)

typedef struct {
	int used;
	WCHAR dev[32];
	DEVMODEW orig;
} saved_disp_mode;

static SRWLOCK g_mode_lock = SRWLOCK_INIT;
static saved_disp_mode g_saved_modes[8];
static int g_mode_atexit = 0;

void wpr_restore_display_modes(void) {
	AcquireSRWLockExclusive(&g_mode_lock);
	for (int i = 0; i < 8; i++) {
		if (!g_saved_modes[i].used) continue;
		DEVMODEW dm = g_saved_modes[i].orig;
		dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_BITSPERPEL | DM_DISPLAYFREQUENCY;
		ChangeDisplaySettingsExW(g_saved_modes[i].dev, &dm, NULL, 0, NULL);
		g_saved_modes[i].used = 0;
	}
	ReleaseSRWLockExclusive(&g_mode_lock);
	// Bust the output rectangle cache so mouse coordinates track the restored desktop immediately.
	AcquireSRWLockExclusive(&g_outs_lock);
	g_outs_n = 0;
	ReleaseSRWLockExclusive(&g_outs_lock);
}

static void wpr_restore_modes_atexit(void) { wpr_restore_display_modes(); }

static double match_mode_score(DWORD w, DWORD h, DWORD hz, double tw, double th, double *out_err) {
	double target_ar = tw / th;
	double ar = (double)w / (double)h;
	double err = fabs(ar - target_ar) / target_ar;
	if (out_err) *out_err = err;
	double kx = tw / (double)w;
	double ky = th / (double)h;
	double fit_k = kx < ky ? kx : ky;
	double upscale = 0.0;
	if (fit_k > 1.0) {
		double capped = fit_k < 1.38 ? fit_k : 1.38;
		upscale = (capped - 1.0) + (fit_k > 1.38 ? (fit_k - 1.38) * 0.3 : 0.0);
	}
	double downscale = fit_k < 1.0 ? (1.0 - fit_k) : 0.0;
	double hz_bonus = hz >= 120 ? -0.025 : (hz >= 60 ? -0.015 : 0.0);
	return err * 1.85 + upscale * 1.9 + downscale * 0.15 + hz_bonus;
}

int wpr_match_display_mode(uint32_t display_id, int target_w, int target_h) {
	if (target_w < 320 || target_h < 240) return 0;
	wpr_output_info outs[16];
	int n = wpr_enum_outputs(outs, 16);
	WCHAR dev[32] = {0};
	for (int i = 0; i < n; i++) {
		if (outs[i].id == display_id) {
			lstrcpynW(dev, outs[i].dev, 32);
			break;
		}
	}
	if (!dev[0]) return 0;

	DEVMODEW cur;
	ZeroMemory(&cur, sizeof cur);
	cur.dmSize = sizeof cur;
	if (!EnumDisplaySettingsExW(dev, ENUM_CURRENT_SETTINGS, &cur, 0) || cur.dmPelsWidth == 0 || cur.dmPelsHeight == 0)
		return 0;

	// Save the true native mode once before switching so we always evaluate against and restore it cleanly.
	DEVMODEW native_mode = cur;
	int has_saved = 0;
	AcquireSRWLockExclusive(&g_mode_lock);
	if (!g_mode_atexit) {
		g_mode_atexit = 1;
		atexit(wpr_restore_modes_atexit);
	}
	int slot = -1;
	for (int i = 0; i < 8; i++) {
		if (g_saved_modes[i].used && wcscmp(g_saved_modes[i].dev, dev) == 0) {
			slot = i;
			native_mode = g_saved_modes[i].orig;
			has_saved = 1;
			break;
		}
		if (!g_saved_modes[i].used && slot < 0) slot = i;
	}
	ReleaseSRWLockExclusive(&g_mode_lock);

	double tw = (double)target_w;
	double th = (double)target_h;
	double target_ar = tw / th;
	double native_err = 0.0;
	double native_score = match_mode_score(native_mode.dmPelsWidth, native_mode.dmPelsHeight, native_mode.dmDisplayFrequency, tw, th, &native_err);

	// Never overdrive monitor refresh rate above its native mode (e.g. keep <= 144 Hz, never jump to 165 Hz).
	DWORD max_hz = native_mode.dmDisplayFrequency == 59 ? 60
	             : (native_mode.dmDisplayFrequency >= 50 ? native_mode.dmDisplayFrequency : 60);
	// Prevent blurry low-resolution downgrades (e.g. never drop a 3440x1440 monitor to 1280x768).
	double min_h_d = fmin((double)native_mode.dmPelsHeight * 0.72, th * 0.72);
	DWORD min_h = min_h_d > 0.0 ? (DWORD)min_h_d : 720;
	if (native_mode.dmPelsHeight >= 1440 && min_h < 1050) min_h = 1050;
	if (min_h < 720) min_h = 720;

	DEVMODEW best;
	ZeroMemory(&best, sizeof best);
	int have_best = 0;
	double best_err = native_err;
	double best_score = 1e9;

	if (native_err >= 0.06) {
		DEVMODEW dm;
		for (DWORD i = 0;; i++) {
			ZeroMemory(&dm, sizeof dm);
			dm.dmSize = sizeof dm;
			if (!EnumDisplaySettingsExW(dev, i, &dm, 0)) break;
			if (dm.dmBitsPerPel != native_mode.dmBitsPerPel) continue;
			if (dm.dmDisplayOrientation != native_mode.dmDisplayOrientation) continue;
			if (dm.dmPelsWidth < 1280 || dm.dmPelsHeight < min_h) continue;
			if (dm.dmPelsWidth > native_mode.dmPelsWidth || dm.dmPelsHeight > native_mode.dmPelsHeight) continue;
			if (dm.dmDisplayFrequency < 50 || dm.dmDisplayFrequency > max_hz) continue;
			double ar = (double)dm.dmPelsWidth / (double)dm.dmPelsHeight;
			// Never choose a 4:3 mode (e.g. 1920x1440) for a 16:10 / 16:9 / 3:2 widescreen client.
			if (target_ar >= 1.50 && ar < 1.45) continue;
			double err = 0.0;
			double score = match_mode_score(dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency, tw, th, &err);
			if (err >= native_err - 0.05 || err > 0.17) continue;
			if (score >= native_score - 0.06) continue;
			if (!have_best || score < best_score || (fabs(score - best_score) < 0.015 && dm.dmDisplayFrequency > best.dmDisplayFrequency)) {
				best = dm;
				best_err = err;
				best_score = score;
				have_best = 1;
			}
		}
	}

	if (!have_best) {
		if (has_saved && (cur.dmPelsWidth != native_mode.dmPelsWidth || cur.dmPelsHeight != native_mode.dmPelsHeight ||
		                  cur.dmDisplayFrequency != native_mode.dmDisplayFrequency)) {
			DEVMODEW restore = native_mode;
			restore.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_BITSPERPEL | DM_DISPLAYFREQUENCY;
			if (ChangeDisplaySettingsExW(dev, &restore, NULL, 0, NULL) == DISP_CHANGE_SUCCESSFUL) {
				AcquireSRWLockExclusive(&g_mode_lock);
				for (int i = 0; i < 8; i++) {
					if (g_saved_modes[i].used && wcscmp(g_saved_modes[i].dev, dev) == 0) {
						g_saved_modes[i].used = 0;
						break;
					}
				}
				ReleaseSRWLockExclusive(&g_mode_lock);
				WPR_DBG("display: restored native %ls %lux%lu@%lu", dev, restore.dmPelsWidth, restore.dmPelsHeight,
				        restore.dmDisplayFrequency);
				AcquireSRWLockExclusive(&g_outs_lock);
				g_outs_n = 0;
				ReleaseSRWLockExclusive(&g_outs_lock);
				return 1;
			}
		}
		return 0;
	}

	if (best.dmPelsWidth == cur.dmPelsWidth && best.dmPelsHeight == cur.dmPelsHeight &&
	    best.dmDisplayFrequency == cur.dmDisplayFrequency)
		return 0;

	int claimed_slot = -1;
	AcquireSRWLockExclusive(&g_mode_lock);
	if (!has_saved && slot >= 0 && !g_saved_modes[slot].used) {
		g_saved_modes[slot].used = 1;
		lstrcpynW(g_saved_modes[slot].dev, dev, 32);
		g_saved_modes[slot].orig = native_mode;
		claimed_slot = slot;
	}
	ReleaseSRWLockExclusive(&g_mode_lock);

	best.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_BITSPERPEL | DM_DISPLAYFREQUENCY;
	LONG r = ChangeDisplaySettingsExW(dev, &best, NULL, CDS_FULLSCREEN, NULL);
	if (r != DISP_CHANGE_SUCCESSFUL) {
		if (claimed_slot >= 0) {
			AcquireSRWLockExclusive(&g_mode_lock);
			g_saved_modes[claimed_slot].used = 0;
			ReleaseSRWLockExclusive(&g_mode_lock);
		}
		return 0;
	}

	WPR_DBG("display: matched %ls %lux%lu@%lu (native err %.3f -> %.3f, score %.3f -> %.3f)", dev, best.dmPelsWidth,
	        best.dmPelsHeight, best.dmDisplayFrequency, native_err, best_err, native_score, best_score);
	AcquireSRWLockExclusive(&g_outs_lock);
	g_outs_n = 0;
	ReleaseSRWLockExclusive(&g_outs_lock);
	return 1;
}

void wpr_free(void *p) { free(p); }
