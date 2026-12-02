#include <jni.h>
#include <stddef.h>
#include <stdint.h>

extern int32_t wpr_verify_ed25519(const uint8_t *, const uint8_t *, size_t, const uint8_t *);

JNIEXPORT jboolean JNICALL
Java_com_warmpixel_remote_Updater_verifyManifest(JNIEnv *env, jobject self, jbyteArray key,
                                                jbyteArray body, jbyteArray sig) {
    if (!key || !body || !sig || (*env)->GetArrayLength(env, key) != 32 ||
        (*env)->GetArrayLength(env, sig) != 64) return JNI_FALSE;
    jsize len = (*env)->GetArrayLength(env, body);
    if (len <= 0 || len > 1024 * 1024) return JNI_FALSE;
    uint8_t pk[32], signature[64];
    (*env)->GetByteArrayRegion(env, key, 0, 32, (jbyte *)pk);
    (*env)->GetByteArrayRegion(env, sig, 0, 64, (jbyte *)signature);
    jbyte *data = (*env)->GetByteArrayElements(env, body, NULL);
    if (!data) return JNI_FALSE;
    int ok = wpr_verify_ed25519(pk, (uint8_t *)data, (size_t)len, signature);
    (*env)->ReleaseByteArrayElements(env, body, data, JNI_ABORT);
    return ok ? JNI_TRUE : JNI_FALSE;
}
