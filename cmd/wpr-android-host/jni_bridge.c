//go:build android

#include <jni.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <android/log.h>
#include "jni_bridge.h"
#include "_cgo_export.h"

#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "WPRHost", __VA_ARGS__)

static JavaVM *g_jvm = NULL;
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_key_t g_detach_key;
static pthread_once_t g_key_once = PTHREAD_ONCE_INIT;

static jobject g_bridge = NULL;
static jclass g_str_cls = NULL;
static jmethodID g_str_init_bytes = NULL;
static jmethodID g_str_get_bytes = NULL;
static jstring g_utf8_name = NULL;

static jmethodID m_onHostEvent = NULL;
static jmethodID m_getDisplaysJson = NULL;
static jmethodID m_hasPerm = NULL;
static jmethodID m_requestPerm = NULL;
static jmethodID m_isCodecSupported = NULL;
static jmethodID m_startVideo = NULL;
static jmethodID m_stopVideo = NULL;
static jmethodID m_videoKeyframe = NULL;
static jmethodID m_videoBitrate = NULL;
static jmethodID m_videoFps = NULL;
static jmethodID m_onMouseAbs = NULL;
static jmethodID m_onMouseRel = NULL;
static jmethodID m_onMouseButton = NULL;
static jmethodID m_onMouseWheel = NULL;
static jmethodID m_onReleaseAll = NULL;
static jmethodID m_onKey = NULL;
static jmethodID m_onText = NULL;
static jmethodID m_onMobileNav = NULL;
static jmethodID m_onPower = NULL;
static jmethodID m_getClipSeq = NULL;
static jmethodID m_getClipText = NULL;
static jmethodID m_setClipText = NULL;

static void detach_thread_cb(void *val) {
    if (val != NULL && g_jvm != NULL) {
        (*g_jvm)->DetachCurrentThread(g_jvm);
    }
}

static void init_detach_key(void) {
    pthread_key_create(&g_detach_key, detach_thread_cb);
}

static JNIEnv *get_env(void) {
    if (g_jvm == NULL) return NULL;
    JNIEnv *env = NULL;
    jint st = (*g_jvm)->GetEnv(g_jvm, (void **)&env, JNI_VERSION_1_6);
    if (st == JNI_OK) return env;
    if (st == JNI_EDETACHED) {
        pthread_once(&g_key_once, init_detach_key);
        if ((*g_jvm)->AttachCurrentThread(g_jvm, &env, NULL) != JNI_OK) {
            return NULL;
        }
        pthread_setspecific(g_detach_key, (void *)1);
        return env;
    }
    return NULL;
}

static void clear_exc(JNIEnv *env) {
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
}

// Convert arbitrary UTF-8 bytes (including 4-byte emoji) safely to jstring without
// tripping ART's Modified UTF-8 check in NewStringUTF.
static jstring utf8_to_jstring(JNIEnv *env, const char *s, int len) {
    if (s == NULL) return NULL;
    if (len < 0) len = (int)strlen(s);
    jbyteArray arr = (*env)->NewByteArray(env, len);
    if (!arr) { clear_exc(env); return NULL; }
    if (len > 0) {
        (*env)->SetByteArrayRegion(env, arr, 0, len, (const jbyte *)s);
    }
    jstring js = (jstring)(*env)->NewObject(env, g_str_cls, g_str_init_bytes, arr, g_utf8_name);
    (*env)->DeleteLocalRef(env, arr);
    clear_exc(env);
    return js;
}

// Convert jstring to newly malloc'd NUL-terminated UTF-8 C string (caller frees).
static char *jstring_to_utf8(JNIEnv *env, jstring js, int *out_len) {
    if (js == NULL) return NULL;
    jbyteArray arr = (jbyteArray)(*env)->CallObjectMethod(env, js, g_str_get_bytes, g_utf8_name);
    if ((*env)->ExceptionCheck(env) || arr == NULL) {
        clear_exc(env);
        return NULL;
    }
    jsize n = (*env)->GetArrayLength(env, arr);
    char *buf = (char *)malloc((size_t)n + 1);
    if (buf != NULL) {
        if (n > 0) {
            (*env)->GetByteArrayRegion(env, arr, 0, n, (jbyte *)buf);
        }
        buf[n] = '\0';
        if (out_len) *out_len = (int)n;
    }
    (*env)->DeleteLocalRef(env, arr);
    return buf;
}

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM *vm, void *reserved) {
    (void)reserved;
    g_jvm = vm;
    pthread_once(&g_key_once, init_detach_key);
    return JNI_VERSION_1_6;
}

static int cache_bridge(JNIEnv *env, jobject thiz) {
    pthread_mutex_lock(&g_mu);
    if (g_bridge != NULL) {
        (*env)->DeleteGlobalRef(env, g_bridge);
        g_bridge = NULL;
    }
    g_bridge = (*env)->NewGlobalRef(env, thiz);

    if (g_str_cls == NULL) {
        jclass sc = (*env)->FindClass(env, "java/lang/String");
        g_str_cls = (jclass)(*env)->NewGlobalRef(env, sc);
        (*env)->DeleteLocalRef(env, sc);
        g_str_init_bytes = (*env)->GetMethodID(env, g_str_cls, "<init>", "([BLjava/lang/String;)V");
        g_str_get_bytes = (*env)->GetMethodID(env, g_str_cls, "getBytes", "(Ljava/lang/String;)[B");
        jstring u = (*env)->NewStringUTF(env, "UTF-8");
        g_utf8_name = (jstring)(*env)->NewGlobalRef(env, u);
        (*env)->DeleteLocalRef(env, u);
    }

    jclass cls = (*env)->GetObjectClass(env, thiz);
    m_onHostEvent      = (*env)->GetMethodID(env, cls, "onHostEvent", "(Ljava/lang/String;)V");
    m_getDisplaysJson  = (*env)->GetMethodID(env, cls, "getDisplaysJson", "()Ljava/lang/String;");
    m_hasPerm          = (*env)->GetMethodID(env, cls, "hasPerm", "(I)Z");
    m_requestPerm      = (*env)->GetMethodID(env, cls, "requestPerm", "(I)V");
    m_isCodecSupported = (*env)->GetMethodID(env, cls, "isCodecSupported", "(I)Z");
    m_startVideo       = (*env)->GetMethodID(env, cls, "startVideo", "(JIIIII)Ljava/lang/String;");
    m_stopVideo        = (*env)->GetMethodID(env, cls, "stopVideo", "(J)V");
    m_videoKeyframe    = (*env)->GetMethodID(env, cls, "videoKeyframe", "(J)V");
    m_videoBitrate     = (*env)->GetMethodID(env, cls, "videoBitrate", "(JI)V");
    m_videoFps         = (*env)->GetMethodID(env, cls, "videoFps", "(JI)V");
    m_onMouseAbs       = (*env)->GetMethodID(env, cls, "onMouseAbs", "(DD)V");
    m_onMouseRel       = (*env)->GetMethodID(env, cls, "onMouseRel", "(II)V");
    m_onMouseButton    = (*env)->GetMethodID(env, cls, "onMouseButton", "(IZ)V");
    m_onMouseWheel     = (*env)->GetMethodID(env, cls, "onMouseWheel", "(II)V");
    m_onReleaseAll     = (*env)->GetMethodID(env, cls, "onReleaseAll", "()V");
    m_onKey            = (*env)->GetMethodID(env, cls, "onKey", "(IZ)V");
    m_onText           = (*env)->GetMethodID(env, cls, "onText", "(Ljava/lang/String;)V");
    m_onMobileNav      = (*env)->GetMethodID(env, cls, "onMobileNav", "(Ljava/lang/String;)V");
    m_onPower          = (*env)->GetMethodID(env, cls, "onPower", "(I)Z");
    m_getClipSeq       = (*env)->GetMethodID(env, cls, "getClipSeq", "()J");
    m_getClipText      = (*env)->GetMethodID(env, cls, "getClipText", "()Ljava/lang/String;");
    m_setClipText      = (*env)->GetMethodID(env, cls, "setClipText", "(Ljava/lang/String;)V");
    (*env)->DeleteLocalRef(env, cls);

    int ok = !(*env)->ExceptionCheck(env) && g_bridge != NULL && m_onHostEvent != NULL;
    if (!ok) {
        LOGE("cache_bridge failed to resolve Kotlin HostBridge methods");
        clear_exc(env);
    }
    pthread_mutex_unlock(&g_mu);
    return ok;
}

// ---- Kotlin -> Go JNI entry points ----

JNIEXPORT void JNICALL Java_com_warmpixel_remote_HostBridge_nativeStart(
    JNIEnv *env, jobject thiz, jstring jDataDir, jstring jDeviceName, jstring jDefaultServer) {
    if (!cache_bridge(env, thiz)) return;
    char *dir = jstring_to_utf8(env, jDataDir, NULL);
    char *name = jstring_to_utf8(env, jDeviceName, NULL);
    char *srv = jstring_to_utf8(env, jDefaultServer, NULL);
    wprGoStart(dir ? dir : "", name ? name : "", srv ? srv : "");
    free(dir);
    free(name);
    free(srv);
}

JNIEXPORT void JNICALL Java_com_warmpixel_remote_HostBridge_nativeStop(JNIEnv *env, jobject thiz) {
    (void)env;
    (void)thiz;
    wprGoStop();
}

JNIEXPORT jstring JNICALL Java_com_warmpixel_remote_HostBridge_nativeApi(
    JNIEnv *env, jobject thiz, jstring jPath, jstring jBody) {
    (void)thiz;
    char *path = jstring_to_utf8(env, jPath, NULL);
    int bodyLen = 0;
    char *body = jstring_to_utf8(env, jBody, &bodyLen);
    char *res = wprGoApi(path ? path : "", body ? body : "", body ? bodyLen : -1);
    free(path);
    free(body);
    if (!res) return utf8_to_jstring(env, "{\"ok\":false,\"error\":\"internal\"}", -1);
    jstring js = utf8_to_jstring(env, res, -1);
    free(res);
    return js;
}

JNIEXPORT void JNICALL Java_com_warmpixel_remote_HostBridge_nativeOnVideoFrame(
    JNIEnv *env, jobject thiz, jlong handle, jbyteArray jData, jint offset, jint length,
    jboolean key, jlong capUs, jint encUs) {
    (void)thiz;
    if (!jData || length <= 0 || offset < 0) return;
    jsize total = (*env)->GetArrayLength(env, jData);
    if (offset + length > total) return;
    jbyte *ptr = (*env)->GetPrimitiveArrayCritical(env, jData, NULL);
    if (!ptr) return;
    // Copy to a small heap buffer before calling Go (cannot call back into JVM while Critical is held).
    uint8_t *copy = (uint8_t *)malloc((size_t)length);
    if (copy) {
        memcpy(copy, ptr + offset, (size_t)length);
    }
    (*env)->ReleasePrimitiveArrayCritical(env, jData, ptr, JNI_ABORT);
    if (copy) {
        wprGoOnVideoFrame((int64_t)handle, copy, (int)length, key ? 1 : 0, (int64_t)capUs, (int32_t)encUs);
        free(copy);
    }
}

JNIEXPORT void JNICALL Java_com_warmpixel_remote_HostBridge_nativeOnVideoStopped(
    JNIEnv *env, jobject thiz, jlong handle, jstring jReason) {
    (void)thiz;
    char *reason = jstring_to_utf8(env, jReason, NULL);
    wprGoOnVideoStopped((int64_t)handle, reason ? reason : "");
    free(reason);
}

// ---- Go -> Kotlin JNI callbacks ----

void wpr_jni_on_event(const char *json, int len) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onHostEvent) return;
    jstring js = utf8_to_jstring(env, json, len);
    if (!js) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onHostEvent, js);
    (*env)->DeleteLocalRef(env, js);
    clear_exc(env);
}

char *wpr_jni_get_displays(void) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_getDisplaysJson) return NULL;
    jstring js = (jstring)(*env)->CallObjectMethod(env, g_bridge, m_getDisplaysJson);
    if ((*env)->ExceptionCheck(env) || !js) { clear_exc(env); return NULL; }
    char *out = jstring_to_utf8(env, js, NULL);
    (*env)->DeleteLocalRef(env, js);
    return out;
}

int wpr_jni_has_perm(int which) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_hasPerm) return 0;
    jboolean ok = (*env)->CallBooleanMethod(env, g_bridge, m_hasPerm, (jint)which);
    clear_exc(env);
    return ok ? 1 : 0;
}

void wpr_jni_request_perm(int which) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_requestPerm) return;
    (*env)->CallVoidMethod(env, g_bridge, m_requestPerm, (jint)which);
    clear_exc(env);
}

int wpr_jni_codec_supported(int codec) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_isCodecSupported) return codec == 0 ? 1 : 0;
    jboolean ok = (*env)->CallBooleanMethod(env, g_bridge, m_isCodecSupported, (jint)codec);
    clear_exc(env);
    return ok ? 1 : 0;
}

char *wpr_jni_start_video(int64_t handle, int w, int h, int fps, int kbps, int codec) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_startVideo) return strdup("bridge unavailable");
    jstring js = (jstring)(*env)->CallObjectMethod(
        env, g_bridge, m_startVideo, (jlong)handle, (jint)w, (jint)h, (jint)fps, (jint)kbps, (jint)codec);
    if ((*env)->ExceptionCheck(env)) { clear_exc(env); return strdup("java exception"); }
    if (!js) return NULL;
    char *out = jstring_to_utf8(env, js, NULL);
    (*env)->DeleteLocalRef(env, js);
    return out;
}

void wpr_jni_stop_video(int64_t handle) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_stopVideo) return;
    (*env)->CallVoidMethod(env, g_bridge, m_stopVideo, (jlong)handle);
    clear_exc(env);
}

void wpr_jni_video_keyframe(int64_t handle) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_videoKeyframe) return;
    (*env)->CallVoidMethod(env, g_bridge, m_videoKeyframe, (jlong)handle);
    clear_exc(env);
}

void wpr_jni_video_bitrate(int64_t handle, int kbps) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_videoBitrate) return;
    (*env)->CallVoidMethod(env, g_bridge, m_videoBitrate, (jlong)handle, (jint)kbps);
    clear_exc(env);
}

void wpr_jni_video_fps(int64_t handle, int fps) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_videoFps) return;
    (*env)->CallVoidMethod(env, g_bridge, m_videoFps, (jlong)handle, (jint)fps);
    clear_exc(env);
}

void wpr_jni_mouse_abs(double nx, double ny) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onMouseAbs) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onMouseAbs, (jdouble)nx, (jdouble)ny);
    clear_exc(env);
}

void wpr_jni_mouse_rel(int dx, int dy) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onMouseRel) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onMouseRel, (jint)dx, (jint)dy);
    clear_exc(env);
}

void wpr_jni_mouse_button(int btn, int down) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onMouseButton) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onMouseButton, (jint)btn, down ? JNI_TRUE : JNI_FALSE);
    clear_exc(env);
}

void wpr_jni_mouse_wheel(int dx, int dy) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onMouseWheel) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onMouseWheel, (jint)dx, (jint)dy);
    clear_exc(env);
}

void wpr_jni_release_all(void) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onReleaseAll) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onReleaseAll);
    clear_exc(env);
}

void wpr_jni_key(int hid, int down) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onKey) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onKey, (jint)hid, down ? JNI_TRUE : JNI_FALSE);
    clear_exc(env);
}

void wpr_jni_text(const char *utf8, int len) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onText) return;
    jstring js = utf8_to_jstring(env, utf8, len);
    if (!js) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onText, js);
    (*env)->DeleteLocalRef(env, js);
    clear_exc(env);
}

void wpr_jni_mobile_nav(const char *action, int len) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onMobileNav) return;
    jstring js = utf8_to_jstring(env, action, len);
    if (!js) return;
    (*env)->CallVoidMethod(env, g_bridge, m_onMobileNav, js);
    (*env)->DeleteLocalRef(env, js);
    clear_exc(env);
}

int wpr_jni_power(int action) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_onPower) return 0;
    jboolean ok = (*env)->CallBooleanMethod(env, g_bridge, m_onPower, (jint)action);
    clear_exc(env);
    return ok ? 1 : 0;
}

int64_t wpr_jni_clip_seq(void) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_getClipSeq) return 0;
    jlong seq = (*env)->CallLongMethod(env, g_bridge, m_getClipSeq);
    clear_exc(env);
    return (int64_t)seq;
}

char *wpr_jni_clip_get_text(void) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_getClipText) return NULL;
    jstring js = (jstring)(*env)->CallObjectMethod(env, g_bridge, m_getClipText);
    if ((*env)->ExceptionCheck(env) || !js) { clear_exc(env); return NULL; }
    char *out = jstring_to_utf8(env, js, NULL);
    (*env)->DeleteLocalRef(env, js);
    return out;
}

void wpr_jni_clip_set_text(const char *utf8, int len) {
    JNIEnv *env = get_env();
    if (!env || !g_bridge || !m_setClipText) return;
    jstring js = utf8_to_jstring(env, utf8, len);
    if (!js) return;
    (*env)->CallVoidMethod(env, g_bridge, m_setClipText, js);
    (*env)->DeleteLocalRef(env, js);
    clear_exc(env);
}
