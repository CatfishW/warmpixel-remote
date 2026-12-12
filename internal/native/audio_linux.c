//go:build linux && !android

// audio_linux.c — system audio capture for native.h (Linux).
//
// Records the default sink's monitor ("@DEFAULT_MONITOR@") through the PulseAudio
// simple API, which PipeWire also serves via pipewire-pulse. libpulse-simple is
// dlopen'ed, so the agent still runs (without audio) on systems that lack it, and no
// PulseAudio headers are needed at build time.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <time.h>

#include "wpr_linux.h"

// Minimal ABI subset of <pulse/simple.h> (stable since PulseAudio 0.9).
typedef struct pa_simple pa_simple;
typedef struct {
	int format; // pa_sample_format_t
	uint32_t rate;
	uint8_t channels;
} wpa_sample_spec;
typedef struct {
	uint32_t maxlength, tlength, prebuf, minreq, fragsize;
} wpa_buffer_attr;
#define WPA_SAMPLE_FLOAT32LE 5
#define WPA_STREAM_RECORD 2

static pa_simple *(*p_new)(const char *, const char *, int, const char *, const char *, const wpa_sample_spec *,
                           const void *, const wpa_buffer_attr *, int *);
static int (*p_read)(pa_simple *, void *, size_t, int *);
static void (*p_free)(pa_simple *);
static const char *(*p_strerror)(int);
static pthread_once_t g_pa_once = PTHREAD_ONCE_INIT;
static int g_pa_ok;

static void pa_load(void) {
	void *h = dlopen("libpulse-simple.so.0", RTLD_NOW | RTLD_LOCAL);
	if (!h) return;
	p_new = (pa_simple * (*)(const char *, const char *, int, const char *, const char *, const wpa_sample_spec *,
	                         const void *, const wpa_buffer_attr *, int *)) dlsym(h, "pa_simple_new");
	p_read = (int (*)(pa_simple *, void *, size_t, int *))dlsym(h, "pa_simple_read");
	p_free = (void (*)(pa_simple *))dlsym(h, "pa_simple_free");
	p_strerror = (const char *(*)(int))dlsym(h, "pa_strerror"); // from libpulse, a dependency
	g_pa_ok = p_new && p_read && p_free;
}

#define CHUNK 480 // 10 ms at 48 kHz

typedef struct asess {
	struct asess *next;
	uintptr_t h;
	pa_simple *pa;
	pthread_t thr;
	pthread_mutex_t mu; // callbacks vs stop; also guards `stop` / `orphan`
	int stop, orphan;
} asess;

static pthread_mutex_t g_amu = PTHREAD_MUTEX_INITIALIZER;
static asess *g_auds;

static void *audio_thread(void *arg) {
	asess *a = arg;
	prctl(PR_SET_NAME, "wpr-audio", 0, 0, 0);
	float buf[CHUNK * 2];
	for (;;) {
		int err = 0;
		int r = p_read(a->pa, buf, sizeof buf, &err); // blocks ~10 ms
		pthread_mutex_lock(&a->mu);
		if (a->stop || r < 0) {
			int orphan = a->orphan;
			pthread_mutex_unlock(&a->mu);
			if (r < 0 && !a->stop) WDBG("audio: read failed: %s\n", p_strerror ? p_strerror(err) : "?");
			if (orphan) { // stop() gave up waiting for us: clean up ourselves
				p_free(a->pa);
				pthread_mutex_destroy(&a->mu);
				free(a);
			}
			return NULL;
		}
		wprOnAudio(a->h, buf, CHUNK);
		pthread_mutex_unlock(&a->mu);
	}
}

int64_t wpr_audio_start(uintptr_t h, char *err, int errlen) {
	wprx_init();
	pthread_once(&g_pa_once, pa_load);
	if (!g_pa_ok) {
		if (err && errlen > 0) snprintf(err, (size_t)errlen, "libpulse-simple.so.0 not found (install libpulse0; PipeWire needs pipewire-pulse)");
		return 0;
	}
	wpa_sample_spec ss = {.format = WPA_SAMPLE_FLOAT32LE, .rate = 48000, .channels = 2};
	wpa_buffer_attr ba = {.maxlength = (uint32_t)-1, .tlength = (uint32_t)-1, .prebuf = (uint32_t)-1,
	                      .minreq = (uint32_t)-1, .fragsize = CHUNK * 2 * sizeof(float)}; // ~10 ms fragments
	const char *dev = getenv("WPR_AUDIO_SOURCE");
	int e = 0;
	pa_simple *pa = p_new(NULL, "Warmpixel Remote", WPA_STREAM_RECORD, dev && *dev ? dev : "@DEFAULT_MONITOR@",
	                      "desktop audio", &ss, NULL, &ba, &e);
	if (!pa) {
		if (err && errlen > 0)
			snprintf(err, (size_t)errlen, "PulseAudio/PipeWire: %s", p_strerror ? p_strerror(e) : "connection failed");
		return 0;
	}
	asess *a = calloc(1, sizeof(*a));
	a->h = h;
	a->pa = pa;
	pthread_mutex_init(&a->mu, NULL);
	if (pthread_create(&a->thr, NULL, audio_thread, a) != 0) {
		p_free(pa);
		free(a);
		if (err && errlen > 0) snprintf(err, (size_t)errlen, "cannot start the audio thread");
		return 0;
	}
	WDBG("audio: capturing %s at 48 kHz stereo f32\n", dev && *dev ? dev : "@DEFAULT_MONITOR@");
	pthread_mutex_lock(&g_amu);
	a->next = g_auds;
	g_auds = a;
	pthread_mutex_unlock(&g_amu);
	return (int64_t)(uintptr_t)a;
}

void wpr_audio_stop(int64_t id) {
	asess *a = (asess *)(uintptr_t)id, **pp;
	pthread_mutex_lock(&g_amu);
	for (pp = &g_auds; *pp && *pp != a; pp = &(*pp)->next) {
	}
	if (!*pp) {
		pthread_mutex_unlock(&g_amu);
		return;
	}
	*pp = a->next;
	pthread_mutex_unlock(&g_amu);
	pthread_mutex_lock(&a->mu);
	a->stop = 1; // no wprOnAudio after this point
	if (pthread_equal(pthread_self(), a->thr)) {
		a->orphan = 1;
		pthread_mutex_unlock(&a->mu);
		pthread_detach(a->thr);
		return;
	}
	pthread_mutex_unlock(&a->mu);
	// pa_simple_read returns within one fragment (~10 ms) while the server is alive; if the
	// server hangs, don't block the caller: let the thread free itself when it wakes up.
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	ts.tv_nsec += 500 * 1000000L;
	if (ts.tv_nsec >= 1000000000L) {
		ts.tv_sec++;
		ts.tv_nsec -= 1000000000L;
	}
	if (pthread_timedjoin_np(a->thr, NULL, &ts) == 0) {
		p_free(a->pa);
		pthread_mutex_destroy(&a->mu);
		free(a);
		return;
	}
	pthread_mutex_lock(&a->mu);
	a->orphan = 1;
	pthread_mutex_unlock(&a->mu);
	pthread_detach(a->thr);
}
