// native.h — platform media/input layer for wpr-agent (Warmpixel Remote host).
//
// Implemented by:
//   native_darwin.m   ScreenCaptureKit + VideoToolbox + CoreGraphics + CoreAudio taps
//   native_windows.c  DXGI Desktop Duplication + Media Foundation (hardware MFT) + SendInput + WASAPI loopback
//
// Threading: every function may be called from any Go goroutine (any OS thread).
// Callbacks (wprOnVideo / wprOnAudio / wprOnCursor, implemented in Go) may be
// invoked from any native thread; they copy the data before returning.
#ifndef WPR_NATIVE_H
#define WPR_NATIVE_H
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// ---- callbacks implemented in Go (native.go) ----
// Encoded video access unit. Annex-B byte stream (00 00 00 01 start codes);
// on keyframes the parameter sets (VPS/SPS/PPS) are prepended.
// pts_us / capture_us use the wpr_now_us() clock; enc_us = time spent encoding.
extern int wprVideoReady(uintptr_t h); // consult downstream capacity before encoding a dependent frame
extern void wprOnVideo(uintptr_t h, uint8_t *data, int len, int keyframe, int64_t capture_us, int32_t enc_us);
// System audio: 48 kHz, stereo, interleaved float32, any chunk size.
extern void wprOnAudio(uintptr_t h, float *pcm, int frames);
// The capture stream died (display reconfigured, OS interruption...). The host
// restarts capture; platforms that recover internally may never call this.
extern void wprOnVideoStopped(uintptr_t h, char *reason);
// Cursor shape changed. rgba is straight (non-premultiplied) RGBA8, w*h*4 bytes.
extern void wprOnCursor(uintptr_t h, uint8_t *rgba, int w, int hgt, int hotx, int hoty);

typedef struct {
	uint32_t id;        // platform display id (CGDirectDisplayID / index of DXGI output)
	int32_t x, y;       // origin in the global desktop space (logical points on macOS, pixels on Windows)
	int32_t w, h;       // size in the same units as x/y
	int32_t pw, ph;     // native pixel size
	int32_t primary;    // 1 for the main display
	int32_t refresh_hz; // nominal refresh rate (60, 120, 144...)
	char name[96];      // UTF-8 display name
} wpr_display;

int64_t wpr_now_us(void); // monotonic clock used for capture timestamps
int wpr_init(void);       // 0 = ok
int wpr_list_displays(wpr_display *out, int max); // returns count

// Permissions. which: 0 = screen capture, 1 = input injection (Accessibility on macOS)
int wpr_perm(int which);          // 1 granted, 0 not
void wpr_perm_request(int which); // shows the OS prompt / settings pane

enum { WPR_CODEC_H264 = 0, WPR_CODEC_HEVC = 1, WPR_CODEC_AV1 = 2 };

typedef struct {
	uint32_t display_id;
	int32_t width, height; // encoded size in pixels; 0 = native pixel size
	int32_t fps;           // target frame rate
	int32_t bitrate_kbps;  // target average bitrate
	int32_t codec;         // WPR_CODEC_*
	int32_t show_cursor;   // 1 = composite the cursor into the video
	int32_t gop;           // keyframe interval in frames; 0 = only on demand
} wpr_video_cfg;

int wpr_codec_supported(int codec); // 1 if hardware encode is available
// Starts capture+encode. Returns a handle > 0, or 0 with a message in err.
int64_t wpr_video_start(const wpr_video_cfg *cfg, uintptr_t h, char *err, int errlen);
uint64_t wpr_video_change_seq(int64_t s); // genuine source changes; excludes cached refresh frames
void wpr_video_refresh(int64_t s); // re-encode the cached picture using its existing references
void wpr_video_keyframe(int64_t s);             // next frame is an IDR
void wpr_video_bitrate(int64_t s, int32_t kbps); // live bitrate change
void wpr_video_fps(int64_t s, int32_t fps);      // live frame-rate change without restarting capture
void wpr_video_stop(int64_t s);

int64_t wpr_audio_start(uintptr_t h, char *err, int errlen);
void wpr_audio_stop(int64_t a);

int64_t wpr_cursor_start(uintptr_t h); // shape watcher; calls wprOnCursor on change
void wpr_cursor_stop(int64_t c);
// Current cursor position in global desktop units (same space as wpr_display.x/y).
int wpr_cursor_pos(int32_t *x, int32_t *y, int32_t *visible);

// ---- input injection ----
void wpr_mouse_abs(uint32_t display_id, double nx, double ny); // nx, ny in 0..1 of that display
void wpr_mouse_rel(int32_t dx, int32_t dy);                     // raw relative motion (games)
void wpr_mouse_button(int button, int down);                    // 0 left, 1 right, 2 middle, 3 back, 4 forward
void wpr_mouse_wheel(int32_t dx, int32_t dy);                   // pixel deltas, DOM WheelEvent sign convention (dy > 0 = scroll down)
void wpr_key(uint32_t code, int down); // platform key code: macOS kVK_*, Windows scancode (| 0xE000 for extended keys)
void wpr_text(const char *utf8);       // type Unicode text (IME / mobile keyboards)
void wpr_release_all(void);            // release every key/button we pressed

// ---- session helpers ----
int wpr_privacy(int on);     // physical displays go black, capture continues. 1 ok, 0 unsupported
int wpr_block_input(int on); // ignore local keyboard/mouse (remote input still works). 1 ok, 0 unsupported
int wpr_power(int action);   // 0 lock, 1 log out, 2 restart, 3 shut down, 4 sleep, 5 secure-attention (Ctrl+Alt+Del)

// ---- clipboard ----
int64_t wpr_clip_seq(void);                // increments when the clipboard changes
char *wpr_clip_get_text(void);             // malloc'd UTF-8 or NULL; free with wpr_free
int wpr_clip_set_text(const char *utf8);
uint8_t *wpr_clip_get_png(int *len);       // malloc'd PNG bytes or NULL
int wpr_clip_set_png(const uint8_t *png, int len);
void wpr_free(void *p);

#ifdef __cplusplus
}
#endif
#endif
