// wpr_windows.h — internal helpers shared by the Windows implementation files
// (native_windows.c, video_windows.c). Not part of the public contract (native.h).
#ifndef WPR_WINDOWS_INTERNAL_H
#define WPR_WINDOWS_INTERNAL_H

#ifndef COBJMACROS
#define COBJMACROS
#endif
#ifndef CINTERFACE
#define CINTERFACE
#endif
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

// Every DEFINE_GUID in the headers below becomes a (selectany) definition, so we
// do not depend on uuid/dxguid/mfuuid static libraries.
#include <initguid.h>
#include <windows.h>
#include <objbase.h>
#include <oleauto.h>
#include <d3d11.h>
#include <dxgi1_5.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "native.h"

#define WPR_EVENT_MAGIC 0x57505221 // 'WPR!' dwExtraInfo tag on input we inject

// GUID literal from a STATIC_* comma list or explicit values.
#define WPR_GUID_(l, w1, w2, b1, b2, b3, b4, b5, b6, b7, b8) {l, w1, w2, {b1, b2, b3, b4, b5, b6, b7, b8}}
#define WPR_GUID(...) WPR_GUID_(__VA_ARGS__)

// ---- logging (stderr, only when WPR_DEBUG is set) ----
extern int wpr_debug;
void wpr_log(const char *fmt, ...);
#define WPR_DBG(...)                       \
	do {                                   \
		if (wpr_debug) wpr_log(__VA_ARGS__); \
	} while (0)

void wpr_ensure_init(void);
void wpr_set_err(char *err, int errlen, const char *fmt, ...);

// COM apartment for the calling thread. Returns 1 if wpr_com_leave must be called.
int wpr_com_enter(void);
void wpr_com_leave(int entered);

// Load a function from a system DLL (System32 only).
FARPROC wpr_sys_proc(const wchar_t *dll, const char *name);
// Windows build number (e.g. 19041), via RtlGetVersion.
DWORD wpr_os_build(void);

// Switch the calling thread to the current input desktop (Winlogon / UAC secure
// desktop when it is active). Only works for SYSTEM-level agents; harmless otherwise.
// The thread must not own windows or hooks. Returns 1 if the desktop changed.
int wpr_attach_input_desktop(void);

// ---- output enumeration (shared by displays, video and absolute mouse) ----
typedef struct {
	uint32_t id;         // (adapterIndex << 8) | outputIndex
	int adapter, output; // DXGI indices
	LUID luid;           // adapter LUID
	RECT rect;           // desktop coordinates (pixels)
	HMONITOR mon;
	int primary;
	DXGI_MODE_ROTATION rotation;
	WCHAR dev[32]; // \\.\DISPLAYn
} wpr_output_info;

int wpr_enum_outputs(wpr_output_info *out, int max);
// Cached lookup (refreshed at most every 2 s, or immediately on a miss). Returns 1 if found.
int wpr_output_rect(uint32_t id, RECT *rc);

// UTF-16 -> UTF-8 into a fixed buffer, never splitting a code point.
void wpr_utf16_to_utf8(const WCHAR *src, char *dst, int dstlen);

// MMCSS task (e.g. L"Capture", L"Pro Audio") with a plain priority fallback.
void wpr_boost_thread(const wchar_t *mmcss_task, int prio);

// ---- small handle registry: opaque int64 ids instead of raw pointers ----
#define WPR_REG_MAX 64
typedef struct {
	SRWLOCK lock;
	int64_t id[WPR_REG_MAX];
	void *p[WPR_REG_MAX];
} wpr_registry;

static volatile LONG64 wpr_reg_next;

static inline int64_t reg_add(wpr_registry *r, void *p) {
	int64_t id = InterlockedIncrement64(&wpr_reg_next);
	int ok = 0;
	AcquireSRWLockExclusive(&r->lock);
	for (int i = 0; i < WPR_REG_MAX; i++) {
		if (!r->id[i]) {
			r->id[i] = id;
			r->p[i] = p;
			ok = 1;
			break;
		}
	}
	ReleaseSRWLockExclusive(&r->lock);
	return ok ? id : 0;
}

static inline void *reg_take(wpr_registry *r, int64_t id) {
	void *p = NULL;
	if (!id) return NULL;
	AcquireSRWLockExclusive(&r->lock);
	for (int i = 0; i < WPR_REG_MAX; i++) {
		if (r->id[i] == id) {
			p = r->p[i];
			r->id[i] = 0;
			r->p[i] = NULL;
			break;
		}
	}
	ReleaseSRWLockExclusive(&r->lock);
	return p;
}

// Look up while holding the registry lock shared; call reg_unlock() when done.
static inline void *reg_lock(wpr_registry *r, int64_t id) {
	if (!id) return NULL;
	AcquireSRWLockShared(&r->lock);
	for (int i = 0; i < WPR_REG_MAX; i++) {
		if (r->id[i] == id) return r->p[i];
	}
	ReleaseSRWLockShared(&r->lock);
	return NULL;
}

static inline void reg_unlock(wpr_registry *r) { ReleaseSRWLockShared(&r->lock); }

#endif
