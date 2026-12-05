// video_linux.c — X11 screen capture + FFmpeg encode for native.h (Linux).
//
// Pipeline (one dedicated thread per session, one X connection per session):
//   tick (cfg fps) -> XDamage says what changed -> XShmGetImage of only the dirty row
//   bands into a persistent full-frame image -> optional cursor overlay (XFixes) ->
//   libswscale BGRX -> NV12/YUV420P (+ scaling, BT.709 limited) -> libavcodec
//   (NVENC -> VAAPI -> QSV -> x264 -> OpenH264) -> Annex-B access unit -> wprOnVideo.
// Static screens cost nothing (no capture, no encode); a keyframe request re-encodes
// the last converted frame immediately, so an IDR is produced even when nothing moves.
// If XDamage turns out not to report some updates (e.g. GL on the NVIDIA blob), a
// periodic verification grab detects it and the session switches to polling+compare.
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ipc.h>
#include <sys/prctl.h>
#include <sys/shm.h>
#include <time.h>
#include <unistd.h>

#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xdamage.h>
#include <X11/extensions/Xfixes.h>
#include <X11/extensions/Xrandr.h>

#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/imgutils.h>
#include <libavutil/log.h>
#include <libavutil/opt.h>
#include <libswscale/swscale.h>
#include <libswscale/version.h>

#include "wpr_linux.h"

// ---------------------------------------------------------------------------
// encoders

enum { K_OTHER, K_NVENC, K_VAAPI, K_QSV, K_X264, K_OPENH264 };

typedef struct {
	const char *name;
	int kind, codec;
	AVCodecContext *ctx;
	AVBufferRef *hwdev, *hwfr;
	enum AVPixelFormat sw_fmt;
	AVFrame *hw;
	AVPacket *pkt;
	int dyn_rate; // live bitrate change supported by the libavcodec wrapper
	int w, h, fps, gop, kbps;
	char dev[64];
} wenc;

static const char *const k_lists[3][6] = {
    {"h264_nvenc", "h264_vaapi", "h264_qsv", "libx264", "libopenh264", NULL},
    {"hevc_nvenc", "hevc_vaapi", "hevc_qsv", NULL, NULL, NULL}, // no software HEVC: too slow for real time
    {"av1_nvenc", "av1_vaapi", "av1_qsv", NULL, NULL, NULL},
};
static const enum AVCodecID k_ids[3] = {AV_CODEC_ID_H264, AV_CODEC_ID_HEVC, AV_CODEC_ID_AV1};

static pthread_once_t g_av_once = PTHREAD_ONCE_INIT;
static void av_init_once(void) { av_log_set_level(wprx_dbg ? AV_LOG_ERROR : AV_LOG_QUIET); }

static int kind_of(const char *n) {
	if (strstr(n, "_nvenc")) return K_NVENC;
	if (strstr(n, "_vaapi")) return K_VAAPI;
	if (strstr(n, "_qsv")) return K_QSV;
	if (!strcmp(n, "libx264")) return K_X264;
	if (!strcmp(n, "libopenh264")) return K_OPENH264;
	return K_OTHER;
}

static int env_int(const char *k, int def) {
	const char *v = getenv(k);
	return v && *v ? atoi(v) : def;
}

static void rate_apply(AVCodecContext *c, int kbps, int fps) {
	int64_t bps = (int64_t)kbps * 1000;
	// VBV of ~3 frames (WPR_VBV_MS overrides): a frame never needs more than a few frame
	// intervals of link time, so the network queue stays short. Keyframes start a little
	// soft and sharpen over the next P-frames.
	int ms = env_int("WPR_VBV_MS", 0);
	int64_t vbv = ms > 0 ? bps * ms / 1000 : bps * 2 / (fps > 0 ? fps : 60);
	if (vbv < 32768) vbv = 32768;
	if (vbv > INT_MAX) vbv = INT_MAX;
	c->bit_rate = bps;
	c->rc_max_rate = bps;
	c->rc_buffer_size = (int)vbv;
}

static void opt(AVCodecContext *c, const char *k, const char *v) {
	if (av_opt_set(c->priv_data, k, v, 0) < 0) WDBG("  (option %s=%s not supported by %s)\n", k, v, c->codec->name);
}

static void enc_close(wenc *e) {
	if (e->ctx) avcodec_free_context(&e->ctx);
	av_buffer_unref(&e->hwfr);
	av_buffer_unref(&e->hwdev);
	av_frame_free(&e->hw);
	av_packet_free(&e->pkt);
}

static const char *x264_preset(int w, int h, int fps) {
	const char *p = getenv("WPR_X264_PRESET");
	if (p && *p) return p;
	// superfast keeps CABAC + deblocking (much better text quality per bit) and is still
	// a few ms per 1080p frame on a modern 8-thread CPU; above that load use ultrafast.
	double load = (double)w * h * fps;
	if (load <= 1920.0 * 1080 * 60 && wprx_ncpu() >= 8) return "superfast";
	if (load <= 1920.0 * 1080 * 30 && wprx_ncpu() >= 4) return "superfast";
	return "ultrafast";
}

static int sw_threads(void) {
	int t = env_int("WPR_ENC_THREADS", 0);
	if (t > 0) return t;
	int n = wprx_ncpu();
	return n >= 8 ? 8 : (n > 1 ? n : 1);
}

// variant: nvenc 1 = legacy preset names (old drivers / SDKs)
static int enc_try(wenc *e, const char *name, const char *dev, int codec, int w, int h, int fps, int kbps, int gop,
                   int variant) {
	const AVCodec *cd = avcodec_find_encoder_by_name(name);
	if (!cd || cd->id != k_ids[codec]) return -1;
	memset(e, 0, sizeof(*e));
	e->name = cd->name;
	e->kind = kind_of(name);
	e->codec = codec;
	e->w = w;
	e->h = h;
	e->fps = fps;
	e->gop = gop;
	e->kbps = kbps;
	if (e->kind == K_VAAPI) {
		if (!dev || av_hwdevice_ctx_create(&e->hwdev, AV_HWDEVICE_TYPE_VAAPI, dev, NULL, 0) < 0) goto fail;
		snprintf(e->dev, sizeof e->dev, "%s", dev);
		e->hwfr = av_hwframe_ctx_alloc(e->hwdev);
		if (!e->hwfr) goto fail;
		AVHWFramesContext *fc = (AVHWFramesContext *)e->hwfr->data;
		fc->format = AV_PIX_FMT_VAAPI;
		fc->sw_format = AV_PIX_FMT_NV12;
		fc->width = w;
		fc->height = h;
		fc->initial_pool_size = 0; // dynamic pool
		if (av_hwframe_ctx_init(e->hwfr) < 0) goto fail;
	}
	AVCodecContext *c = e->ctx = avcodec_alloc_context3(cd);
	if (!c) goto fail;
	c->width = w;
	c->height = h;
	c->time_base = (AVRational){1, 1000000};
	c->framerate = (AVRational){fps, 1};
	c->max_b_frames = 0;
	c->gop_size = gop > 0 ? gop : (e->kind == K_QSV ? 0x7FFF : INT_MAX); // keyframes on demand only
	c->flags &= ~AV_CODEC_FLAG_GLOBAL_HEADER; // in-band SPS/PPS(/VPS) before every IDR
	c->color_primaries = AVCOL_PRI_BT709;
	c->color_trc = AVCOL_TRC_BT709;
	c->colorspace = AVCOL_SPC_BT709;
	c->color_range = AVCOL_RANGE_MPEG;
	rate_apply(c, kbps, fps);
	char tmp[32];
	switch (e->kind) {
	case K_NVENC:
		e->sw_fmt = c->pix_fmt = AV_PIX_FMT_NV12;
		if (variant == 0) {
			opt(c, "preset", "p1");
			opt(c, "tune", "ull");
		} else {
			opt(c, "preset", "llhp");
		}
		opt(c, "rc", "cbr");
		opt(c, "zerolatency", "1");
		opt(c, "delay", "0");
		opt(c, "forced-idr", "1");
		opt(c, "no-scenecut", "1");
		opt(c, "rc-lookahead", "0");
		opt(c, "refs", "1");
		if (codec != WPR_CODEC_AV1) opt(c, "b_ref_mode", "disabled");
		if (variant == 0) opt(c, "multipass", "disabled");
		e->dyn_rate = 1; // NvEncReconfigureEncoder on bit_rate change
		break;
	case K_VAAPI:
		e->sw_fmt = AV_PIX_FMT_NV12;
		c->pix_fmt = AV_PIX_FMT_VAAPI;
		c->hw_frames_ctx = av_buffer_ref(e->hwfr);
		opt(c, "rc_mode", "CBR");
		opt(c, "async_depth", "1");
		if (getenv("WPR_VAAPI_LOWPOWER")) opt(c, "low_power", "1");
		break;
	case K_QSV:
		e->sw_fmt = c->pix_fmt = AV_PIX_FMT_NV12;
		opt(c, "preset", "veryfast");
		opt(c, "async_depth", "1");
		opt(c, "forced_idr", "1");
		if (codec == WPR_CODEC_H264) opt(c, "look_ahead", "0");
		opt(c, "low_delay_brc", "1");
		e->dyn_rate = 1; // qsvenc resets the bitrate in place
		break;
	case K_X264:
		e->sw_fmt = c->pix_fmt = AV_PIX_FMT_YUV420P;
		opt(c, "preset", x264_preset(w, h, fps));
		opt(c, "tune", "zerolatency"); // no lookahead, no B-frames, sliced threads, no VFR delay
		opt(c, "forced-idr", "1");
		opt(c, "x264-params", "scenecut=0:rc-lookahead=0:sync-lookahead=0:bframes=0:ref=1:sliced-threads=1");
		c->thread_count = sw_threads();
		c->thread_type = FF_THREAD_SLICE;
		e->dyn_rate = 1; // x264_encoder_reconfig on bit_rate / vbv change
		break;
	case K_OPENH264:
		e->sw_fmt = c->pix_fmt = AV_PIX_FMT_YUV420P;
		opt(c, "rc_mode", "bitrate");
		opt(c, "allow_skip_frames", "0");
		snprintf(tmp, sizeof tmp, "%d", sw_threads() > 4 ? 4 : sw_threads());
		c->thread_count = atoi(tmp);
		break;
	default:
		e->sw_fmt = c->pix_fmt = AV_PIX_FMT_YUV420P;
		c->thread_count = sw_threads();
		break;
	}
	if (avcodec_open2(c, cd, NULL) < 0) goto fail;
	e->pkt = av_packet_alloc();
	if (e->kind == K_VAAPI) e->hw = av_frame_alloc();
	return 0;
fail:
	enc_close(e);
	return -1;
}

static int render_nodes(char out[][64], int max) {
	const char *env = getenv("WPR_VAAPI_DEVICE");
	if (env && *env) {
		snprintf(out[0], 64, "%s", env);
		return 1;
	}
	int n = 0;
	for (int i = 128; i < 136 && n < max; i++) {
		snprintf(out[n], 64, "/dev/dri/renderD%d", i);
		if (access(out[n], R_OK | W_OK) == 0) n++;
	}
	return n;
}

static const char *kind_label(int k) {
	switch (k) {
	case K_NVENC: return "hardware: NVIDIA NVENC";
	case K_VAAPI: return "hardware: VAAPI";
	case K_QSV: return "hardware: Intel QSV";
	case K_X264: return "software: x264";
	case K_OPENH264: return "software: OpenH264";
	default: return "forced";
	}
}

// Opens the first encoder that works for `codec`. WPR_ENCODER=<ffmpeg encoder name> is tried first.
static int enc_open_best(wenc *e, int codec, int w, int h, int fps, int kbps, int gop, int quiet, char *why,
                         size_t whylen) {
	pthread_once(&g_av_once, av_init_once);
	const char *order[12];
	int n = 0;
	const char *forced = getenv("WPR_ENCODER");
	if (forced && *forced) order[n++] = forced;
	for (int i = 0; k_lists[codec][i] && n < 11; i++)
		if (!forced || strcmp(forced, k_lists[codec][i])) order[n++] = k_lists[codec][i];
	char devs[8][64];
	int ndev = -1;
	for (int i = 0; i < n; i++) {
		int k = kind_of(order[i]);
		int ok = -1;
		if (k == K_VAAPI) {
			if (ndev < 0) ndev = render_nodes(devs, 8);
			for (int d = 0; d < ndev && ok != 0; d++) ok = enc_try(e, order[i], devs[d], codec, w, h, fps, kbps, gop, 0);
		} else if (k == K_NVENC) {
			ok = enc_try(e, order[i], NULL, codec, w, h, fps, kbps, gop, 0);
			if (ok != 0 && codec != WPR_CODEC_AV1) ok = enc_try(e, order[i], NULL, codec, w, h, fps, kbps, gop, 1);
		} else {
			ok = enc_try(e, order[i], NULL, codec, w, h, fps, kbps, gop, 0);
		}
		if (ok == 0) {
			if (!quiet)
				WDBG("encoder %s (%s%s%s) %dx%d@%d %d kbps gop=%s dynamic-bitrate=%d\n", e->name, kind_label(e->kind),
				     e->dev[0] ? " " : "", e->dev, w, h, fps, kbps, gop > 0 ? "fixed" : "on-demand", e->dyn_rate);
			return 0;
		}
		if (!quiet) WDBG("encoder %s unavailable\n", order[i]);
	}
	if (why) snprintf(why, whylen, "no usable %s encoder (libavcodec %s)", codec == 0 ? "H.264" : codec == 1 ? "HEVC" : "AV1",
		                  AV_STRINGIFY(LIBAVCODEC_VERSION));
	return -1;
}

static pthread_mutex_t g_probe_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_probe[3] = {-1, -1, -1};

int wpr_codec_supported(int codec) {
	wprx_init();
	if (codec == WPR_CODEC_H264) return 1; // x264/OpenH264 software fallback
	if (codec < 0 || codec > 2) return 0;
	pthread_mutex_lock(&g_probe_mu);
	if (g_probe[codec] < 0) {
		wenc e;
		g_probe[codec] = enc_open_best(&e, codec, 1280, 720, 60, 8000, 0, 1, NULL, 0) == 0;
		if (g_probe[codec]) {
			WDBG("codec %s: %s\n", codec == 1 ? "HEVC" : "AV1", e.name);
			enc_close(&e);
		}
	}
	int r = g_probe[codec];
	pthread_mutex_unlock(&g_probe_mu);
	return r;
}

// ---------------------------------------------------------------------------
// session

typedef struct vsess {
	struct vsess *next;
	uintptr_t h;
	wpr_video_cfg cfg;
	int fps;
	pthread_t thr;
	pthread_mutex_t mu; // wake-ups
	pthread_cond_t cv;
	int stop_req, kick;
	pthread_mutex_t cbmu; // callbacks vs stop
	int stopped;
	atomic_int want_key;
    atomic_int want_refresh;
    atomic_uint_fast64_t changes;
	atomic_int new_kbps;
	atomic_int new_fps;
	// X
	Display *dpy;
	int scr;
	Window root;
	uint32_t disp_id;
	int cx, cy, cw, ch;
	int use_shm;
	XShmSegmentInfo shm[2];
	XImage *img[2];
	int cur;
	enum AVPixelFormat src_fmt;
	int damage_ok, dmg_ev, dmg_pending, poll_mode, misses;
	Damage damage;
	XserverRegion region;
	int rr_ok, rr_ev, geom_check;
	int xfixes_ok;
	// cursor overlay (show_cursor)
	unsigned long cur_serial;
	int cur_valid, cur_x, cur_y, cur_w, cur_h, cur_hx, cur_hy;
	uint32_t *cur_px;
	size_t cur_cap;
	uint8_t *save;
	size_t save_cap;
	int sv_x, sv_y, sv_w, sv_h;
	// convert + encode
	struct SwsContext *sws;
	int sws_threaded;
 AVFrame *sources[2]; // one header per XShm image, reused until geometry changes
	AVFrame *frame;
	int have_frame;
	wenc enc;
	int ow, oh;
	int64_t t0, last_pts, last_reopen;
	uint8_t *ps;
	int ps_len, ps_cap;
	uint8_t *obuf;
	int obuf_cap;
	// stats (WPR_DEBUG)
	int64_t st_t, st_cap, st_conv, st_enc;
	int st_n, st_grabs;
} vsess;

static pthread_mutex_t g_vmu = PTHREAD_MUTEX_INITIALIZER;
static vsess *g_vids;

static enum AVPixelFormat img_fmt(XImage *im) {
	int lsb = im->byte_order == LSBFirst;
	if (im->bits_per_pixel == 32) {
		if (im->red_mask == 0xff0000 && im->green_mask == 0xff00 && im->blue_mask == 0xff)
			return lsb ? AV_PIX_FMT_BGR0 : AV_PIX_FMT_0RGB;
		if (im->red_mask == 0xff && im->green_mask == 0xff00 && im->blue_mask == 0xff0000)
			return lsb ? AV_PIX_FMT_RGB0 : AV_PIX_FMT_0BGR;
		if (im->red_mask == 0x3ff00000 && im->green_mask == 0xffc00 && im->blue_mask == 0x3ff && lsb)
			return AV_PIX_FMT_X2RGB10LE;
	} else if (im->bits_per_pixel == 16) {
		if (im->red_mask == 0xf800 && im->green_mask == 0x7e0 && im->blue_mask == 0x1f)
			return lsb ? AV_PIX_FMT_RGB565LE : AV_PIX_FMT_RGB565BE;
		if (im->red_mask == 0x7c00 && im->green_mask == 0x3e0 && im->blue_mask == 0x1f)
			return lsb ? AV_PIX_FMT_RGB555LE : AV_PIX_FMT_RGB555BE;
	}
	return AV_PIX_FMT_NONE;
}

static XImage *img_create(vsess *s, int i) {
	Visual *vis = DefaultVisual(s->dpy, s->scr);
	int depth = DefaultDepth(s->dpy, s->scr);
	if (s->use_shm) {
		XShmSegmentInfo *si = &s->shm[i];
		memset(si, 0, sizeof(*si));
		XImage *im = XShmCreateImage(s->dpy, vis, (unsigned)depth, ZPixmap, NULL, si, (unsigned)s->cw, (unsigned)s->ch);
		if (!im) return NULL;
		si->shmid = shmget(IPC_PRIVATE, (size_t)im->bytes_per_line * im->height, IPC_CREAT | 0600);
		if (si->shmid < 0) {
			im->obdata = NULL;
			XDestroyImage(im);
			return NULL;
		}
		si->shmaddr = im->data = shmat(si->shmid, NULL, 0);
		if (si->shmaddr == (char *)-1) {
			shmctl(si->shmid, IPC_RMID, NULL);
			si->shmaddr = NULL;
			im->data = NULL;
			im->obdata = NULL;
			XDestroyImage(im);
			return NULL;
		}
		si->readOnly = False;
		wprx_trap();
		Status ok = XShmAttach(s->dpy, si);
		int err = wprx_untrap(s->dpy, 1);
		shmctl(si->shmid, IPC_RMID, NULL); // freed automatically once both sides detach
		if (!ok || err) {
			shmdt(si->shmaddr);
			si->shmaddr = NULL;
			im->data = NULL;
			im->obdata = NULL;
			XDestroyImage(im);
			return NULL;
		}
		return im;
	}
	XImage *im = XCreateImage(s->dpy, vis, (unsigned)depth, ZPixmap, 0, NULL, (unsigned)s->cw, (unsigned)s->ch, 32, 0);
	if (!im) return NULL;
	im->data = calloc((size_t)im->bytes_per_line, (size_t)im->height);
	if (!im->data) {
		XDestroyImage(im);
		return NULL;
	}
	return im;
}

static void img_destroy(vsess *s, int i) {
	XImage *im = s->img[i];
	if (!im) return;
	if (s->use_shm) {
		if (s->shm[i].shmaddr) {
			XShmDetach(s->dpy, &s->shm[i]);
			XSync(s->dpy, False);
			shmdt(s->shm[i].shmaddr);
			s->shm[i].shmaddr = NULL;
		}
		im->data = NULL;
		im->obdata = NULL;
	}
	XDestroyImage(im);
	s->img[i] = NULL;
}

static XImage *img_other(vsess *s) {
	int o = 1 - s->cur;
	if (!s->img[o]) s->img[o] = img_create(s, o);
	return s->img[o];
}

static int grab_rows(vsess *s, XImage *im, int y0, int y1) {
	if (y1 <= y0) return 0;
	int ok;
	wprx_trap();
	if (s->use_shm) {
		XImage strip = *im; // same segment, offset into it: the server writes only these rows
		strip.height = y1 - y0;
		strip.data = im->data + (size_t)y0 * im->bytes_per_line;
		ok = XShmGetImage(s->dpy, s->root, &strip, s->cx, s->cy + y0, AllPlanes);
	} else {
		ok = XGetSubImage(s->dpy, s->root, s->cx, s->cy + y0, (unsigned)s->cw, (unsigned)(y1 - y0), AllPlanes, ZPixmap, im,
		                  0, y0) != NULL;
	}
	int err = wprx_untrap(s->dpy, 0);
	s->st_grabs++;
	return ok && !err ? 0 : -1;
}

static void sws_drop(vsess *s) {
	av_frame_free(&s->sources[0]);
 av_frame_free(&s->sources[1]);
	if (s->sws) sws_freeContext(s->sws);
	s->sws = NULL;
}

// (Re)reads the display rectangle; recreates the capture images when it changed.
static int geometry_refresh(vsess *s, int force) {
	wpr_display d;
	if (!wprx_find_display(s->dpy, s->disp_id, &d)) return -1;
	if (!force && d.x == s->cx && d.y == s->cy && d.w == s->cw && d.h == s->ch && s->img[0]) return 0;
	if (s->img[0] || s->img[1]) WDBG("display %u geometry %dx%d+%d+%d\n", d.id, d.w, d.h, d.x, d.y);
	img_destroy(s, 0);
	img_destroy(s, 1);
	sws_drop(s);
	s->disp_id = d.id;
	s->cx = d.x;
	s->cy = d.y;
	s->cw = d.w;
	s->ch = d.h;
	s->cur = 0;
	s->img[0] = img_create(s, 0);
	if (!s->img[0] && s->use_shm) {
		WDBG("MIT-SHM unavailable (remote X?), falling back to XGetImage\n");
		s->use_shm = 0;
		s->img[0] = img_create(s, 0);
	}
	if (!s->img[0]) return -1;
	s->src_fmt = img_fmt(s->img[0]);
	return 1;
}

typedef struct {
	int y0, y1;
} band;

static int band_cmp(const void *a, const void *b) { return ((const band *)a)->y0 - ((const band *)b)->y0; }

// Takes the accumulated damage (and clears it); returns merged dirty row bands of the capture rect.
static int damage_bands(vsess *s, band *out, int max) {
	s->dmg_pending = 0;
	if (!s->damage_ok) return 0;
	// Empties the damage object, which re-arms XDamageReportNonEmpty notifications.
	XDamageSubtract(s->dpy, s->damage, None, s->region);
	int n = 0;
	XRectangle bounds;
	XRectangle *r = XFixesFetchRegionAndBounds(s->dpy, s->region, &n, &bounds);
	int nb = 0;
	if (r && n > 0) {
		if (n > max) {
			r[0] = bounds;
			n = 1;
		}
		for (int i = 0; i < n; i++) {
			int x0 = r[i].x, y0 = r[i].y, x1 = r[i].x + r[i].width, y1 = r[i].y + r[i].height;
			if (x1 <= s->cx || x0 >= s->cx + s->cw || y1 <= s->cy || y0 >= s->cy + s->ch) continue;
			if (y0 < s->cy) y0 = s->cy;
			if (y1 > s->cy + s->ch) y1 = s->cy + s->ch;
			out[nb].y0 = y0 - s->cy;
			out[nb].y1 = y1 - s->cy;
			nb++;
		}
	}
	if (r) XFree(r);
	if (nb > 1) {
		qsort(out, (size_t)nb, sizeof(band), band_cmp);
		int m = 0;
		for (int i = 1; i < nb; i++) {
			if (out[i].y0 <= out[m].y1 + 32) { // merge overlapping / nearby bands: fewer round trips
				if (out[i].y1 > out[m].y1) out[m].y1 = out[i].y1;
			} else {
				out[++m] = out[i];
			}
		}
		nb = m + 1;
	}
	return nb;
}

// ---- cursor overlay (only when cfg.show_cursor) ----

static int cursor_poll(vsess *s) {
	if (!s->xfixes_ok) return 0;
	XFixesCursorImage *ci = XFixesGetCursorImage(s->dpy);
	if (!ci) return 0;
	int moved = !s->cur_valid || ci->x != s->cur_x || ci->y != s->cur_y;
	int shape = !s->cur_valid || ci->cursor_serial != s->cur_serial;
	int ox = s->cur_x - s->cur_hx, oy = s->cur_y - s->cur_hy, ow = s->cur_w, oh = s->cur_h;
	if (shape) {
		size_t n = (size_t)ci->width * ci->height;
		if (n > s->cur_cap) {
			uint32_t *p = realloc(s->cur_px, n * 4);
			if (!p) {
				XFree(ci);
				return 0;
			}
			s->cur_px = p;
			s->cur_cap = n;
		}
		for (size_t i = 0; i < n; i++) s->cur_px[i] = (uint32_t)ci->pixels[i];
		s->cur_w = ci->width;
		s->cur_h = ci->height;
		s->cur_hx = ci->xhot;
		s->cur_hy = ci->yhot;
		s->cur_serial = ci->cursor_serial;
	}
	s->cur_x = ci->x;
	s->cur_y = ci->y;
	s->cur_valid = 1;
	XFree(ci);
	if (!moved && !shape) return 0;
	// only matters if the old or the new cursor rectangle touches this display
	int nx = s->cur_x - s->cur_hx, ny = s->cur_y - s->cur_hy;
	int hitN = nx < s->cx + s->cw && nx + s->cur_w > s->cx && ny < s->cy + s->ch && ny + s->cur_h > s->cy;
	int hitO = ox < s->cx + s->cw && ox + ow > s->cx && oy < s->cy + s->ch && oy + oh > s->cy;
	return hitN || hitO;
}

static void cursor_paint(vsess *s, XImage *im) {
	s->sv_w = 0;
	if (!s->cur_valid || im->bits_per_pixel != 32 || s->src_fmt != AV_PIX_FMT_BGR0) return;
	int x0 = s->cur_x - s->cur_hx - s->cx, y0 = s->cur_y - s->cur_hy - s->cy;
	int sx = 0, sy = 0, w = s->cur_w, h = s->cur_h;
	if (x0 < 0) {
		sx = -x0;
		w += x0;
		x0 = 0;
	}
	if (y0 < 0) {
		sy = -y0;
		h += y0;
		y0 = 0;
	}
	if (x0 + w > s->cw) w = s->cw - x0;
	if (y0 + h > s->ch) h = s->ch - y0;
	if (w <= 0 || h <= 0) return;
	size_t need = (size_t)w * h * 4;
	if (need > s->save_cap) {
		uint8_t *p = realloc(s->save, need);
		if (!p) return;
		s->save = p;
		s->save_cap = need;
	}
	s->sv_x = x0;
	s->sv_y = y0;
	s->sv_w = w;
	s->sv_h = h;
	for (int y = 0; y < h; y++) {
		uint8_t *row = (uint8_t *)im->data + (size_t)(y0 + y) * im->bytes_per_line + (size_t)x0 * 4;
		memcpy(s->save + (size_t)y * w * 4, row, (size_t)w * 4);
		const uint32_t *src = s->cur_px + (size_t)(sy + y) * s->cur_w + sx;
		for (int x = 0; x < w; x++) {
			uint32_t p = src[x], a = p >> 24;
			if (!a) continue;
			uint8_t *d = row + x * 4; // B G R X, cursor is premultiplied ARGB
			uint32_t ia = 255 - a;
			d[0] = (uint8_t)((p & 0xff) + (d[0] * ia + 127) / 255);
			d[1] = (uint8_t)(((p >> 8) & 0xff) + (d[1] * ia + 127) / 255);
			d[2] = (uint8_t)(((p >> 16) & 0xff) + (d[2] * ia + 127) / 255);
		}
	}
}

static void cursor_unpaint(vsess *s, XImage *im) {
	if (s->sv_w <= 0) return;
	for (int y = 0; y < s->sv_h; y++)
		memcpy((uint8_t *)im->data + (size_t)(s->sv_y + y) * im->bytes_per_line + (size_t)s->sv_x * 4,
		       s->save + (size_t)y * s->sv_w * 4, (size_t)s->sv_w * 4);
	s->sv_w = 0;
}

// ---- colour conversion ----

static void noop_free(void *opaque, uint8_t *data) {
	(void)opaque;
	(void)data;
}

static int sws_make(vsess *s) {
	int scaled = s->cw != s->ow || s->ch != s->oh;
	int threads = env_int("WPR_SWS_THREADS", 0);
	if (threads <= 0) { // ~one thread per quarter of a 1080p frame, at most half the cores, max 8
		int cap = wprx_ncpu() / 2;
		threads = (s->cw * s->ch + 518399) / 518400;
		if (threads > cap) threads = cap;
		if (threads > 8) threads = 8;
		if (threads < 1) threads = 1;
	}
	struct SwsContext *c = sws_alloc_context();
	if (!c) return -1;
	av_opt_set_int(c, "srcw", s->cw, 0);
	av_opt_set_int(c, "srch", s->ch, 0);
	av_opt_set_int(c, "src_format", s->src_fmt, 0);
	av_opt_set_int(c, "dstw", s->ow, 0);
	av_opt_set_int(c, "dsth", s->oh, 0);
	av_opt_set_int(c, "dst_format", s->enc.sw_fmt, 0);
	// Shrinking: area averaging keeps text crisp (bilinear aliases thin strokes);
	// enlarging: bicubic. Unscaled frames only convert colour.
	int down = s->ow < s->cw || s->oh < s->ch;
	av_opt_set_int(c, "sws_flags", scaled ? (down ? SWS_AREA : SWS_BICUBIC) : SWS_POINT, 0);
	av_opt_set_int(c, "src_range", 1, 0);
	av_opt_set_int(c, "dst_range", 0, 0);
#if LIBSWSCALE_VERSION_MAJOR >= 6
	s->sws_threaded = threads > 1 && av_opt_set_int(c, "threads", threads, 0) >= 0;
#else
	s->sws_threaded = 0; // FFmpeg < 5 (e.g. Ubuntu 22.04): no sws_scale_frame / sliced scaling
	(void)threads;
#endif
	if (sws_init_context(c, NULL, NULL) < 0) {
		sws_freeContext(c);
		return -1;
	}
	const int *coef = sws_getCoefficients(SWS_CS_ITU709);
	sws_setColorspaceDetails(c, coef, 1, coef, 0, 0, 1 << 16, 1 << 16);
	s->sws = c;
	WDBG("convert %s %dx%d -> %s %dx%d (%s, %d threads)\n", av_get_pix_fmt_name(s->src_fmt), s->cw, s->ch,
	     av_get_pix_fmt_name(s->enc.sw_fmt), s->ow, s->oh, scaled ? (s->ow < s->cw || s->oh < s->ch ? "area" : "bicubic") : "unscaled", s->sws_threaded ? threads : 1);
	return 0;
}

static int convert(vsess *s) {
	XImage *im = s->img[s->cur];
	if (!s->sws && sws_make(s) < 0) return -1;
	if (av_frame_make_writable(s->frame) < 0) return -1;
	if (s->cfg.show_cursor) cursor_paint(s, im);
	int rc;
	if (s->sws_threaded) {
		AVFrame *src = s->sources[s->cur];
        if (!src) {
        src = av_frame_alloc();
		if (!src) { if (s->cfg.show_cursor) cursor_unpaint(s, im); return -1; }
		src->format = s->src_fmt;
		src->width = s->cw;
		src->height = s->ch;
		src->data[0] = (uint8_t *)im->data;
		src->linesize[0] = im->bytes_per_line;
		src->buf[0] = av_buffer_create((uint8_t *)im->data, (size_t)im->bytes_per_line * im->height, noop_free, NULL, 0);
		src->color_range = AVCOL_RANGE_JPEG;
            s->sources[s->cur] = src;
        }
#if LIBSWSCALE_VERSION_MAJOR >= 6
		rc = src->buf[0] ? sws_scale_frame(s->sws, s->frame, src) : -1;
#else
		rc = -1;
#endif
		if (!src->buf[0]) av_frame_free(&s->sources[s->cur]);
	} else {
		const uint8_t *sp[4] = {(const uint8_t *)im->data, NULL, NULL, NULL};
		const int ss[4] = {im->bytes_per_line, 0, 0, 0};
		rc = sws_scale(s->sws, sp, ss, 0, s->ch, s->frame->data, s->frame->linesize) > 0 ? 0 : -1;
	}
	if (s->cfg.show_cursor) cursor_unpaint(s, im);
	if (rc < 0) return -1;
	s->have_frame = 1;
	return 0;
}

// ---- bitstream ----

static int find_sc(const uint8_t *p, int n, int from) { // index just past the next 00 00 01, or -1
	for (int i = from; i + 3 <= n; i++) {
		if (p[i + 2] > 1) {
			i += 2;
			continue;
		}
		if (p[i] == 0 && p[i + 1] == 0 && p[i + 2] == 1) return i + 3;
	}
	return -1;
}

static int is_ps(const uint8_t *nal, int hevc, int *sps) {
	if (hevc) {
		int t = (nal[0] >> 1) & 0x3f;
		*sps = t == 33;
		return t >= 32 && t <= 34;
	}
	int t = nal[0] & 0x1f;
	*sps = t == 7;
	return t == 7 || t == 8;
}

// Makes sure every keyframe carries its parameter sets (they normally do, since the
// encoders run without GLOBAL_HEADER; this is a safety net for drivers that don't).
static int scan_ps(vsess *s, const uint8_t *p, int n, int collect) {
	int hevc = s->cfg.codec == WPR_CODEC_HEVC, has_sps = 0;
	if (collect) s->ps_len = 0;
	for (int pos = find_sc(p, n, 0); pos >= 0 && pos < n;) {
		int nx = find_sc(p, n, pos);
		int end = nx < 0 ? n : nx - 3;
		while (end > pos && p[end - 1] == 0) end--; // drop the leading zero of a 4-byte start code
		int sps = 0;
		if (end > pos && is_ps(p + pos, hevc, &sps)) {
			has_sps |= sps;
			if (collect) {
				int need = s->ps_len + 4 + (end - pos);
				if (need > s->ps_cap) {
					uint8_t *q = realloc(s->ps, (size_t)need * 2);
					if (!q) return has_sps;
					s->ps = q;
					s->ps_cap = need * 2;
				}
				memcpy(s->ps + s->ps_len, "\0\0\0\1", 4);
				memcpy(s->ps + s->ps_len + 4, p + pos, (size_t)(end - pos));
				s->ps_len += 4 + (end - pos);
			}
		}
		if (nx < 0) break;
		pos = nx;
	}
	return has_sps;
}

static void ensure_ps(vsess *s, const uint8_t **data, int *len) {
	const uint8_t *p = *data;
	int n = *len;
	if (scan_ps(s, p, n, 0)) {
		scan_ps(s, p, n, 1); // remember the current parameter sets
		return;
	}
	if (s->ps_len == 0) return;
	int need = s->ps_len + n;
	if (need > s->obuf_cap) {
		uint8_t *q = realloc(s->obuf, (size_t)need * 2);
		if (!q) return;
		s->obuf = q;
		s->obuf_cap = need * 2;
	}
	memcpy(s->obuf, s->ps, (size_t)s->ps_len);
	memcpy(s->obuf + s->ps_len, p, (size_t)n);
	*data = s->obuf;
	*len = need;
}

static void deliver(vsess *s, AVPacket *pkt, int64_t t_enc, int64_t cap_us) {
	int key = (pkt->flags & AV_PKT_FLAG_KEY) != 0;
	const uint8_t *data = pkt->data;
	int len = pkt->size;
	if (len <= 0) return;
	if (key && s->cfg.codec != WPR_CODEC_AV1) ensure_ps(s, &data, &len);
	int64_t now = wpr_now_us();
	int32_t enc_us = (int32_t)(now - t_enc);
	s->st_enc += enc_us;
	pthread_mutex_lock(&s->cbmu);
	if (!s->stopped) wprOnVideo(s->h, (uint8_t *)data, len, key, cap_us, enc_us);
	pthread_mutex_unlock(&s->cbmu);
}

static void apply_bitrate(vsess *s) {
	int kbps = atomic_load(&s->new_kbps);
	if (kbps <= 0 || kbps == s->enc.kbps) {
		if (kbps > 0) atomic_store(&s->new_kbps, 0);
		return;
	}
	if (s->enc.dyn_rate) {
		atomic_store(&s->new_kbps, 0);
		rate_apply(s->enc.ctx, kbps, s->fps);
		WDBG("bitrate %d -> %d kbps (live)\n", s->enc.kbps, kbps);
		s->enc.kbps = kbps;
		return;
	}
	// Encoders without live rate control: reopen (costs an IDR), at most every 3 s and
	// only for changes of 20% or more; smaller wiggles are absorbed by the next big one.
	int64_t now = wpr_now_us();
	int diff = abs(kbps - s->enc.kbps);
	if (now - s->last_reopen < 3000000 || diff * 5 < s->enc.kbps) return;
	wenc ne;
	if (enc_try(&ne, s->enc.name, s->enc.dev[0] ? s->enc.dev : NULL, s->enc.codec, s->enc.w, s->enc.h, s->enc.fps, kbps,
	            s->enc.gop, 0) == 0) {
		WDBG("bitrate %d -> %d kbps (encoder reopened)\n", s->enc.kbps, kbps);
		enc_close(&s->enc);
		s->enc = ne;
		atomic_store(&s->want_key, 1);
	}
	atomic_store(&s->new_kbps, 0);
	s->last_reopen = now;
}

static void encode(vsess *s, int64_t cap_us) {
	apply_bitrate(s);
	wenc *e = &s->enc;
	AVFrame *f = s->frame;
	int key = atomic_exchange(&s->want_key, 0);
	int64_t pts = wpr_now_us() - s->t0;
	if (pts <= s->last_pts) pts = s->last_pts + 1;
	s->last_pts = pts;
	f->pts = pts;
	f->pict_type = key ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
	int64_t t_enc = wpr_now_us();
	AVFrame *in = f;
	if (e->kind == K_VAAPI) {
		av_frame_unref(e->hw);
		if (av_hwframe_get_buffer(e->hwfr, e->hw, 0) < 0 || av_hwframe_transfer_data(e->hw, f, 0) < 0) {
			if (key) atomic_store(&s->want_key, 1);
			return;
		}
		av_frame_copy_props(e->hw, f);
		in = e->hw;
	}
	int r = avcodec_send_frame(e->ctx, in);
	if (r < 0) {
		WDBG("encode failed: %s\n", av_err2str(r));
		if (key) atomic_store(&s->want_key, 1);
		return;
	}
	while (avcodec_receive_packet(e->ctx, e->pkt) == 0) {
		deliver(s, e->pkt, t_enc, cap_us);
		av_packet_unref(e->pkt);
	}
}

static void stats(vsess *s, int64_t now) {
	if (!wprx_dbg) return;
	if (!s->st_t) s->st_t = now;
	if (now - s->st_t < 5000000) return;
	double sec = (now - s->st_t) / 1e6;
	if (s->st_n)
		fprintf(stderr, "wpr: video %.1f fps, avg grab %.2f ms (%d grabs), convert %.2f ms, encode %.2f ms%s\n", s->st_n / sec,
		        s->st_cap / 1000.0 / s->st_n, s->st_grabs, s->st_conv / 1000.0 / s->st_n, s->st_enc / 1000.0 / s->st_n,
		        s->poll_mode ? " [polling]" : "");
	s->st_t = now;
	s->st_n = s->st_grabs = 0;
	s->st_cap = s->st_conv = s->st_enc = 0;
}

// Reads queued X events. A damage notification only says "the region became non-empty":
// it stays pending until damage_bands() takes (and clears) the region, otherwise no
// further notifications would ever arrive.
static void drain(vsess *s) {
	while (XPending(s->dpy)) {
		XEvent ev;
		XNextEvent(s->dpy, &ev);
		if (s->damage_ok && ev.type == s->dmg_ev + XDamageNotify) {
			s->dmg_pending = 1;
		} else if (s->rr_ok && (ev.type == s->rr_ev + RRScreenChangeNotify || ev.type == s->rr_ev + RRNotify)) {
			if (ev.type == s->rr_ev + RRScreenChangeNotify) XRRUpdateConfiguration(&ev);
			s->geom_check = 1;
		}
	}
}

static void damage_discard(vsess *s) { // a full grab is about to cover everything
	band b[64];
	if (s->dmg_pending) damage_bands(s, b, 64);
}

static int band_covers(const band *b, int nb, int y) {
	for (int i = 0; i < nb; i++)
		if (y >= b[i].y0 && y < b[i].y1) return 1;
	return 0;
}

// Full grab compared against the incrementally maintained frame. Differences that no
// damage event explains mean XDamage is blind to some drawing: switch to polling.
static int verify(vsess *s) {
	XImage *o = img_other(s), *c = s->img[s->cur];
	if (!o) return 0;
	if (grab_rows(s, o, 0, s->ch) < 0) {
		s->geom_check = 1;
		return 0;
	}
	size_t bpl = (size_t)c->bytes_per_line, rb = (size_t)s->cw * (size_t)(c->bits_per_pixel / 8);
	int first = -1, last = -1;
	for (int y = 0; y < s->ch; y++)
		if (memcmp(c->data + y * bpl, o->data + y * bpl, rb)) {
			if (first < 0) first = y;
			last = y;
		}
	if (first < 0) {
		s->misses = 0;
		return 0;
	}
	XSync(s->dpy, False);
	drain(s);
	int covered = 0;
	if (s->dmg_pending) {
		band b[64];
		int nb = damage_bands(s, b, 64);
		covered = band_covers(b, nb, first) && band_covers(b, nb, last);
	}
	s->cur = 1 - s->cur; // the full grab is the freshest frame
	if (covered) {
		s->misses = 0;
	} else if (++s->misses >= 2) {
		s->poll_mode = 1;
		XDamageDestroy(s->dpy, s->damage);
		XFixesDestroyRegion(s->dpy, s->region);
		s->damage_ok = s->dmg_pending = 0;
		WDBG("XDamage misses screen updates here; switching to polling capture\n");
	}
	return 1;
}

static void *video_thread(void *arg) {
	vsess *s = arg;
	prctl(PR_SET_NAME, "wpr-video", 0, 0, 0);
	int64_t period = 1000000 / s->fps;
	int64_t next = wpr_now_us(), last_verify = next;
	int need_full = 1, pending_pixels = 0, pending_encode = 0;
	for (;;) {
		pthread_mutex_lock(&s->mu);
		while (!s->stop_req && !s->kick) {
			int64_t now = wpr_now_us();
			if (now >= next) break;
			struct timespec ts = {.tv_sec = next / 1000000, .tv_nsec = (next % 1000000) * 1000};
			pthread_cond_timedwait(&s->cv, &s->mu, &ts);
		}
		int stop = s->stop_req;
		s->kick = 0;
		pthread_mutex_unlock(&s->mu);
		if (stop) break;
		int nfps = atomic_exchange(&s->new_fps, 0);
		if (nfps > 0 && nfps != s->fps) {
			s->fps = nfps;
			period = 1000000 / s->fps;
			s->enc.fps = s->fps;
			if (s->enc.ctx && s->enc.dyn_rate) {
				s->enc.ctx->framerate = (AVRational){s->fps, 1};
				rate_apply(s->enc.ctx, s->enc.kbps, s->fps);
			}
		}
		int64_t now = wpr_now_us();
		int tick = now >= next;
		if (tick) {
			next += period;
			if (next <= now) next = now + period; // running late: drop ticks, never burst
		}
		drain(s);
		if (s->geom_check) {
			s->geom_check = 0;
			int g = geometry_refresh(s, 0);
			if (g < 0) {
				usleep(100000);
				s->geom_check = 1;
				continue;
			}
			if (g > 0) need_full = 1;
		}
		int dirty = 0, failed = 0;
		int64_t cap_us = wpr_now_us(), t_grab = cap_us;
		int cursor_dirty = s->cfg.show_cursor && tick ? cursor_poll(s) : 0;
		if (need_full) {
			damage_discard(s);
			failed = grab_rows(s, s->img[s->cur], 0, s->ch) < 0;
			dirty = !failed;
			if (!failed) need_full = 0;
		} else if (tick && s->poll_mode) {
			damage_discard(s);
			XImage *o = img_other(s), *c = s->img[s->cur];
			if (o && grab_rows(s, o, 0, s->ch) == 0) {
				if (memcmp(o->data, c->data, (size_t)c->bytes_per_line * c->height)) {
					s->cur = 1 - s->cur;
					dirty = 1;
				}
			} else {
				failed = 1;
			}
		} else if (tick) {
			band b[64];
			int nb = s->dmg_pending ? damage_bands(s, b, 64) : 0;
            // Each grab crosses the X server. For fragmented motion, fetch the
            // enclosing rows once instead of serializing many round trips.
            if (nb > 4) { b[0].y1 = b[nb - 1].y1; nb = 1; }
            for (int i = 0; i < nb && !failed; i++) failed = grab_rows(s, s->img[s->cur], b[i].y0, b[i].y1) < 0;
			if (nb > 0 && !failed) dirty = 1;
			if (!failed && now - last_verify > 2000000) { // cheap insurance against blind XDamage
				last_verify = now;
				dirty |= verify(s);
			}
		}
		if (failed) { // display unplugged / resized under us
			s->geom_check = 1;
			continue;
		}
        int refine = atomic_exchange(&s->want_refresh,0);
        if(dirty || cursor_dirty) {
            atomic_fetch_add(&s->changes,1);
            pending_pixels=1;
            pending_encode=1;
        }
        if ((atomic_load(&s->want_key) || refine) && s->have_frame) pending_encode=1;
        int ready=0;
        if(pending_encode) {
            pthread_mutex_lock(&s->cbmu);
            if(!s->stopped) ready=wprVideoReady(s->h);
            pthread_mutex_unlock(&s->cbmu);
        }
        if (!ready) {stats(s,now);continue;}
        int64_t t_conv=wpr_now_us();
        if (pending_pixels || !s->have_frame) {
            if(convert(s)<0)continue;
            pending_pixels=0;
        }
        pending_encode=0;
		int64_t t_enc = wpr_now_us();
		s->st_cap += t_conv - t_grab;
		s->st_conv += t_enc - t_conv;
		s->st_n++;
		encode(s, cap_us);
		stats(s, wpr_now_us());
	}
	return NULL;
}

static void vsess_free(vsess *s) {
	enc_close(&s->enc);
	av_frame_free(&s->frame);
	sws_drop(s);
	if (s->dpy) {
		img_destroy(s, 0);
		img_destroy(s, 1);
		if (s->damage_ok) {
			XDamageDestroy(s->dpy, s->damage);
			XFixesDestroyRegion(s->dpy, s->region);
		}
		XCloseDisplay(s->dpy);
	}
	free(s->cur_px);
	free(s->save);
	free(s->ps);
	free(s->obuf);
	pthread_mutex_destroy(&s->mu);
	pthread_mutex_destroy(&s->cbmu);
	pthread_cond_destroy(&s->cv);
	free(s);
}

static void set_err(char *err, int errlen, const char *msg) {
	if (err && errlen > 0) snprintf(err, (size_t)errlen, "%s", msg);
}

int64_t wpr_video_start(const wpr_video_cfg *cfg, uintptr_t h, char *err, int errlen) {
	wprx_init();
	pthread_once(&g_av_once, av_init_once);
	if (!cfg) {
		set_err(err, errlen, "no config");
		return 0;
	}
	vsess *s = calloc(1, sizeof(*s));
	if (!s) {
		set_err(err, errlen, "out of memory");
		return 0;
	}
	s->h = h;
	s->cfg = *cfg;
	s->fps = cfg->fps > 0 ? (cfg->fps > 240 ? 240 : cfg->fps) : 60;
	pthread_mutex_init(&s->mu, NULL);
	pthread_mutex_init(&s->cbmu, NULL);
	pthread_condattr_t ca;
	pthread_condattr_init(&ca);
	pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
	pthread_cond_init(&s->cv, &ca);
	pthread_condattr_destroy(&ca);
	atomic_store(&s->want_key, 1);
	if (s->cfg.codec < 0 || s->cfg.codec > 2) s->cfg.codec = WPR_CODEC_H264;

	s->dpy = wprx_open();
	if (!s->dpy) {
		set_err(err, errlen, "cannot open the X display (DISPLAY unset or X not running; Wayland-only sessions are not supported yet)");
		vsess_free(s);
		return 0;
	}
	if (wprx_is_wayland()) {
		// The XWayland root only contains X clients (the desktop itself is black), so a
		// stream would look broken. WPR_FORCE_X11=1 overrides (e.g. X-only kiosk apps).
		set_err(err, errlen,
		        "Wayland session: screen capture needs an Xorg session (choose \"GNOME on Xorg\" / \"Plasma (X11)\" at "
		        "login); set WPR_FORCE_X11=1 to capture XWayland windows only");
		vsess_free(s);
		return 0;
	}
	s->scr = DefaultScreen(s->dpy);
	s->root = RootWindow(s->dpy, s->scr);
	int maj, min, ev, er;
	Bool pix;
	s->use_shm = !getenv("WPR_NO_SHM") && XShmQueryVersion(s->dpy, &maj, &min, &pix);
	s->disp_id = cfg->display_id;
	if (geometry_refresh(s, 1) < 0) {
		set_err(err, errlen, "cannot create the capture image");
		vsess_free(s);
		return 0;
	}
	if (s->src_fmt == AV_PIX_FMT_NONE) {
		char m[128];
		snprintf(m, sizeof m, "unsupported X visual (depth %d, %d bpp)", s->img[0]->depth, s->img[0]->bits_per_pixel);
		set_err(err, errlen, m);
		vsess_free(s);
		return 0;
	}
	s->xfixes_ok = XFixesQueryExtension(s->dpy, &ev, &er);
	if (s->xfixes_ok) XFixesQueryVersion(s->dpy, &maj, &min);
	if (s->xfixes_ok && !getenv("WPR_NO_DAMAGE") && XDamageQueryExtension(s->dpy, &s->dmg_ev, &er)) {
		XDamageQueryVersion(s->dpy, &maj, &min);
		s->damage = XDamageCreate(s->dpy, s->root, XDamageReportNonEmpty);
		s->region = XFixesCreateRegion(s->dpy, NULL, 0);
		s->damage_ok = 1;
	} else {
		s->poll_mode = 1;
	}
	if (XRRQueryExtension(s->dpy, &s->rr_ev, &er)) {
		XRRSelectInput(s->dpy, s->root, RRScreenChangeNotifyMask | RRCrtcChangeNotifyMask | RROutputChangeNotifyMask);
		s->rr_ok = 1;
	}
	XSync(s->dpy, False);

	s->ow = (cfg->width > 0 ? cfg->width : s->cw) & ~1;
	s->oh = (cfg->height > 0 ? cfg->height : s->ch) & ~1;
	if (s->ow < 16 || s->oh < 16) {
		set_err(err, errlen, "video size too small");
		vsess_free(s);
		return 0;
	}
	int kbps = cfg->bitrate_kbps > 0 ? cfg->bitrate_kbps : 8000;
	char why[160];
	if (enc_open_best(&s->enc, s->cfg.codec, s->ow, s->oh, s->fps, kbps, cfg->gop, 0, why, sizeof why) < 0) {
		set_err(err, errlen, why);
		vsess_free(s);
		return 0;
	}
	s->frame = av_frame_alloc();
	s->frame->format = s->enc.sw_fmt;
	s->frame->width = s->ow;
	s->frame->height = s->oh;
	s->frame->color_range = AVCOL_RANGE_MPEG;
	s->frame->colorspace = AVCOL_SPC_BT709;
	s->frame->color_primaries = AVCOL_PRI_BT709;
	s->frame->color_trc = AVCOL_TRC_BT709;
	if (av_frame_get_buffer(s->frame, 0) < 0) {
		set_err(err, errlen, "out of memory");
		vsess_free(s);
		return 0;
	}
	WDBG("capture display %u %dx%d+%d+%d via %s, %s, cursor %s, %d fps\n", s->disp_id, s->cw, s->ch, s->cx, s->cy,
	     s->use_shm ? "XShm" : "XGetImage", s->poll_mode ? "polling" : "XDamage", cfg->show_cursor ? "composited" : "off",
	     s->fps);
	s->t0 = wpr_now_us();
	s->last_pts = -1;
	s->last_reopen = s->t0;
	if (pthread_create(&s->thr, NULL, video_thread, s) != 0) {
		set_err(err, errlen, "cannot start the capture thread");
		vsess_free(s);
		return 0;
	}
	pthread_mutex_lock(&g_vmu);
	s->next = g_vids;
	g_vids = s;
	pthread_mutex_unlock(&g_vmu);
	return (int64_t)(uintptr_t)s;
}

static vsess *vfind(int64_t id) { // call with g_vmu held
	for (vsess *s = g_vids; s; s = s->next)
		if ((int64_t)(uintptr_t)s == id) return s;
	return NULL;
}

static void request_picture(int64_t id, int key) {
	pthread_mutex_lock(&g_vmu);
	vsess *s = vfind(id);
	if (s) {
        if(key) atomic_store(&s->want_key,1);
        else atomic_store(&s->want_refresh,1);
		pthread_mutex_lock(&s->mu);
		s->kick = 1; // wake the capture thread now: re-encode the last frame as an IDR
		pthread_cond_signal(&s->cv);
		pthread_mutex_unlock(&s->mu);
	}
	pthread_mutex_unlock(&g_vmu);
}

uint64_t wpr_video_change_seq(int64_t id) {
    pthread_mutex_lock(&g_vmu);
    vsess *s=vfind(id);
    uint64_t seq=s?atomic_load(&s->changes):0;
    pthread_mutex_unlock(&g_vmu);return seq;
}

void wpr_video_refresh(int64_t id) { request_picture(id,0); }
void wpr_video_keyframe(int64_t id) { request_picture(id,1); }

void wpr_video_bitrate(int64_t id, int32_t kbps) {
	if (kbps <= 0) return;
	pthread_mutex_lock(&g_vmu);
	vsess *s = vfind(id);
	if (s) atomic_store(&s->new_kbps, kbps); // applied by the capture thread before the next frame
	pthread_mutex_unlock(&g_vmu);
}

void wpr_video_fps(int64_t id, int32_t fps) {
	if (fps <= 0) return;
	if (fps > 240) fps = 240;
	pthread_mutex_lock(&g_vmu);
	vsess *s = vfind(id);
	if (s) {
		atomic_store(&s->new_fps, fps);
		pthread_mutex_lock(&s->mu);
		s->kick = 1;
		pthread_cond_signal(&s->cv);
		pthread_mutex_unlock(&s->mu);
	}
	pthread_mutex_unlock(&g_vmu);
}

void wpr_video_stop(int64_t id) {
	pthread_mutex_lock(&g_vmu);
	vsess *s = vfind(id), **pp;
	if (s) {
		for (pp = &g_vids; *pp != s; pp = &(*pp)->next) {
		}
		*pp = s->next;
	}
	pthread_mutex_unlock(&g_vmu);
	if (!s) return;
	pthread_mutex_lock(&s->cbmu);
	s->stopped = 1; // from here on no wprOnVideo can start
	pthread_mutex_unlock(&s->cbmu);
	pthread_mutex_lock(&s->mu);
	s->stop_req = 1;
	pthread_cond_signal(&s->cv);
	pthread_mutex_unlock(&s->mu);
	if (pthread_equal(pthread_self(), s->thr)) { // stop() from inside the callback: leak rather than deadlock
		pthread_detach(s->thr);
		return;
	}
	pthread_join(s->thr, NULL);
	vsess_free(s);
}
