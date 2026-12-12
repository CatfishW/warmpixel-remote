//go:build android

#ifndef WPR_JNI_BRIDGE_H
#define WPR_JNI_BRIDGE_H

#include <stdint.h>
#include <stddef.h>

// Go -> Kotlin callbacks (safe to call from any Go goroutine).
void wpr_jni_on_event(const char *json, int len);
char *wpr_jni_get_displays(void);
int wpr_jni_has_perm(int which);
void wpr_jni_request_perm(int which);
int wpr_jni_codec_supported(int codec);
char *wpr_jni_start_video(int64_t handle, int w, int h, int fps, int kbps, int codec);
void wpr_jni_stop_video(int64_t handle);
void wpr_jni_video_keyframe(int64_t handle);
void wpr_jni_video_bitrate(int64_t handle, int kbps);
void wpr_jni_video_fps(int64_t handle, int fps);
void wpr_jni_mouse_abs(double nx, double ny);
void wpr_jni_mouse_rel(int dx, int dy);
void wpr_jni_mouse_button(int btn, int down);
void wpr_jni_mouse_wheel(int dx, int dy);
void wpr_jni_release_all(void);
void wpr_jni_key(int hid, int down);
void wpr_jni_text(const char *utf8, int len);
void wpr_jni_mobile_nav(const char *action, int len);
int wpr_jni_power(int action);
int64_t wpr_jni_clip_seq(void);
char *wpr_jni_clip_get_text(void);
void wpr_jni_clip_set_text(const char *utf8, int len);

#endif
