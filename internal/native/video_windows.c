// video_windows.c — capture + encode for native.h on Windows.
//
// Pipeline (all on the GPU of the adapter that owns the output):
//
//   DXGI Desktop Duplication ──CopyResource──▶ desk (BGRA)
//        │ pointer shape/pos                     │ (+ cursor quad, if show_cursor) ─▶ comp
//        ▼                                       ▼
//   ID3D11VideoProcessor: BGRA → NV12, scale/letterbox, rotate  ─▶ NV12 ring texture
//        ▼
//   Media Foundation hardware encoder MFT (async, D3D11-aware, low-latency, no B-frames)
//        ▼
//   Annex-B with SPS/PPS(/VPS) on every IDR ─▶ wprOnVideo
//
// One high-priority capture thread owns duplication, conversion and ProcessInput;
// async MFT events (NeedInput/HaveOutput) are handled on a second thread so encoded
// frames are delivered the moment the encoder finishes, not on the next capture tick.
// Fallback when no usable hardware MFT exists: Microsoft's software H.264 MFT fed
// with NV12 read back from the GPU (or converted on the CPU if there is no video
// processor at all).
#include "wpr_windows.h"
#include "wpr_hdr_windows.h"
#include <dxgi1_6.h>

#include <codecapi.h>
#include <d3d11_1.h>
#include <d3d11_4.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <strmif.h>

// ---------------------------------------------------------------------------
// GUIDs that mingw declares extern-only (or C++-only)

static const GUID WPR_GUID_NULL = WPR_GUID(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
static const GUID WPR_IID_ICodecAPI = WPR_GUID(0x901db4c7, 0x31ce, 0x41a2, 0x85, 0xdc, 0x8f, 0xa0, 0xbf, 0x41, 0xb8, 0xda);
static const GUID WPR_MFT_ENUM_ADAPTER_LUID = WPR_GUID(0x1d39518c, 0xe220, 0x4da8, 0xa0, 0x7f, 0xba, 0x17, 0x25, 0x52, 0xd6, 0xb1);
static const GUID WPR_CAPI_LowLatency = WPR_GUID(STATIC_CODECAPI_AVLowLatencyMode);
static const GUID WPR_CAPI_ForceKeyFrame = WPR_GUID(STATIC_CODECAPI_AVEncVideoForceKeyFrame);
static const GUID WPR_CAPI_MeanBitRate = WPR_GUID(STATIC_CODECAPI_AVEncCommonMeanBitRate);
static const GUID WPR_CAPI_MaxBitRate = WPR_GUID(STATIC_CODECAPI_AVEncCommonMaxBitRate);
static const GUID WPR_CAPI_RateControlMode = WPR_GUID(STATIC_CODECAPI_AVEncCommonRateControlMode);
static const GUID WPR_CAPI_GOPSize = WPR_GUID(STATIC_CODECAPI_AVEncMPVGOPSize);
static const GUID WPR_CAPI_BFrames = WPR_GUID(STATIC_CODECAPI_AVEncMPVDefaultBPictureCount);
static const GUID WPR_CAPI_QualityVsSpeed = WPR_GUID(STATIC_CODECAPI_AVEncCommonQualityVsSpeed);
static const GUID WPR_CAPI_CABAC = WPR_GUID(STATIC_CODECAPI_AVEncH264CABACEnable);
static const GUID WPR_CAPI_BufferSize = WPR_GUID(STATIC_CODECAPI_AVEncCommonBufferSize);
static const GUID WPR_CAPI_MaxNumRefFrame = WPR_GUID(STATIC_CODECAPI_AVEncVideoMaxNumRefFrame);

#define RING 4  // NV12 textures cycling through the hardware encoder (bounded low-latency depth)
#define MAXQ 32 // in-flight frame metadata

typedef HRESULT(WINAPI *pfn_D3DCompile)(LPCVOID, SIZE_T, LPCSTR, const D3D_SHADER_MACRO *, ID3DInclude *, LPCSTR, LPCSTR, UINT, UINT,
                                        ID3DBlob **, ID3DBlob **);
typedef LONG(APIENTRY *pfn_D3DKMTSetProcessSchedulingPriorityClass)(HANDLE, int);

typedef struct {
	int64_t ts;        // MF sample time (100 ns)
	int64_t cap_us;    // capture timestamp (wpr_now_us clock)
	int64_t submit_us; // ProcessInput time
} frame_meta;

typedef struct {
	int ok, failed;
	ID3D11VertexShader *vs;
	ID3D11PixelShader *ps;
	ID3D11Buffer *cb;
	ID3D11SamplerState *smp;
	ID3D11BlendState *bs_alpha, *bs_and, *bs_xor;
	ID3D11RasterizerState *rs;
	ID3D11Texture2D *tex[2];
	ID3D11ShaderResourceView *srv[2]; // [0] premultiplied colour or AND mask, [1] XOR mask
	int type;                         // 0 none, 1 colour, 2 and/xor
	int w, h;                         // shape size (desktop orientation)
	int x, y, visible;                // top-left relative to the output (desktop orientation)
} cursor_gpu;

typedef struct {
	uintptr_t handle;
	wpr_video_cfg cfg;
	int hevc, fps, kbps;
	int64_t frame_dur;

	HANDLE thread, ready;
	int init_ok;
	char err[256];
	volatile LONG stop;
	volatile LONG want_key;
	volatile LONG want_refresh;
	volatile LONG64 changes;
	volatile LONG64 key_req_us;
	volatile LONG new_kbps;
	volatile LONG new_fps;
	volatile LONG key_wait_frames;
	SRWLOCK cb_lock;
	int dead;
	int lost; // device lost / fatal: rebuild the whole pipeline

	// target output
	WCHAR dev_name[32];
	int out_w, out_h; // desktop-orientation size of the output (pixels)

	// D3D
	IDXGIAdapter1 *adapter;
	LUID luid;
	ID3D11Device *dev;
	ID3D11DeviceContext *ctx;
	D3D_FEATURE_LEVEL fl;
	IDXGIOutputDuplication *dupl;
	int held; // a duplication frame is acquired
	DXGI_MODE_ROTATION rot;
	ID3D11Texture2D *desk, *comp;
	ID3D11RenderTargetView *comp_rtv;
	int sw, sh; // duplication surface size (unrotated)
    DXGI_FORMAT dfmt, capture_fmt;
    wpr_hdr_pass *hdr;
    DISPLAYCONFIG_SDR_WHITE_LEVEL white_info;
    float white_scale;
    int64_t next_white_poll;
    int force_bgra;
    volatile LONG color_mode;
	int have_desk;
	uint8_t *ptr_buf;
	UINT ptr_cap;
	cursor_gpu cur;

	// video processor
	int has_vp;
	ID3D11VideoDevice *vdev;
	ID3D11VideoContext *vctx;
	ID3D11VideoProcessorEnumerator *vpe;
	ID3D11VideoProcessor *vp;
	ID3D11VideoProcessorInputView *vin_desk, *vin_comp;
	ID3D11Texture2D *nv12[RING];
	ID3D11VideoProcessorOutputView *vout[RING];
	int nring, ring_i;
	int vp_w, vp_h;
	DXGI_FORMAT vp_fmt;
	DXGI_MODE_ROTATION vp_rot;
	ID3D11Texture2D *stage; // CPU path readback (NV12 if VP, else BGRA)
	int stage_nv12;

	// encoder
	int enc_w, enc_h;
	IMFActivate *act;
	IMFTransform *mft;
	ICodecAPI *api;
	IMFMediaEventGenerator *gen;
	IMFDXGIDeviceManager *mgr;
	UINT mgr_token;
	int async, hw_input, provides, vbr;
	DWORD in_id, out_id;
	IMFSample *out_sample;
	DWORD out_cap;
	volatile LONG need_input;
	HANDLE ev_thread;
	volatile LONG ev_stop;
	int force_failed;
	int64_t last_ts;
	CRITICAL_SECTION qlock;
	frame_meta q[MAXQ];
	int qn;

	// output assembly (used by exactly one thread at a time: event thread or capture thread)
	uint8_t *obuf, *tbuf;
	size_t ocap, tcap;
	uint8_t ps[1024];
	size_t ps_len;
	struct nal {
		size_t off, len;
		int type;
	} * nals;
	int nalcap;

	// stats (debug)
	int64_t st_t0, st_enc_sum;
	int st_frames, st_keys;
} video;

static wpr_registry g_vreg = {SRWLOCK_INIT, {0}, {0}};

#define SAFE_RELEASE(p, T)        \
	do {                          \
		if (p) {                  \
			T##_Release(p);       \
			(p) = NULL;           \
		}                         \
	} while (0)

static int dxgi_fatal(HRESULT hr) {
	return hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET || hr == DXGI_ERROR_DEVICE_HUNG ||
	       hr == DXGI_ERROR_DRIVER_INTERNAL_ERROR;
}

static int env_int(const char *name, int def) {
	const char *s = getenv(name);
	return (s && *s) ? atoi(s) : def;
}

// ---------------------------------------------------------------------------
// frame metadata FIFO (capture timestamps travel alongside the MF sample time)

static void meta_push(video *v, int64_t ts, int64_t cap, int64_t sub) {
	EnterCriticalSection(&v->qlock);
	if (v->qn == MAXQ) {
		memmove(v->q, v->q + 1, (MAXQ - 1) * sizeof(frame_meta));
		v->qn--;
	}
	v->q[v->qn].ts = ts;
	v->q[v->qn].cap_us = cap;
	v->q[v->qn].submit_us = sub;
	v->qn++;
	LeaveCriticalSection(&v->qlock);
}

static void meta_pop(video *v, int64_t ts, frame_meta *out) {
	EnterCriticalSection(&v->qlock);
	int idx = -1;
	for (int i = 0; i < v->qn; i++) {
		if (v->q[i].ts == ts) {
			idx = i;
			break;
		}
	}
	if (idx < 0 && v->qn) idx = 0; // encoder rewrote timestamps: outputs are in order anyway
	if (idx >= 0) {
		*out = v->q[idx];
		memmove(v->q, v->q + idx + 1, (size_t)(v->qn - idx - 1) * sizeof(frame_meta)); // older ones were dropped
		v->qn -= idx + 1;
	} else {
		out->ts = ts;
		out->cap_us = out->submit_us = wpr_now_us();
	}
	LeaveCriticalSection(&v->qlock);
}

static void meta_remove(video *v, int64_t ts) {
	EnterCriticalSection(&v->qlock);
	for (int i = 0; i < v->qn; i++) {
		if (v->q[i].ts == ts) {
			memmove(v->q + i, v->q + i + 1, (size_t)(v->qn - i - 1) * sizeof(frame_meta));
			v->qn--;
			break;
		}
	}
	LeaveCriticalSection(&v->qlock);
}

// In-flight frames; entries older than 1 s were silently dropped by the encoder.
static int meta_inflight(video *v) {
	int64_t now = wpr_now_us();
	EnterCriticalSection(&v->qlock);
	int drop = 0;
	while (drop < v->qn && now - v->q[drop].submit_us > 1000000) drop++;
	if (drop) {
		memmove(v->q, v->q + drop, (size_t)(v->qn - drop) * sizeof(frame_meta));
		v->qn -= drop;
	}
	int n = v->qn;
	LeaveCriticalSection(&v->qlock);
	return n;
}

// ---------------------------------------------------------------------------
// Annex-B assembly

static int reserve(uint8_t **buf, size_t *cap, size_t need) {
	if (need <= *cap) return 1;
	size_t nc = need * 3 / 2 + 4096;
	uint8_t *nb = realloc(*buf, nc);
	if (!nb) return 0;
	*buf = nb;
	*cap = nc;
	return 1;
}

static int is_annexb(const uint8_t *p, size_t n) { return n >= 4 && p[0] == 0 && p[1] == 0 && (p[2] == 1 || (p[2] == 0 && p[3] == 1)); }

static int nal_type(const video *v, uint8_t b) { return v->hevc ? (b >> 1) & 0x3F : b & 0x1F; }

static int split_nals(video *v, const uint8_t *p, size_t n) {
	int cnt = 0;
	size_t i = 0, start = (size_t)-1;
	for (; i + 3 <= n; i++) {
		if (p[i] == 0 && p[i + 1] == 0 && p[i + 2] == 1) {
			start = i + 3;
			break;
		}
	}
	while (start != (size_t)-1) {
		size_t j = start, next = (size_t)-1, end = n;
		for (; j + 3 <= n; j++) {
			if (p[j] == 0 && p[j + 1] == 0 && p[j + 2] == 1) {
				next = j + 3;
				end = j;
				break;
			}
		}
		while (end > start && p[end - 1] == 0) end--; // trailing zeros / 4-byte start code prefix
		if (end > start) {
			if (cnt == v->nalcap) {
				int nc = v->nalcap ? v->nalcap * 2 : 64;
				struct nal *nn = realloc(v->nals, (size_t)nc * sizeof *nn);
				if (!nn) return -1;
				v->nals = nn;
				v->nalcap = nc;
			}
			v->nals[cnt].off = start;
			v->nals[cnt].len = end - start;
			v->nals[cnt].type = nal_type(v, p[start]);
			cnt++;
		}
		start = next;
	}
	return cnt;
}

static int is_ps(const video *v, int t) { return v->hevc ? (t == 32 || t == 33 || t == 34) : (t == 7 || t == 8); }
static int is_aud(const video *v, int t) { return v->hevc ? t == 35 : t == 9; }
static int is_irap(const video *v, int t) { return v->hevc ? (t >= 16 && t <= 21) : t == 5; }

static void ps_store(video *v, const uint8_t *p, int cnt) {
	size_t o = 0;
	for (int i = 0; i < cnt; i++) {
		if (!is_ps(v, v->nals[i].type)) continue;
		if (o + 4 + v->nals[i].len > sizeof v->ps) return; // keep the old cache
	}
	for (int i = 0; i < cnt; i++) {
		if (!is_ps(v, v->nals[i].type)) continue;
		static const uint8_t sc[4] = {0, 0, 0, 1};
		memcpy(v->ps + o, sc, 4);
		memcpy(v->ps + o + 4, p + v->nals[i].off, v->nals[i].len);
		o += 4 + v->nals[i].len;
	}
	v->ps_len = o;
}

// MF_MT_MPEG_SEQUENCE_HEADER: Annex-B on MF encoders, avcC/hvcC tolerated too.
static void ps_from_seqhdr(video *v, const uint8_t *b, size_t n) {
	size_t o = 0;
	static const uint8_t sc[4] = {0, 0, 0, 1};
	if (is_annexb(b, n)) {
		int cnt = split_nals(v, b, n);
		if (cnt > 0) ps_store(v, b, cnt);
		return;
	}
	if (n < 7 || b[0] != 1) return;
	if (!v->hevc) { // avcC
		size_t pos = 5;
		int nsps = b[pos++] & 0x1F;
		for (int k = 0; k < 2; k++) {
			int cntk = k == 0 ? nsps : (pos < n ? b[pos++] : 0);
			for (int i = 0; i < cntk && pos + 2 <= n; i++) {
				size_t l = (size_t)b[pos] << 8 | b[pos + 1];
				pos += 2;
				if (pos + l > n || o + 4 + l > sizeof v->ps) return;
				memcpy(v->ps + o, sc, 4);
				memcpy(v->ps + o + 4, b + pos, l);
				o += 4 + l;
				pos += l;
			}
		}
	} else { // hvcC
		if (n < 23) return;
		size_t pos = 22;
		int arrays = b[pos++];
		for (int a = 0; a < arrays && pos + 3 <= n; a++) {
			pos++; // type
			int cnt = b[pos] << 8 | b[pos + 1];
			pos += 2;
			for (int i = 0; i < cnt && pos + 2 <= n; i++) {
				size_t l = (size_t)b[pos] << 8 | b[pos + 1];
				pos += 2;
				if (pos + l > n || o + 4 + l > sizeof v->ps) return;
				memcpy(v->ps + o, sc, 4);
				memcpy(v->ps + o + 4, b + pos, l);
				o += 4 + l;
				pos += l;
			}
		}
	}
	v->ps_len = o;
}

static void ps_fetch(video *v) {
	IMFMediaType *t = NULL;
	if (FAILED(IMFTransform_GetOutputCurrentType(v->mft, v->out_id, &t)) || !t) return;
	UINT8 *blob = NULL;
	UINT32 n = 0;
	if (SUCCEEDED(IMFMediaType_GetAllocatedBlob(t, &MF_MT_MPEG_SEQUENCE_HEADER, &blob, &n)) && blob) {
		ps_from_seqhdr(v, blob, n);
		CoTaskMemFree(blob);
	}
	IMFMediaType_Release(t);
}

// Normalises the encoder output to 4-byte start codes and makes sure every IRAP
// frame carries its parameter sets. *key is set from the NAL types (IDR / IRAP).
// Returns the byte count in v->obuf.
static size_t assemble(video *v, const uint8_t *p, size_t n, int *key) {
	static const uint8_t sc[4] = {0, 0, 0, 1};
	if (!is_annexb(p, n)) { // length-prefixed (4-byte) -> Annex-B
		if (!reserve(&v->tbuf, &v->tcap, n + n / 4 + 64)) return 0;
		size_t pos = 0, o = 0;
		while (pos + 4 <= n) {
			size_t l = (size_t)p[pos] << 24 | (size_t)p[pos + 1] << 16 | (size_t)p[pos + 2] << 8 | p[pos + 3];
			pos += 4;
			if (!l || pos + l > n) break;
			if (!reserve(&v->tbuf, &v->tcap, o + 4 + l)) return 0;
			memcpy(v->tbuf + o, sc, 4);
			memcpy(v->tbuf + o + 4, p + pos, l);
			o += 4 + l;
			pos += l;
		}
		p = v->tbuf;
		n = o;
	}
	int cnt = split_nals(v, p, n);
	if (cnt <= 0) return 0;
	int sps = 0, pps = 0, vps = 0, irap = 0;
	for (int i = 0; i < cnt; i++) {
		int t = v->nals[i].type;
		if (is_irap(v, t)) irap = 1;
		if (v->hevc) {
			vps |= t == 32;
			sps |= t == 33;
			pps |= t == 34;
		} else {
			sps |= t == 7;
			pps |= t == 8;
		}
	}
	*key = irap;
	if (sps || vps) ps_store(v, p, cnt);
	int complete = v->hevc ? (vps && sps && pps) : (sps && pps);
	int need_ps = *key && !complete;
	if (need_ps && !v->ps_len) ps_fetch(v);
	if (need_ps && !v->ps_len) WPR_DBG("video: keyframe without parameter sets and no sequence header available");
	if (!reserve(&v->obuf, &v->ocap, n + (size_t)cnt + v->ps_len + 16)) return 0;
	size_t o = 0;
	int ps_done = !need_ps || !v->ps_len;
	for (int i = 0; i < cnt; i++) {
		if (!ps_done && !is_aud(v, v->nals[i].type)) {
			memcpy(v->obuf + o, v->ps, v->ps_len);
			o += v->ps_len;
			ps_done = 1;
		}
		memcpy(v->obuf + o, sc, 4);
		memcpy(v->obuf + o + 4, p + v->nals[i].off, v->nals[i].len);
		o += 4 + v->nals[i].len;
	}
	if (!ps_done) {
		memcpy(v->obuf + o, v->ps, v->ps_len);
		o += v->ps_len;
	}
	return o;
}

// ---------------------------------------------------------------------------
// encoder output

static void emit(video *v, size_t n, int key, int64_t cap, int32_t enc_us) {
	AcquireSRWLockShared(&v->cb_lock);
	if (!v->dead) wprOnVideo(v->handle, v->obuf, (int)n, key, cap, enc_us);
	ReleaseSRWLockShared(&v->cb_lock);
	if (wpr_debug) {
		v->st_frames++;
		v->st_keys += key;
		v->st_enc_sum += enc_us;
		int64_t now = wpr_now_us();
		if (!v->st_t0) v->st_t0 = now;
		if (now - v->st_t0 >= 5000000) {
			WPR_DBG("video: %.1f fps, %d key, avg encode %.2f ms, last %zu bytes", v->st_frames * 1e6 / (double)(now - v->st_t0), v->st_keys,
			        v->st_frames ? v->st_enc_sum / 1000.0 / v->st_frames : 0.0, n);
			v->st_t0 = now;
			v->st_frames = v->st_keys = 0;
			v->st_enc_sum = 0;
		}
	}
}

static void deliver(video *v, IMFSample *s) {
	LONGLONG ts = -1;
	IMFSample_GetSampleTime(s, &ts);
	IMFMediaBuffer *mb = NULL;
	if (FAILED(IMFSample_ConvertToContiguousBuffer(s, &mb)) || !mb) return;
	BYTE *p = NULL;
	DWORD len = 0;
	if (SUCCEEDED(IMFMediaBuffer_Lock(mb, &p, NULL, &len))) {
		frame_meta m;
		meta_pop(v, ts, &m);
		int key = 0;
		size_t n = (p && len) ? assemble(v, p, len, &key) : 0;
		IMFMediaBuffer_Unlock(mb);
		if (n) {
			if (key) {
				InterlockedExchange(&v->key_wait_frames, 0);
			} else if (InterlockedCompareExchange(&v->key_wait_frames, 0, 0) > 0) {
				// Some GPU MFTs return S_OK for ForceKeyFrame while ignoring it; reset after 3 misses.
				if (InterlockedIncrement(&v->key_wait_frames) >= 4) {
					WPR_DBG("video: ForceKeyFrame produced no IRAP after 3 frames, resetting encoder");
					InterlockedExchange(&v->key_wait_frames, 0);
					v->force_failed = 1;
				}
			}
			int64_t now = wpr_now_us();
			int64_t enc = now - m.submit_us;
			emit(v, n, key, m.cap_us, (int32_t)(enc > 0x7fffffff ? 0x7fffffff : enc));
		}
	}
	IMFMediaBuffer_Release(mb);
}

static void process_output(video *v) {
	for (int guard = 0; guard < 16; guard++) {
		MFT_OUTPUT_DATA_BUFFER ob;
		ZeroMemory(&ob, sizeof ob);
		ob.dwStreamID = v->out_id;
		if (!v->provides) {
			IMFMediaBuffer *b = NULL;
			if (SUCCEEDED(IMFSample_GetBufferByIndex(v->out_sample, 0, &b))) {
				IMFMediaBuffer_SetCurrentLength(b, 0);
				IMFMediaBuffer_Release(b);
			}
			IMFSample_DeleteAllItems(v->out_sample); // no stale CleanPoint etc. from the previous frame
			ob.pSample = v->out_sample;
		}
		DWORD status = 0;
		HRESULT hr = IMFTransform_ProcessOutput(v->mft, 0, 1, &ob, &status);
		if (ob.pEvents) IMFCollection_Release(ob.pEvents);
		if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return;
		if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
			IMFMediaType *t = NULL;
			if (SUCCEEDED(IMFTransform_GetOutputAvailableType(v->mft, v->out_id, 0, &t)) && t) {
				HRESULT h2 = IMFTransform_SetOutputType(v->mft, v->out_id, t, 0);
				WPR_DBG("video: output stream change, new type 0x%08lx", (unsigned long)h2);
				IMFMediaType_Release(t);
			}
			v->ps_len = 0;
			if (v->provides && ob.pSample) IMFSample_Release(ob.pSample);
			continue;
		}
		if (FAILED(hr)) {
			WPR_DBG("video: ProcessOutput failed 0x%08lx", (unsigned long)hr);
			if (v->provides && ob.pSample) IMFSample_Release(ob.pSample);
			return;
		}
		if (ob.pSample) {
			deliver(v, ob.pSample);
			if (v->provides) IMFSample_Release(ob.pSample);
		}
		if (v->async) return; // exactly one ProcessOutput per METransformHaveOutput
	}
}

static DWORD WINAPI event_thread(LPVOID p) {
	video *v = p;
	HRESULT co = CoInitializeEx(NULL, COINIT_MULTITHREADED);
	SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
	for (;;) {
		IMFMediaEvent *e = NULL;
		HRESULT hr = IMFMediaEventGenerator_GetEvent(v->gen, 0, &e);
		if (FAILED(hr) || !e) break;
		MediaEventType t = MEUnknown;
		HRESULT st = S_OK;
		IMFMediaEvent_GetType(e, &t);
		IMFMediaEvent_GetStatus(e, &st);
		IMFMediaEvent_Release(e);
		if (v->ev_stop) break;
		switch (t) {
		case METransformNeedInput: InterlockedIncrement(&v->need_input); break;
		case METransformHaveOutput: process_output(v); break;
		case MEError: WPR_DBG("video: encoder error event 0x%08lx", (unsigned long)st); break;
		default: break;
		}
	}
	if (SUCCEEDED(co)) CoUninitialize();
	return 0;
}

// ---------------------------------------------------------------------------
// encoder setup

static HRESULT capi_u32(video *v, const GUID *g, UINT32 val) {
	if (!v->api) return E_NOINTERFACE;
	VARIANT var;
	VariantInit(&var);
	V_VT(&var) = VT_UI4;
	V_UI4(&var) = val;
	return ICodecAPI_SetValue(v->api, g, &var);
}

static HRESULT capi_bool(video *v, const GUID *g, BOOL b) {
	if (!v->api) return E_NOINTERFACE;
	VARIANT var;
	VariantInit(&var);
	V_VT(&var) = VT_BOOL;
	V_BOOL(&var) = b ? VARIANT_TRUE : VARIANT_FALSE;
	HRESULT hr = ICodecAPI_SetValue(v->api, g, &var);
	if (FAILED(hr)) hr = capi_u32(v, g, b ? 1 : 0);
	return hr;
}

static void capi_configure(video *v, int post) {
	if (!v->api) return;
	UINT32 bps = (UINT32)v->kbps * 1000;
	if (!post) {
		HRESULT hr = capi_u32(v, &WPR_CAPI_RateControlMode, eAVEncCommonRateControlMode_CBR);
		if (FAILED(hr)) {
			v->vbr = 1;
			if (FAILED(capi_u32(v, &WPR_CAPI_RateControlMode, eAVEncCommonRateControlMode_LowDelayVBR)))
				capi_u32(v, &WPR_CAPI_RateControlMode, eAVEncCommonRateControlMode_PeakConstrainedVBR);
		}
		capi_u32(v, &WPR_CAPI_BFrames, 0);
		capi_u32(v, &WPR_CAPI_MaxNumRefFrame, 1);
		if (v->cfg.gop > 0) {
			capi_u32(v, &WPR_CAPI_GOPSize, (UINT32)v->cfg.gop);
		} else if (FAILED(capi_u32(v, &WPR_CAPI_GOPSize, 0x7fffffff)) && FAILED(capi_u32(v, &WPR_CAPI_GOPSize, 0xffff))) {
			capi_u32(v, &WPR_CAPI_GOPSize, (UINT32)v->fps * 3600);
		}
		int qvs = env_int("WPR_QVS", 33); // 0 = fastest .. 100 = best quality
		if (qvs >= 0 && qvs <= 100) capi_u32(v, &WPR_CAPI_QualityVsSpeed, (UINT32)qvs);
		if (!v->hevc) capi_bool(v, &WPR_CAPI_CABAC, TRUE);
	}
	HRESULT ll = capi_bool(v, &WPR_CAPI_LowLatency, TRUE);
	HRESULT br = capi_u32(v, &WPR_CAPI_MeanBitRate, bps);
	capi_u32(v, &WPR_CAPI_BufferSize, bps / 4 > 65536 ? bps / 4 : 65536);
	if (v->vbr) capi_u32(v, &WPR_CAPI_MaxBitRate, bps / 2 * 3);
	if (post) WPR_DBG("video: codecapi lowlatency=0x%08lx bitrate=0x%08lx vbr=%d", (unsigned long)ll, (unsigned long)br, v->vbr);
}

static void set_color_attrs(IMFMediaType *t) {
	IMFMediaType_SetUINT32(t, &MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
	IMFMediaType_SetUINT32(t, &MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
	IMFMediaType_SetUINT32(t, &MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
	IMFMediaType_SetUINT32(t, &MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
}

static void set_video_basics(video *v, IMFMediaType *t) {
	IMFMediaType_SetUINT64(t, &MF_MT_FRAME_SIZE, ((UINT64)(UINT32)v->enc_w << 32) | (UINT32)v->enc_h);
	IMFMediaType_SetUINT64(t, &MF_MT_FRAME_RATE, ((UINT64)(UINT32)v->fps << 32) | 1);
	IMFMediaType_SetUINT64(t, &MF_MT_PIXEL_ASPECT_RATIO, ((UINT64)1 << 32) | 1);
	IMFMediaType_SetUINT32(t, &MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
}

static int set_output_type(video *v) {
	static const UINT32 h264p[] = {eAVEncH264VProfile_High, eAVEncH264VProfile_Main, eAVEncH264VProfile_Base};
	static const UINT32 hevcp[] = {eAVEncH265VProfile_Main_420_8};
	const UINT32 *prof = v->hevc ? hevcp : h264p;
	int np = v->hevc ? 1 : 3;
	// round 0 with colour/GOP hints; round 1 minimal, for encoders that validate strictly
	for (int round = 0; round < 2; round++) {
		for (int i = 0; i < np; i++) {
			IMFMediaType *t = NULL;
			if (FAILED(MFCreateMediaType(&t))) return 0;
			IMFMediaType_SetGUID(t, &MF_MT_MAJOR_TYPE, &MFMediaType_Video);
			IMFMediaType_SetGUID(t, &MF_MT_SUBTYPE, v->hevc ? &MFVideoFormat_HEVC : &MFVideoFormat_H264);
			IMFMediaType_SetUINT32(t, &MF_MT_AVG_BITRATE, (UINT32)v->kbps * 1000);
			set_video_basics(v, t);
			IMFMediaType_SetUINT32(t, &MF_MT_MPEG2_PROFILE, prof[i]);
			if (round == 0) {
				if (v->cfg.gop > 0) IMFMediaType_SetUINT32(t, &MF_MT_MAX_KEYFRAME_SPACING, (UINT32)v->cfg.gop);
				set_color_attrs(t);
			}
			HRESULT hr = IMFTransform_SetOutputType(v->mft, v->out_id, t, 0);
			IMFMediaType_Release(t);
			if (SUCCEEDED(hr)) {
				WPR_DBG("video: output type ok, profile %u round %d", prof[i], round);
				return 1;
			}
			WPR_DBG("video: SetOutputType profile %u round %d failed 0x%08lx", prof[i], round, (unsigned long)hr);
		}
	}
	return 0;
}

static int set_input_type(video *v) {
	HRESULT hr = E_FAIL;
	for (int round = 0; round < 2; round++) {
		IMFMediaType *t = NULL;
		if (FAILED(MFCreateMediaType(&t))) return 0;
		IMFMediaType_SetGUID(t, &MF_MT_MAJOR_TYPE, &MFMediaType_Video);
		IMFMediaType_SetGUID(t, &MF_MT_SUBTYPE, &MFVideoFormat_NV12);
		set_video_basics(v, t);
		if (round == 0) set_color_attrs(t);
		if (!v->hw_input) IMFMediaType_SetUINT32(t, &MF_MT_DEFAULT_STRIDE, (UINT32)v->enc_w);
		hr = IMFTransform_SetInputType(v->mft, v->in_id, t, 0);
		IMFMediaType_Release(t);
		if (SUCCEEDED(hr)) return 1;
	}
	WPR_DBG("video: SetInputType failed 0x%08lx, trying advertised types", (unsigned long)hr);
	for (DWORD i = 0; i < 32; i++) {
		IMFMediaType *a = NULL;
		if (FAILED(IMFTransform_GetInputAvailableType(v->mft, v->in_id, i, &a)) || !a) break;
		GUID sub;
		if (SUCCEEDED(IMFMediaType_GetGUID(a, &MF_MT_SUBTYPE, &sub)) && IsEqualGUID(&sub, &MFVideoFormat_NV12)) {
			set_video_basics(v, a);
			hr = IMFTransform_SetInputType(v->mft, v->in_id, a, 0);
			IMFMediaType_Release(a);
			return SUCCEEDED(hr);
		}
		IMFMediaType_Release(a);
	}
	return 0;
}

static void enc_free(video *v) {
	if (v->mft) {
		IMFTransform_ProcessMessage(v->mft, MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
		IMFTransform_ProcessMessage(v->mft, MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
	}
	IMFShutdown *sd = NULL;
	if (v->mft && v->async) IMFTransform_QueryInterface(v->mft, &IID_IMFShutdown, (void **)&sd);
	int shut = 0;
	if (v->ev_thread) {
		InterlockedExchange(&v->ev_stop, 1);
		HRESULT hr = v->gen ? IMFMediaEventGenerator_QueueEvent(v->gen, MEUnknown, &WPR_GUID_NULL, S_OK, NULL) : E_FAIL;
		if (FAILED(hr) && sd) {
			IMFShutdown_Shutdown(sd);
			shut = 1;
		}
		if (WaitForSingleObject(v->ev_thread, 3000) == WAIT_TIMEOUT && sd && !shut) {
			IMFShutdown_Shutdown(sd);
			shut = 1;
			WaitForSingleObject(v->ev_thread, 3000);
		}
		CloseHandle(v->ev_thread);
		v->ev_thread = NULL;
	}
	if (sd) {
		if (!shut) IMFShutdown_Shutdown(sd);
		IMFShutdown_Release(sd);
	}
	SAFE_RELEASE(v->out_sample, IMFSample);
	SAFE_RELEASE(v->api, ICodecAPI);
	SAFE_RELEASE(v->gen, IMFMediaEventGenerator);
	SAFE_RELEASE(v->mft, IMFTransform);
	if (v->act) {
		IMFActivate_ShutdownObject(v->act);
		IMFActivate_Release(v->act);
		v->act = NULL;
	}
	v->async = v->provides = v->vbr = 0;
	v->need_input = 0;
	v->ev_stop = 0;
	v->ps_len = 0;
	EnterCriticalSection(&v->qlock);
	v->qn = 0;
	LeaveCriticalSection(&v->qlock);
}

static int enc_init(video *v, IMFActivate *act, int hw) {
	IMFTransform *t = NULL;
	HRESULT hr = IMFActivate_ActivateObject(act, &IID_IMFTransform, (void **)&t);
	if (FAILED(hr) || !t) return 0;
	v->mft = t;
	v->act = act;
	IMFActivate_AddRef(act);
	if (wpr_debug) {
		WCHAR *name = NULL;
		UINT32 nl = 0;
		if (SUCCEEDED(IMFActivate_GetAllocatedString(act, &MFT_FRIENDLY_NAME_Attribute, &name, &nl)) && name) {
			char n8[128];
			wpr_utf16_to_utf8(name, n8, sizeof n8);
			WPR_DBG("video: trying encoder \"%s\" (%s)", n8, hw ? "hardware" : "software");
			CoTaskMemFree(name);
		}
	}
	IMFAttributes *at = NULL;
	IMFTransform_GetAttributes(t, &at);
	UINT32 async = 0, aware = 0;
	if (at) {
		IMFAttributes_GetUINT32(at, &MF_TRANSFORM_ASYNC, &async);
		if (async && FAILED(IMFAttributes_SetUINT32(at, &MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) {
			IMFAttributes_Release(at);
			goto fail;
		}
		IMFAttributes_SetUINT32(at, &MF_LOW_LATENCY, TRUE);
		IMFAttributes_GetUINT32(at, &MF_SA_D3D11_AWARE, &aware);
		IMFAttributes_Release(at);
	}
	v->async = async != 0;
	if (hw) {
		if (!aware) {
			WPR_DBG("video: encoder is not D3D11-aware");
			goto fail;
		}
		if (!v->mgr) {
			if (FAILED(MFCreateDXGIDeviceManager(&v->mgr_token, &v->mgr))) goto fail;
			if (FAILED(IMFDXGIDeviceManager_ResetDevice(v->mgr, (IUnknown *)v->dev, v->mgr_token))) goto fail;
		}
		hr = IMFTransform_ProcessMessage(t, MFT_MESSAGE_SET_D3D_MANAGER, (ULONG_PTR)v->mgr);
		if (FAILED(hr)) {
			WPR_DBG("video: SET_D3D_MANAGER failed 0x%08lx", (unsigned long)hr);
			goto fail;
		}
	} else if (v->async) {
		goto fail; // the CPU path drives the encoder synchronously
	}
	DWORD iid = 0, oid = 0;
	if (FAILED(IMFTransform_GetStreamIDs(t, 1, &iid, 1, &oid))) iid = oid = 0;
	v->in_id = iid;
	v->out_id = oid;
	IMFTransform_QueryInterface(t, &WPR_IID_ICodecAPI, (void **)&v->api);
	if (!v->api) WPR_DBG("video: encoder has no ICodecAPI (no live bitrate / forced keyframes)");
	v->hw_input = hw;
	capi_configure(v, 0);
	if (!set_output_type(v)) goto fail;
	if (!set_input_type(v)) goto fail;
	capi_configure(v, 1);
	MFT_OUTPUT_STREAM_INFO osi;
	ZeroMemory(&osi, sizeof osi);
	IMFTransform_GetOutputStreamInfo(t, oid, &osi);
	v->provides = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
	if (!v->provides) {
		DWORD cap = osi.cbSize;
		DWORD minc = (DWORD)v->enc_w * (DWORD)v->enc_h * 2 + 65536;
		if (cap < minc) cap = minc;
		IMFMediaBuffer *b = NULL;
		if (FAILED(MFCreateSample(&v->out_sample)) || FAILED(MFCreateMemoryBuffer(cap, &b))) {
			if (b) IMFMediaBuffer_Release(b);
			goto fail;
		}
		IMFSample_AddBuffer(v->out_sample, b);
		IMFMediaBuffer_Release(b);
		v->out_cap = cap;
	}
	if (v->async) {
		if (FAILED(IMFTransform_QueryInterface(t, &IID_IMFMediaEventGenerator, (void **)&v->gen)) || !v->gen) goto fail;
		v->need_input = 0;
		v->ev_stop = 0;
		v->ev_thread = CreateThread(NULL, 0, event_thread, v, 0, NULL);
		if (!v->ev_thread) goto fail;
	}
	IMFTransform_ProcessMessage(t, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
	IMFTransform_ProcessMessage(t, MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
	WPR_DBG("video: encoder ready async=%d provides=%d %dx%d@%d %d kbps %s", v->async, v->provides, v->enc_w, v->enc_h, v->fps, v->kbps,
	        v->hevc ? "hevc" : "h264");
	return 1;
fail:
	enc_free(v);
	return 0;
}

typedef HRESULT(WINAPI *pfn_MFTEnum2)(GUID, UINT32, const MFT_REGISTER_TYPE_INFO *, const MFT_REGISTER_TYPE_INFO *, IMFAttributes *,
                                     IMFActivate ***, UINT32 *);

static int enc_try(video *v, int hw) {
	MFT_REGISTER_TYPE_INFO in = {MFMediaType_Video, MFVideoFormat_NV12};
	MFT_REGISTER_TYPE_INFO out = {MFMediaType_Video, v->hevc ? MFVideoFormat_HEVC : MFVideoFormat_H264};
	UINT32 flags = hw ? (MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER)
	                  : (MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER);
	UINT64 mine = ((UINT64)(UINT32)v->luid.HighPart << 32) | v->luid.LowPart;
	IMFActivate **acts = NULL;
	UINT32 n = 0;
	int by_adapter = 0;
	HRESULT hr = E_FAIL;
	if (hw) { // Windows 10 1703+: only encoders that belong to the duplicating GPU
		pfn_MFTEnum2 e2 = (pfn_MFTEnum2)(void *)wpr_sys_proc(L"mfplat.dll", "MFTEnum2");
		IMFAttributes *a = NULL;
		if (e2 && SUCCEEDED(MFCreateAttributes(&a, 1)) && a) {
			IMFAttributes_SetUINT64(a, &WPR_MFT_ENUM_ADAPTER_LUID, mine);
			hr = e2(MFT_CATEGORY_VIDEO_ENCODER, flags, &in, &out, a, &acts, &n);
			by_adapter = SUCCEEDED(hr);
			if (!by_adapter) {
				acts = NULL;
				n = 0;
			}
		}
		if (a) IMFAttributes_Release(a);
	}
	if (!by_adapter) hr = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, &in, &out, &acts, &n);
	if (FAILED(hr) || !acts) return 0;
	WPR_DBG("video: %u %s encoder candidate(s)%s", n, hw ? "hardware" : "software", by_adapter ? " on this adapter" : "");
	int ok = 0;
	// Without MFTEnum2: pass 0 = encoders reporting our adapter LUID, pass 1 = encoders reporting none.
	for (int pass = 0; pass < 2 && !ok; pass++) {
		for (UINT32 i = 0; i < n && !ok; i++) {
			if (hw && !by_adapter) {
				UINT64 luid = 0;
				int has = SUCCEEDED(IMFActivate_GetUINT64(acts[i], &WPR_MFT_ENUM_ADAPTER_LUID, &luid));
				if (pass == 0 && !(has && luid == mine)) continue;
				if (pass == 1 && has) continue;
			} else if (pass == 1) {
				break;
			}
			ok = enc_init(v, acts[i], hw);
		}
	}
	for (UINT32 i = 0; i < n; i++) IMFActivate_Release(acts[i]);
	CoTaskMemFree(acts);
	return ok;
}

// ---------------------------------------------------------------------------
// cursor compositing (GPU): one quad, premultiplied alpha or AND/XOR masks

static const char k_cursor_hlsl[] =
    "cbuffer P : register(b0) { float4 r; float4 uvA; float4 uvB; };\n"
    "struct V { float4 p : SV_Position; float2 t : TEXCOORD0; };\n"
    "V vs(uint i : SV_VertexID) {\n"
    "  V o;\n"
    "  o.p = float4(((i & 1u) != 0u) ? r.z : r.x, ((i & 2u) != 0u) ? r.w : r.y, 0.0, 1.0);\n"
    "  o.t = (i == 0u) ? uvA.xy : ((i == 1u) ? uvA.zw : ((i == 2u) ? uvB.xy : uvB.zw));\n"
    "  return o;\n"
    "}\n"
    "Texture2D tx : register(t0);\n"
    "SamplerState sp : register(s0);\n"
    "float4 ps(V v) : SV_Target { return tx.Sample(sp, v.t); }\n";

static void cur_free_shape(cursor_gpu *c) {
	for (int i = 0; i < 2; i++) {
		SAFE_RELEASE(c->srv[i], ID3D11ShaderResourceView);
		SAFE_RELEASE(c->tex[i], ID3D11Texture2D);
	}
	c->type = 0;
}

static void cur_free(video *v) {
	cursor_gpu *c = &v->cur;
	cur_free_shape(c);
	SAFE_RELEASE(c->vs, ID3D11VertexShader);
	SAFE_RELEASE(c->ps, ID3D11PixelShader);
	SAFE_RELEASE(c->cb, ID3D11Buffer);
	SAFE_RELEASE(c->smp, ID3D11SamplerState);
	SAFE_RELEASE(c->bs_alpha, ID3D11BlendState);
	SAFE_RELEASE(c->bs_and, ID3D11BlendState);
	SAFE_RELEASE(c->bs_xor, ID3D11BlendState);
	SAFE_RELEASE(c->rs, ID3D11RasterizerState);
	c->ok = c->failed = 0;
}

static ID3D11BlendState *make_blend(ID3D11Device *d, D3D11_BLEND src, D3D11_BLEND dst) {
	D3D11_BLEND_DESC bd;
	ZeroMemory(&bd, sizeof bd);
	bd.RenderTarget[0].BlendEnable = TRUE;
	bd.RenderTarget[0].SrcBlend = src;
	bd.RenderTarget[0].DestBlend = dst;
	bd.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
	bd.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ZERO;
	bd.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_ONE;
	bd.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
	bd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_RED | D3D11_COLOR_WRITE_ENABLE_GREEN | D3D11_COLOR_WRITE_ENABLE_BLUE;
	ID3D11BlendState *bs = NULL;
	ID3D11Device_CreateBlendState(d, &bd, &bs);
	return bs;
}

static int cur_init(video *v) {
	cursor_gpu *c = &v->cur;
	if (c->ok) return 1;
	if (c->failed) return 0;
	c->failed = 1;
	if (v->fl < D3D_FEATURE_LEVEL_10_0) return 0;
	pfn_D3DCompile compile = (pfn_D3DCompile)(void *)wpr_sys_proc(L"d3dcompiler_47.dll", "D3DCompile");
	if (!compile) {
		WPR_DBG("video: d3dcompiler_47.dll unavailable, cursor compositing disabled");
		return 0;
	}
	ID3DBlob *vsb = NULL, *psb = NULL, *eb = NULL;
	const UINT opt = 1u << 15; // D3DCOMPILE_OPTIMIZATION_LEVEL3
	HRESULT hr = compile(k_cursor_hlsl, sizeof k_cursor_hlsl - 1, "wpr_cursor", NULL, NULL, "vs", "vs_4_0", opt, 0, &vsb, &eb);
	if (eb) {
		WPR_DBG("video: cursor vs: %s", (const char *)ID3D10Blob_GetBufferPointer(eb));
		ID3D10Blob_Release(eb);
		eb = NULL;
	}
	if (SUCCEEDED(hr)) hr = compile(k_cursor_hlsl, sizeof k_cursor_hlsl - 1, "wpr_cursor", NULL, NULL, "ps", "ps_4_0", opt, 0, &psb, &eb);
	if (eb) {
		WPR_DBG("video: cursor ps: %s", (const char *)ID3D10Blob_GetBufferPointer(eb));
		ID3D10Blob_Release(eb);
	}
	if (SUCCEEDED(hr))
		hr = ID3D11Device_CreateVertexShader(v->dev, ID3D10Blob_GetBufferPointer(vsb), ID3D10Blob_GetBufferSize(vsb), NULL, &c->vs);
	if (SUCCEEDED(hr))
		hr = ID3D11Device_CreatePixelShader(v->dev, ID3D10Blob_GetBufferPointer(psb), ID3D10Blob_GetBufferSize(psb), NULL, &c->ps);
	if (vsb) ID3D10Blob_Release(vsb);
	if (psb) ID3D10Blob_Release(psb);
	if (FAILED(hr)) {
		WPR_DBG("video: cursor shaders failed 0x%08lx", (unsigned long)hr);
		return 0;
	}
	D3D11_BUFFER_DESC bd;
	ZeroMemory(&bd, sizeof bd);
	bd.ByteWidth = 48;
	bd.Usage = D3D11_USAGE_DEFAULT;
	bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
	if (FAILED(ID3D11Device_CreateBuffer(v->dev, &bd, NULL, &c->cb))) return 0;
	D3D11_SAMPLER_DESC sd;
	ZeroMemory(&sd, sizeof sd);
	sd.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
	sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
	sd.MaxAnisotropy = 1;
	sd.ComparisonFunc = D3D11_COMPARISON_NEVER;
	sd.MaxLOD = D3D11_FLOAT32_MAX;
	if (FAILED(ID3D11Device_CreateSamplerState(v->dev, &sd, &c->smp))) return 0;
	c->bs_alpha = make_blend(v->dev, D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA);
	c->bs_and = make_blend(v->dev, D3D11_BLEND_ZERO, D3D11_BLEND_SRC_COLOR);
	c->bs_xor = make_blend(v->dev, D3D11_BLEND_INV_DEST_COLOR, D3D11_BLEND_INV_SRC_COLOR); // exact XOR for 0/1 masks
	D3D11_RASTERIZER_DESC rd;
	ZeroMemory(&rd, sizeof rd);
	rd.FillMode = D3D11_FILL_SOLID;
	rd.CullMode = D3D11_CULL_NONE;
	rd.DepthClipEnable = TRUE;
	ID3D11Device_CreateRasterizerState(v->dev, &rd, &c->rs);
	if (!c->bs_alpha || !c->bs_and || !c->bs_xor || !c->rs) return 0;
	c->ok = 1;
	c->failed = 0;
	return 1;
}

static int make_srv_tex(video *v, int idx, const uint32_t *px, int w, int h) {
	cursor_gpu *c = &v->cur;
	D3D11_TEXTURE2D_DESC td;
	ZeroMemory(&td, sizeof td);
	td.Width = (UINT)w;
	td.Height = (UINT)h;
	td.MipLevels = 1;
	td.ArraySize = 1;
	td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
	td.SampleDesc.Count = 1;
	td.Usage = D3D11_USAGE_IMMUTABLE;
	td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
	D3D11_SUBRESOURCE_DATA init;
	init.pSysMem = px;
	init.SysMemPitch = (UINT)w * 4;
	init.SysMemSlicePitch = 0;
	if (FAILED(ID3D11Device_CreateTexture2D(v->dev, &td, &init, &c->tex[idx]))) return 0;
	return SUCCEEDED(ID3D11Device_CreateShaderResourceView(v->dev, (ID3D11Resource *)c->tex[idx], NULL, &c->srv[idx]));
}

static void cur_upload(video *v, const DXGI_OUTDUPL_POINTER_SHAPE_INFO *si, const uint8_t *buf) {
	cursor_gpu *c = &v->cur;
	cur_free_shape(c);
	int w = (int)si->Width, h = (int)si->Height;
	if (si->Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) h /= 2;
	if (w <= 0 || h <= 0 || w > 1024 || h > 1024) return;
	uint32_t *a = malloc((size_t)w * h * 4), *b = malloc((size_t)w * h * 4);
	if (!a || !b) {
		free(a);
		free(b);
		return;
	}
	int type = 2;
	for (int y = 0; y < h; y++) {
		for (int x = 0; x < w; x++) {
			size_t i = (size_t)y * w + x;
			if (si->Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
				const uint8_t *s = buf + (size_t)y * si->Pitch + (size_t)x * 4; // BGRA, straight alpha
				uint32_t al = s[3];
				uint32_t bb = s[0] * al / 255, gg = s[1] * al / 255, rr = s[2] * al / 255;
				a[i] = (al << 24) | (rr << 16) | (gg << 8) | bb;
				type = 1;
			} else if (si->Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
				const uint8_t *s = buf + (size_t)y * si->Pitch + (size_t)x * 4;
				a[i] = s[3] ? 0xFFFFFFFFu : 0xFF000000u; // mask 0: replace, 0xFF: xor
				b[i] = 0xFF000000u | ((uint32_t)s[2] << 16) | ((uint32_t)s[1] << 8) | s[0];
			} else { // monochrome: AND rows then XOR rows, 1 bpp MSB first
				int an = (buf[(size_t)y * si->Pitch + x / 8] >> (7 - (x & 7))) & 1;
				int xr = (buf[(size_t)(y + h) * si->Pitch + x / 8] >> (7 - (x & 7))) & 1;
				a[i] = an ? 0xFFFFFFFFu : 0xFF000000u;
				b[i] = xr ? 0xFFFFFFFFu : 0xFF000000u;
			}
		}
	}
	int ok = make_srv_tex(v, 0, a, w, h) && (type == 1 || make_srv_tex(v, 1, b, w, h));
	free(a);
	free(b);
	if (!ok) {
		cur_free_shape(c);
		return;
	}
	c->type = type;
	c->w = w;
	c->h = h;
}

// desktop orientation <-> duplication surface coordinates
static void d2s(DXGI_MODE_ROTATION r, float sw, float sh, float dx, float dy, float *sx, float *sy) {
	switch (r) {
	case DXGI_MODE_ROTATION_ROTATE90: *sx = dy; *sy = sh - dx; break;
	case DXGI_MODE_ROTATION_ROTATE180: *sx = sw - dx; *sy = sh - dy; break;
	case DXGI_MODE_ROTATION_ROTATE270: *sx = sw - dy; *sy = dx; break;
	default: *sx = dx; *sy = dy; break;
	}
}

static void s2d(DXGI_MODE_ROTATION r, float sw, float sh, float sx, float sy, float *dx, float *dy) {
	switch (r) {
	case DXGI_MODE_ROTATION_ROTATE90: *dx = sh - sy; *dy = sx; break;
	case DXGI_MODE_ROTATION_ROTATE180: *dx = sw - sx; *dy = sh - sy; break;
	case DXGI_MODE_ROTATION_ROTATE270: *dx = sy; *dy = sw - sx; break;
	default: *dx = sx; *dy = sy; break;
	}
}

static void cur_draw(video *v) {
	cursor_gpu *c = &v->cur;
	float SW = (float)v->sw, SH = (float)v->sh;
	float px = (float)c->x, py = (float)c->y, cw = (float)c->w, ch = (float)c->h;
	float cx[4] = {px, px + cw, px, px + cw}, cy[4] = {py, py, py + ch, py + ch};
	float x0 = 1e9f, y0 = 1e9f, x1 = -1e9f, y1 = -1e9f;
	for (int i = 0; i < 4; i++) {
		float sx, sy;
		d2s(v->rot, SW, SH, cx[i], cy[i], &sx, &sy);
		if (sx < x0) x0 = sx;
		if (sx > x1) x1 = sx;
		if (sy < y0) y0 = sy;
		if (sy > y1) y1 = sy;
	}
	float cbd[12];
	cbd[0] = x0 / SW * 2 - 1;
	cbd[1] = 1 - y0 / SH * 2;
	cbd[2] = x1 / SW * 2 - 1;
	cbd[3] = 1 - y1 / SH * 2;
	float qx[4] = {x0, x1, x0, x1}, qy[4] = {y0, y0, y1, y1}; // TL TR BL BR
	for (int i = 0; i < 4; i++) {
		float dx, dy;
		s2d(v->rot, SW, SH, qx[i], qy[i], &dx, &dy);
		cbd[4 + i * 2] = (dx - px) / cw;
		cbd[5 + i * 2] = (dy - py) / ch;
	}
	ID3D11DeviceContext *x = v->ctx;
	ID3D11DeviceContext_UpdateSubresource(x, (ID3D11Resource *)c->cb, 0, NULL, cbd, 0, 0);
	D3D11_VIEWPORT vp;
	vp.TopLeftX = 0;
	vp.TopLeftY = 0;
	vp.Width = SW;
	vp.Height = SH;
	vp.MinDepth = 0;
	vp.MaxDepth = 1;
	ID3D11DeviceContext_OMSetRenderTargets(x, 1, &v->comp_rtv, NULL);
	ID3D11DeviceContext_RSSetViewports(x, 1, &vp);
	ID3D11DeviceContext_RSSetState(x, c->rs);
	ID3D11DeviceContext_IASetInputLayout(x, NULL);
	ID3D11DeviceContext_IASetPrimitiveTopology(x, D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
	ID3D11DeviceContext_VSSetShader(x, c->vs, NULL, 0);
	ID3D11DeviceContext_VSSetConstantBuffers(x, 0, 1, &c->cb);
	ID3D11DeviceContext_GSSetShader(x, NULL, NULL, 0);
	ID3D11DeviceContext_PSSetShader(x, c->ps, NULL, 0);
	ID3D11DeviceContext_PSSetSamplers(x, 0, 1, &c->smp);
	const FLOAT bf[4] = {0, 0, 0, 0};
	if (c->type == 1) {
		ID3D11DeviceContext_PSSetShaderResources(x, 0, 1, &c->srv[0]);
		ID3D11DeviceContext_OMSetBlendState(x, c->bs_alpha, bf, 0xffffffff);
		ID3D11DeviceContext_Draw(x, 4, 0);
	} else {
		ID3D11DeviceContext_PSSetShaderResources(x, 0, 1, &c->srv[0]);
		ID3D11DeviceContext_OMSetBlendState(x, c->bs_and, bf, 0xffffffff);
		ID3D11DeviceContext_Draw(x, 4, 0);
		ID3D11DeviceContext_PSSetShaderResources(x, 0, 1, &c->srv[1]);
		ID3D11DeviceContext_OMSetBlendState(x, c->bs_xor, bf, 0xffffffff);
		ID3D11DeviceContext_Draw(x, 4, 0);
	}
	ID3D11ShaderResourceView *nullsrv = NULL;
	ID3D11DeviceContext_PSSetShaderResources(x, 0, 1, &nullsrv);
	ID3D11DeviceContext_OMSetRenderTargets(x, 0, NULL, NULL);
}

// Returns the texture to encode: the clean desktop copy, or a copy with the pointer drawn in.
static ID3D11Texture2D *composite(video *v) {
	cursor_gpu *c = &v->cur;
	if (!v->cfg.show_cursor || !c->visible || !c->type || !cur_init(v)) return v->desk;
	if (!v->comp) {
		D3D11_TEXTURE2D_DESC td;
		ID3D11Texture2D_GetDesc(v->desk, &td);
		td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
		td.MiscFlags = 0;
		if (FAILED(ID3D11Device_CreateTexture2D(v->dev, &td, NULL, &v->comp))) return v->desk;
		if (FAILED(ID3D11Device_CreateRenderTargetView(v->dev, (ID3D11Resource *)v->comp, NULL, &v->comp_rtv))) {
			SAFE_RELEASE(v->comp, ID3D11Texture2D);
			return v->desk;
		}
	}
	ID3D11DeviceContext_CopyResource(v->ctx, (ID3D11Resource *)v->comp, (ID3D11Resource *)v->desk);
	cur_draw(v);
	return v->comp;
}

// ---------------------------------------------------------------------------
// video processor (BGRA -> NV12, scale, letterbox, rotate)

static void fit_rect(int dw, int dh, int ew, int eh, RECT *r) {
	int rw = ew, rh = eh;
	if (dw > 0 && dh > 0) {
		if ((int64_t)dw * eh > (int64_t)dh * ew) rh = (int)((int64_t)dh * ew / dw) & ~1;
		else rw = (int)((int64_t)dw * eh / dh) & ~1;
	}
	if (ew - rw <= 2) rw = ew;
	if (eh - rh <= 2) rh = eh;
	r->left = ((ew - rw) / 2) & ~1;
	r->top = ((eh - rh) / 2) & ~1;
	r->right = r->left + rw;
	r->bottom = r->top + rh;
}

static void desk_dims(const video *v, int *dw, int *dh) {
	int r90 = v->rot == DXGI_MODE_ROTATION_ROTATE90 || v->rot == DXGI_MODE_ROTATION_ROTATE270;
	*dw = r90 ? v->sh : v->sw;
	*dh = r90 ? v->sw : v->sh;
}

static void vp_free(video *v) {
	SAFE_RELEASE(v->vin_desk, ID3D11VideoProcessorInputView);
	SAFE_RELEASE(v->vin_comp, ID3D11VideoProcessorInputView);
	for (int i = 0; i < RING; i++) SAFE_RELEASE(v->vout[i], ID3D11VideoProcessorOutputView);
	SAFE_RELEASE(v->vp, ID3D11VideoProcessor);
	SAFE_RELEASE(v->vpe, ID3D11VideoProcessorEnumerator);
	v->vp_w = v->vp_h = 0;
}

static HRESULT make_vpe(video *v, int iw, int ih, DXGI_FORMAT ifmt, ID3D11VideoProcessorEnumerator **out) {
	D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd;
	ZeroMemory(&cd, sizeof cd);
	cd.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
	cd.InputFrameRate.Numerator = (UINT)v->fps;
	cd.InputFrameRate.Denominator = 1;
	cd.InputWidth = (UINT)iw;
	cd.InputHeight = (UINT)ih;
	cd.OutputFrameRate = cd.InputFrameRate;
	cd.OutputWidth = (UINT)v->enc_w;
	cd.OutputHeight = (UINT)v->enc_h;
	cd.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
	HRESULT hr = ID3D11VideoDevice_CreateVideoProcessorEnumerator(v->vdev, &cd, out);
	if (FAILED(hr)) return hr;
	UINT f = 0;
	if (FAILED(ID3D11VideoProcessorEnumerator_CheckVideoProcessorFormat(*out, ifmt, &f)) || !(f & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT)) hr = E_NOTIMPL;
	f = 0;
	if (SUCCEEDED(hr) && (FAILED(ID3D11VideoProcessorEnumerator_CheckVideoProcessorFormat(*out, DXGI_FORMAT_NV12, &f)) ||
	                      !(f & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT)))
		hr = E_NOTIMPL;
	if (FAILED(hr)) SAFE_RELEASE(*out, ID3D11VideoProcessorEnumerator);
	return hr;
}

static int vp_ensure(video *v) {
	if (v->vp && v->vp_w == v->sw && v->vp_h == v->sh && v->vp_fmt == v->dfmt && v->vp_rot == v->rot) return 1;
	vp_free(v);
	if (!v->vdev || !v->sw || !v->sh) return 0;
	HRESULT hr = make_vpe(v, v->sw, v->sh, v->dfmt, &v->vpe);
	if (SUCCEEDED(hr)) hr = ID3D11VideoDevice_CreateVideoProcessor(v->vdev, v->vpe, 0, &v->vp);
	if (FAILED(hr)) {
		WPR_DBG("video: video processor %dx%d fmt %d failed 0x%08lx", v->sw, v->sh, (int)v->dfmt, (unsigned long)hr);
		vp_free(v);
		return 0;
	}
	v->nring = v->hw_input ? RING : 1;
	for (int i = 0; i < v->nring; i++) {
		if (!v->nv12[i]) {
			D3D11_TEXTURE2D_DESC td;
			ZeroMemory(&td, sizeof td);
			td.Width = (UINT)v->enc_w;
			td.Height = (UINT)v->enc_h;
			td.MipLevels = 1;
			td.ArraySize = 1;
			td.Format = DXGI_FORMAT_NV12;
			td.SampleDesc.Count = 1;
			td.Usage = D3D11_USAGE_DEFAULT;
			td.BindFlags = D3D11_BIND_RENDER_TARGET | (v->hw_input ? D3D11_BIND_VIDEO_ENCODER : 0);
			hr = ID3D11Device_CreateTexture2D(v->dev, &td, NULL, &v->nv12[i]);
			if (FAILED(hr) && (td.BindFlags & D3D11_BIND_VIDEO_ENCODER)) {
				td.BindFlags = D3D11_BIND_RENDER_TARGET;
				hr = ID3D11Device_CreateTexture2D(v->dev, &td, NULL, &v->nv12[i]);
			}
			if (FAILED(hr)) {
				WPR_DBG("video: NV12 texture failed 0x%08lx", (unsigned long)hr);
				vp_free(v);
				return 0;
			}
		}
		D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC od;
		ZeroMemory(&od, sizeof od);
		od.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
		hr = ID3D11VideoDevice_CreateVideoProcessorOutputView(v->vdev, (ID3D11Resource *)v->nv12[i], v->vpe, &od, &v->vout[i]);
		if (FAILED(hr)) {
			D3D11_TEXTURE2D_DESC td;
			ID3D11Texture2D_GetDesc(v->nv12[i], &td);
			if (td.BindFlags & D3D11_BIND_VIDEO_ENCODER) { // some drivers reject VP output on encoder-bound textures
				SAFE_RELEASE(v->nv12[i], ID3D11Texture2D);
				td.BindFlags = D3D11_BIND_RENDER_TARGET;
				if (SUCCEEDED(ID3D11Device_CreateTexture2D(v->dev, &td, NULL, &v->nv12[i])))
					hr = ID3D11VideoDevice_CreateVideoProcessorOutputView(v->vdev, (ID3D11Resource *)v->nv12[i], v->vpe, &od, &v->vout[i]);
			}
		}
		if (FAILED(hr)) {
			WPR_DBG("video: VP output view failed 0x%08lx", (unsigned long)hr);
			vp_free(v);
			return 0;
		}
	}
	ID3D11VideoContext *c = v->vctx;
	ID3D11VideoContext_VideoProcessorSetStreamFrameFormat(c, v->vp, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
	ID3D11VideoContext_VideoProcessorSetStreamAutoProcessingMode(c, v->vp, 0, FALSE);
	ID3D11VideoContext_VideoProcessorSetStreamOutputRate(c, v->vp, 0, D3D11_VIDEO_PROCESSOR_OUTPUT_RATE_NORMAL, TRUE, NULL);
	RECT src = {0, 0, v->sw, v->sh};
	int dw, dh;
	desk_dims(v, &dw, &dh);
	RECT dst;
	fit_rect(dw, dh, v->enc_w, v->enc_h, &dst);
	RECT full = {0, 0, v->enc_w, v->enc_h};
	ID3D11VideoContext_VideoProcessorSetStreamSourceRect(c, v->vp, 0, TRUE, &src);
	ID3D11VideoContext_VideoProcessorSetStreamDestRect(c, v->vp, 0, TRUE, &dst);
	ID3D11VideoContext_VideoProcessorSetOutputTargetRect(c, v->vp, TRUE, &full);
	D3D11_VIDEO_COLOR bg;
	ZeroMemory(&bg, sizeof bg);
	bg.RGBA.A = 1.0f;
	ID3D11VideoContext_VideoProcessorSetOutputBackgroundColor(c, v->vp, FALSE, &bg);
	ID3D11VideoContext1 *c1 = NULL;
	if (SUCCEEDED(ID3D11VideoContext_QueryInterface(c, &IID_ID3D11VideoContext1, (void **)&c1)) && c1) {
		ID3D11VideoContext1_VideoProcessorSetStreamColorSpace1(c1, v->vp, 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
		ID3D11VideoContext1_VideoProcessorSetOutputColorSpace1(c1, v->vp, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
		ID3D11VideoContext1_Release(c1);
	} else {
		D3D11_VIDEO_PROCESSOR_COLOR_SPACE in, out;
		ZeroMemory(&in, sizeof in);
		ZeroMemory(&out, sizeof out);
		in.RGB_Range = 0; // full
		in.YCbCr_Matrix = 1;
		in.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
		out.RGB_Range = 0;
		out.YCbCr_Matrix = 1; // BT.709
		out.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
		ID3D11VideoContext_VideoProcessorSetStreamColorSpace(c, v->vp, 0, &in);
		ID3D11VideoContext_VideoProcessorSetOutputColorSpace(c, v->vp, &out);
	}
	if (v->rot == DXGI_MODE_ROTATION_ROTATE90 || v->rot == DXGI_MODE_ROTATION_ROTATE180 || v->rot == DXGI_MODE_ROTATION_ROTATE270) {
		D3D11_VIDEO_PROCESSOR_CAPS caps;
		ZeroMemory(&caps, sizeof caps);
		ID3D11VideoProcessorEnumerator_GetVideoProcessorCaps(v->vpe, &caps);
		if (caps.FeatureCaps & D3D11_VIDEO_PROCESSOR_FEATURE_CAPS_ROTATION) {
			D3D11_VIDEO_PROCESSOR_ROTATION r = v->rot == DXGI_MODE_ROTATION_ROTATE90    ? D3D11_VIDEO_PROCESSOR_ROTATION_90
			                                   : v->rot == DXGI_MODE_ROTATION_ROTATE180 ? D3D11_VIDEO_PROCESSOR_ROTATION_180
			                                                                            : D3D11_VIDEO_PROCESSOR_ROTATION_270;
			ID3D11VideoContext_VideoProcessorSetStreamRotation(c, v->vp, 0, TRUE, r);
		} else {
			WPR_DBG("video: video processor cannot rotate; rotated output will be sideways");
		}
	}
	v->vp_w = v->sw;
	v->vp_h = v->sh;
	v->vp_fmt = v->dfmt;
	v->vp_rot = v->rot;
	WPR_DBG("video: video processor %dx%d -> %dx%d (content %ld,%ld %ldx%ld) rot=%d", v->sw, v->sh, v->enc_w, v->enc_h, dst.left, dst.top,
	        dst.right - dst.left, dst.bottom - dst.top, (int)v->rot);
	return 1;
}

static ID3D11VideoProcessorInputView *vp_input(video *v, ID3D11Texture2D *t) {
	ID3D11VideoProcessorInputView **slot = t == v->comp ? &v->vin_comp : &v->vin_desk;
	if (!*slot) {
		D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC d;
		ZeroMemory(&d, sizeof d);
		d.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
		HRESULT hr = ID3D11VideoDevice_CreateVideoProcessorInputView(v->vdev, (ID3D11Resource *)t, v->vpe, &d, slot);
		if (FAILED(hr)) WPR_DBG("video: input view failed 0x%08lx", (unsigned long)hr);
	}
	return *slot;
}

static int vp_blt(video *v, ID3D11Texture2D *src, int idx) {
	if (!vp_ensure(v)) return 0;
	ID3D11VideoProcessorInputView *iv = vp_input(v, src);
	if (!iv) return 0;
	D3D11_VIDEO_PROCESSOR_STREAM st;
	ZeroMemory(&st, sizeof st);
	st.Enable = TRUE;
	st.pInputSurface = iv;
	HRESULT hr = ID3D11VideoContext_VideoProcessorBlt(v->vctx, v->vp, v->vout[idx], 0, 1, &st);
	if (FAILED(hr)) {
		WPR_DBG("video: VideoProcessorBlt failed 0x%08lx", (unsigned long)hr);
		if (dxgi_fatal(hr)) v->lost = 1;
		return 0;
	}
	return 1;
}

// ---------------------------------------------------------------------------
// CPU fallback conversion (no video processor): BGRA -> NV12 BT.709 limited

static void cpu_convert(video *v, const uint8_t *src, size_t pitch, uint8_t *dst) {
	int ew = v->enc_w, eh = v->enc_h, SW = v->sw, SH = v->sh;
	int dw, dh;
	desk_dims(v, &dw, &dh);
	RECT r;
	fit_rect(dw, dh, ew, eh, &r);
	int rw = r.right - r.left, rh = r.bottom - r.top;
	uint8_t *Y = dst, *UV = dst + (size_t)ew * eh;
	if (rw != ew || rh != eh) {
        memset(Y, 16, (size_t)ew * eh);
        memset(UV, 128, (size_t)ew * eh / 2);
    }
	size_t *ax = malloc(sizeof(size_t) * (size_t)rw), *by = malloc(sizeof(size_t) * (size_t)rh);
	if (!ax || !by) {
		free(ax);
		free(by);
		return;
	}
	for (int x = 0; x < rw; x++) {
		int d = (int)((int64_t)x * dw / rw);
		switch (v->rot) {
		case DXGI_MODE_ROTATION_ROTATE90: ax[x] = (size_t)(SH - 1 - d) * pitch; break;
		case DXGI_MODE_ROTATION_ROTATE180: ax[x] = (size_t)(SW - 1 - d) * 4; break;
		case DXGI_MODE_ROTATION_ROTATE270: ax[x] = (size_t)d * pitch; break;
		default: ax[x] = (size_t)d * 4; break;
		}
	}
	for (int y = 0; y < rh; y++) {
		int d = (int)((int64_t)y * dh / rh);
		switch (v->rot) {
		case DXGI_MODE_ROTATION_ROTATE90: by[y] = (size_t)d * 4; break;
		case DXGI_MODE_ROTATION_ROTATE180: by[y] = (size_t)(SH - 1 - d) * pitch; break;
		case DXGI_MODE_ROTATION_ROTATE270: by[y] = (size_t)(SW - 1 - d) * 4; break;
		default: by[y] = (size_t)d * pitch; break;
		}
	}
	for (int y = 0; y < rh; y += 2) {
		uint8_t *y0 = Y + (size_t)(r.top + y) * ew + r.left;
		uint8_t *y1 = y0 + ew;
		uint8_t *uv = UV + (size_t)((r.top + y) / 2) * ew + r.left;
		int yy1 = y + 1 < rh ? y + 1 : y;
		for (int x = 0; x < rw; x += 2) {
			int xx1 = x + 1 < rw ? x + 1 : x;
			const uint8_t *p00 = src + ax[x] + by[y], *p01 = src + ax[xx1] + by[y];
			const uint8_t *p10 = src + ax[x] + by[yy1], *p11 = src + ax[xx1] + by[yy1];
			const uint8_t *pp[4] = {p00, p01, p10, p11};
			int sb = 0, sg = 0, sr = 0;
			for (int k = 0; k < 4; k++) {
				int b = pp[k][0], g = pp[k][1], rr = pp[k][2];
				sb += b;
				sg += g;
				sr += rr;
				uint8_t yv = (uint8_t)(16 + ((47 * rr + 157 * g + 16 * b + 128) >> 8));
				if (k == 0) y0[x] = yv;
				else if (k == 1 && x + 1 < rw) y0[x + 1] = yv;
				else if (k == 2 && y + 1 < rh) y1[x] = yv;
				else if (k == 3 && x + 1 < rw && y + 1 < rh) y1[x + 1] = yv;
			}
			sb = (sb + 2) >> 2;
			sg = (sg + 2) >> 2;
			sr = (sr + 2) >> 2;
			int u = 128 + ((-26 * sr - 87 * sg + 112 * sb + 128) >> 8);
			int vv = 128 + ((112 * sr - 102 * sg - 10 * sb + 128) >> 8);
			uv[x] = (uint8_t)(u < 0 ? 0 : (u > 255 ? 255 : u));
			uv[x + 1] = (uint8_t)(vv < 0 ? 0 : (vv > 255 ? 255 : vv));
		}
	}
	free(ax);
	free(by);
}

static int stage_ensure(video *v, int nv12) {
	int w = nv12 ? v->enc_w : v->sw, h = nv12 ? v->enc_h : v->sh;
	if (v->stage) {
		D3D11_TEXTURE2D_DESC d;
		ID3D11Texture2D_GetDesc(v->stage, &d);
		if (v->stage_nv12 == nv12 && (int)d.Width == w && (int)d.Height == h && (nv12 || d.Format == v->dfmt)) return 1;
		SAFE_RELEASE(v->stage, ID3D11Texture2D);
	}
	D3D11_TEXTURE2D_DESC td;
	ZeroMemory(&td, sizeof td);
	td.Width = (UINT)w;
	td.Height = (UINT)h;
	td.MipLevels = 1;
	td.ArraySize = 1;
	td.Format = nv12 ? DXGI_FORMAT_NV12 : v->dfmt;
	td.SampleDesc.Count = 1;
	td.Usage = D3D11_USAGE_STAGING;
	td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
	if (FAILED(ID3D11Device_CreateTexture2D(v->dev, &td, NULL, &v->stage))) return 0;
	v->stage_nv12 = nv12;
	return 1;
}

static HRESULT make_cpu_sample(video *v, ID3D11Texture2D *src, IMFSample **out) {
	DWORD size = (DWORD)v->enc_w * (DWORD)v->enc_h * 3 / 2;
	IMFMediaBuffer *mb = NULL;
	HRESULT hr = MFCreateMemoryBuffer(size, &mb);
	if (FAILED(hr)) return hr;
	BYTE *dst = NULL;
	hr = IMFMediaBuffer_Lock(mb, &dst, NULL, NULL);
	if (FAILED(hr)) {
		IMFMediaBuffer_Release(mb);
		return hr;
	}
	int done = 0;
	if (v->has_vp && vp_blt(v, src, 0) && stage_ensure(v, 1)) {
		ID3D11DeviceContext_CopyResource(v->ctx, (ID3D11Resource *)v->stage, (ID3D11Resource *)v->nv12[0]);
		D3D11_MAPPED_SUBRESOURCE m;
		if (SUCCEEDED(ID3D11DeviceContext_Map(v->ctx, (ID3D11Resource *)v->stage, 0, D3D11_MAP_READ, 0, &m))) {
			const uint8_t *s = m.pData;
			for (int y = 0; y < v->enc_h; y++) memcpy(dst + (size_t)y * v->enc_w, s + (size_t)y * m.RowPitch, (size_t)v->enc_w);
			const uint8_t *suv = s + (size_t)m.RowPitch * v->enc_h;
			uint8_t *duv = dst + (size_t)v->enc_w * v->enc_h;
			for (int y = 0; y < v->enc_h / 2; y++) memcpy(duv + (size_t)y * v->enc_w, suv + (size_t)y * m.RowPitch, (size_t)v->enc_w);
			ID3D11DeviceContext_Unmap(v->ctx, (ID3D11Resource *)v->stage, 0);
			done = 1;
		}
	}
	if (!done && stage_ensure(v, 0)) {
		if (v->has_vp) {
			WPR_DBG("video: GPU NV12 readback unavailable, converting on the CPU");
			v->has_vp = 0;
		}
		ID3D11DeviceContext_CopyResource(v->ctx, (ID3D11Resource *)v->stage, (ID3D11Resource *)src);
		D3D11_MAPPED_SUBRESOURCE m;
		if (SUCCEEDED(ID3D11DeviceContext_Map(v->ctx, (ID3D11Resource *)v->stage, 0, D3D11_MAP_READ, 0, &m))) {
			cpu_convert(v, m.pData, m.RowPitch, dst);
			ID3D11DeviceContext_Unmap(v->ctx, (ID3D11Resource *)v->stage, 0);
			done = 1;
		}
	}
	IMFMediaBuffer_Unlock(mb);
	if (!done) {
		IMFMediaBuffer_Release(mb);
		return E_FAIL;
	}
	IMFMediaBuffer_SetCurrentLength(mb, size);
	IMFSample *s = NULL;
	hr = MFCreateSample(&s);
	if (SUCCEEDED(hr)) hr = IMFSample_AddBuffer(s, mb);
	IMFMediaBuffer_Release(mb);
	if (FAILED(hr)) {
		if (s) IMFSample_Release(s);
		return hr;
	}
	*out = s;
	return S_OK;
}

static HRESULT make_tex_sample(ID3D11Texture2D *tex, IMFSample **out) {
	IMFMediaBuffer *mb = NULL;
	HRESULT hr = MFCreateDXGISurfaceBuffer(&IID_ID3D11Texture2D, (IUnknown *)tex, 0, FALSE, &mb);
	if (FAILED(hr)) return hr;
	IMF2DBuffer *b2 = NULL;
	if (SUCCEEDED(IMFMediaBuffer_QueryInterface(mb, &IID_IMF2DBuffer, (void **)&b2)) && b2) {
		DWORD len = 0;
		if (SUCCEEDED(IMF2DBuffer_GetContiguousLength(b2, &len))) IMFMediaBuffer_SetCurrentLength(mb, len);
		IMF2DBuffer_Release(b2);
	}
	IMFSample *s = NULL;
	hr = MFCreateSample(&s);
	if (SUCCEEDED(hr)) hr = IMFSample_AddBuffer(s, mb);
	IMFMediaBuffer_Release(mb);
	if (FAILED(hr)) {
		if (s) IMFSample_Release(s);
		return hr;
	}
	*out = s;
	return S_OK;
}

// ---------------------------------------------------------------------------
// encode one frame from v->desk

static int can_submit(video *v) {
	if (!v->mft || !v->have_desk) return 0;
	if (v->async && v->need_input <= 0) return 0;
	// Cap in-flight frames to 2 (1 encoding + 1 queued) to avoid multi-frame GPU latency buildup.
	if (v->hw_input && meta_inflight(v) >= 2) return 0;
	AcquireSRWLockShared(&v->cb_lock);
    int ready=!v->dead && !v->stop && wprVideoReady(v->handle);
    ReleaseSRWLockShared(&v->cb_lock);
    return ready;
}

// 1 = submitted, 0 = encoder busy (retry), -1 = failed (frame dropped)
static int encode_frame(video *v, int64_t cap_us) {
	ID3D11Texture2D *src = composite(v);
	IMFSample *s = NULL;
	HRESULT hr;
	if (v->hw_input) {
		if (!vp_ensure(v)) return -1;
		int i = v->ring_i;
		if (!vp_blt(v, src, i)) return -1;
		v->ring_i = (v->ring_i + 1) % v->nring;
		hr = make_tex_sample(v->nv12[i], &s);
	} else {
		hr = make_cpu_sample(v, src, &s);
	}
	if (FAILED(hr) || !s) {
		WPR_DBG("video: sample creation failed 0x%08lx", (unsigned long)hr);
		return -1;
	}
	int64_t ts = cap_us * 10;
	if (ts <= v->last_ts) ts = v->last_ts + 1;
	v->last_ts = ts;
	IMFSample_SetSampleTime(s, ts);
	IMFSample_SetSampleDuration(s, v->frame_dur);
	int key = 0;
	if (InterlockedExchange(&v->want_key, 0)) {
		key = 1;
		InterlockedExchange(&v->key_wait_frames, 1);
		HRESULT kh = capi_u32(v, &WPR_CAPI_ForceKeyFrame, 1);
		if (FAILED(kh)) {
			WPR_DBG("video: ForceKeyFrame failed 0x%08lx", (unsigned long)kh);
			InterlockedExchange(&v->key_wait_frames, 0);
			v->force_failed = 1;
		}
	}
	int64_t now = wpr_now_us();
	meta_push(v, ts, cap_us, now);
	if (v->async) InterlockedDecrement(&v->need_input);
	hr = IMFTransform_ProcessInput(v->mft, v->in_id, s, 0);
	IMFSample_Release(s);
	if (FAILED(hr)) {
		meta_remove(v, ts);
		if (key) InterlockedExchange(&v->want_key, 1);
		if (hr == MF_E_NOTACCEPTING) {
			if (!v->async) process_output(v);
			return 0;
		}
		WPR_DBG("video: ProcessInput failed 0x%08lx", (unsigned long)hr);
		return -1;
	}
	if (!v->async) process_output(v);
	return 1;
}

// ---------------------------------------------------------------------------
// duplication

static void dupl_release(video *v) {
	if (v->dupl) {
		if (v->held) IDXGIOutputDuplication_ReleaseFrame(v->dupl);
		IDXGIOutputDuplication_Release(v->dupl);
		v->dupl = NULL;
	}
	v->held = 0;
}

static IDXGIOutput *find_output(IDXGIAdapter1 *ad, const WCHAR *name, DXGI_OUTPUT_DESC *od) {
	for (UINT k = 0;; k++) {
		IDXGIOutput *o = NULL;
		if (FAILED(IDXGIAdapter1_EnumOutputs(ad, k, &o)) || !o) return NULL;
		DXGI_OUTPUT_DESC d;
		if (SUCCEEDED(IDXGIOutput_GetDesc(o, &d)) && d.AttachedToDesktop && wcscmp(d.DeviceName, name) == 0) {
			if (od) *od = d;
			return o;
		}
		IDXGIOutput_Release(o);
	}
}

static void hdr_white_target(video *v) {
	UINT32 paths = 0, modes = 0;
	memset(&v->white_info, 0, sizeof(v->white_info));
	v->white_scale = 203.f / 80.f; // reference white if the display doesn't report one
	v->next_white_poll = 0;
	if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &paths, &modes) != ERROR_SUCCESS || !paths || !modes || paths > 256 ||
	    modes > 1024)
		return;
	DISPLAYCONFIG_PATH_INFO *p = calloc(paths, sizeof(*p));
	DISPLAYCONFIG_MODE_INFO *m = calloc(modes, sizeof(*m));
	if (p && m && QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &paths, p, &modes, m, NULL) == ERROR_SUCCESS) {
		for (UINT32 i = 0; i < paths; i++) {
			DISPLAYCONFIG_SOURCE_DEVICE_NAME source = {0};
			source.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
			source.header.size = sizeof(source);
			source.header.adapterId = p[i].sourceInfo.adapterId;
			source.header.id = p[i].sourceInfo.id;
			if (DisplayConfigGetDeviceInfo(&source.header) != ERROR_SUCCESS ||
			    _wcsicmp(source.viewGdiDeviceName, v->dev_name) != 0)
				continue;
			v->white_info.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL;
			v->white_info.header.size = sizeof(v->white_info);
			v->white_info.header.adapterId = p[i].targetInfo.adapterId;
			v->white_info.header.id = p[i].targetInfo.id;
			break;
		}
	}
	free(p);
	free(m);
}

static float hdr_white_scale(video *v) {
	int64_t now = wpr_now_us();
	if (v->white_info.header.size && now >= v->next_white_poll) {
		v->next_white_poll = now + 3000000;
		if (DisplayConfigGetDeviceInfo(&v->white_info.header) == ERROR_SUCCESS && v->white_info.SDRWhiteLevel >= 500 &&
		    v->white_info.SDRWhiteLevel <= 125000)
			v->white_scale = v->white_info.SDRWhiteLevel / 1000.f;
	}
	return v->white_scale;
}

static HRESULT dupl_create(video *v) {
	dupl_release(v);
	DXGI_OUTPUT_DESC od;
	IDXGIOutput *o = find_output(v->adapter, v->dev_name, &od);
	if (!o)
		return DXGI_ERROR_NOT_FOUND;
	int hdr = 0;
	IDXGIOutput6 *o6 = NULL;
	if (SUCCEEDED(IDXGIOutput_QueryInterface(o, &IID_IDXGIOutput6, (void **)&o6))) {
		DXGI_OUTPUT_DESC1 d;
		hdr = SUCCEEDED(IDXGIOutput6_GetDesc1(o6, &d)) && (d.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020 ||
		                                                   d.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709);
		IDXGIOutput6_Release(o6);
	}
	InterlockedExchange(&v->color_mode, hdr ? 2 : 0);
	hdr = hdr && !v->force_bgra;
	if (hdr)
		hdr_white_target(v);
	HRESULT hr = E_FAIL;
	for (int attempt = 0; attempt < 2; attempt++) {
		IDXGIOutput5 *o5 = NULL;
		if (SUCCEEDED(IDXGIOutput_QueryInterface(o, &IID_IDXGIOutput5, (void **)&o5)) && o5) {
			const DXGI_FORMAT fmts[] = {DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM};
			hr = IDXGIOutput5_DuplicateOutput1(o5, (IUnknown *)v->dev, 0, hdr ? 2 : 1, hdr ? fmts : fmts + 1, &v->dupl);
			IDXGIOutput5_Release(o5);
		}
		if (!v->dupl) {
			IDXGIOutput1 *o1 = NULL;
			if (SUCCEEDED(IDXGIOutput_QueryInterface(o, &IID_IDXGIOutput1, (void **)&o1)) && o1) {
				hr = IDXGIOutput1_DuplicateOutput(o1, (IUnknown *)v->dev, &v->dupl);
				IDXGIOutput1_Release(o1);
			}
		}
		if (v->dupl || hr != E_ACCESSDENIED)
			break;
		if (!wpr_attach_input_desktop())
			break; // secure desktop and we are not SYSTEM
	}
	IDXGIOutput_Release(o);
	if (!v->dupl)
		return FAILED(hr) ? hr : E_FAIL;
	DXGI_OUTDUPL_DESC dd;
	IDXGIOutputDuplication_GetDesc(v->dupl, &dd);
	v->rot = dd.Rotation;
	v->out_w = od.DesktopCoordinates.right - od.DesktopCoordinates.left;
	v->out_h = od.DesktopCoordinates.bottom - od.DesktopCoordinates.top;
	WPR_DBG("video: duplicating %ls %dx%d rot=%d sysmem=%d", v->dev_name, v->out_w, v->out_h, (int)dd.Rotation,
	        dd.DesktopImageInSystemMemory);
	return S_OK;
}

static HRESULT desk_ensure(video *v, ID3D11Texture2D *src) {
	D3D11_TEXTURE2D_DESC d;
	ID3D11Texture2D_GetDesc(src, &d);
	if (d.Format == DXGI_FORMAT_R16G16B16A16_FLOAT && v->force_bgra)
		return E_FAIL;
	if (v->desk && (int)d.Width == v->sw && (int)d.Height == v->sh && d.Format == v->capture_fmt)
		return S_OK;
	wpr_hdr_free(v->hdr);
	v->hdr = NULL;
	SAFE_RELEASE(v->vin_desk, ID3D11VideoProcessorInputView);
	SAFE_RELEASE(v->vin_comp, ID3D11VideoProcessorInputView);
	SAFE_RELEASE(v->comp_rtv, ID3D11RenderTargetView);
	SAFE_RELEASE(v->comp, ID3D11Texture2D);
	SAFE_RELEASE(v->desk, ID3D11Texture2D);
	v->have_desk = 0;
	D3D11_TEXTURE2D_DESC n;
	ZeroMemory(&n, sizeof n);
	n.Width = d.Width;
	n.Height = d.Height;
	n.MipLevels = 1;
	n.ArraySize = 1;
	n.Format = d.Format == DXGI_FORMAT_R16G16B16A16_FLOAT ? DXGI_FORMAT_B8G8R8A8_UNORM : d.Format;
	n.SampleDesc.Count = 1;
	n.Usage = D3D11_USAGE_DEFAULT;
	n.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
	HRESULT hr = ID3D11Device_CreateTexture2D(v->dev, &n, NULL, &v->desk);
	if (FAILED(hr)) {
		n.BindFlags = D3D11_BIND_SHADER_RESOURCE;
		hr = ID3D11Device_CreateTexture2D(v->dev, &n, NULL, &v->desk);
	}
	if (FAILED(hr)) {
		WPR_DBG("video: desktop copy texture failed 0x%08lx", (unsigned long)hr);
		if (dxgi_fatal(hr))
			v->lost = 1;
		return hr;
	}
	v->sw = (int)d.Width;
	v->sh = (int)d.Height;
	v->dfmt = n.Format;
	v->capture_fmt = d.Format;
	if (d.Format == DXGI_FORMAT_R16G16B16A16_FLOAT) {
		if (v->white_scale <= 0.f)
			hdr_white_target(v);
		v->hdr = wpr_hdr_new(v->dev, v->desk);
		if (!v->hdr) {
			v->force_bgra = 1;
			dupl_release(v);
			return E_FAIL;
		}
		InterlockedExchange(&v->color_mode, 1);
	}
	WPR_DBG("video: desktop surface %dx%d format %d", v->sw, v->sh, (int)d.Format);
	return S_OK;
}

// ---------------------------------------------------------------------------
// setup / teardown

static void pipeline_free(video *v) {
	enc_free(v);
	dupl_release(v);
	cur_free(v);
	vp_free(v);
	for (int i = 0; i < RING; i++) SAFE_RELEASE(v->nv12[i], ID3D11Texture2D);
	SAFE_RELEASE(v->stage, ID3D11Texture2D);
	SAFE_RELEASE(v->comp_rtv, ID3D11RenderTargetView);
	SAFE_RELEASE(v->comp, ID3D11Texture2D);
	wpr_hdr_free(v->hdr); v->hdr=NULL;
    SAFE_RELEASE(v->desk, ID3D11Texture2D);
	SAFE_RELEASE(v->vctx, ID3D11VideoContext);
	SAFE_RELEASE(v->vdev, ID3D11VideoDevice);
	SAFE_RELEASE(v->mgr, IMFDXGIDeviceManager);
	if (v->ctx) {
		ID3D11DeviceContext_ClearState(v->ctx);
		ID3D11DeviceContext_Flush(v->ctx);
		ID3D11DeviceContext_Release(v->ctx);
		v->ctx = NULL;
	}
	SAFE_RELEASE(v->dev, ID3D11Device);
	SAFE_RELEASE(v->adapter, IDXGIAdapter1);
	v->have_desk = 0;
	v->sw = v->sh = 0;
	v->has_vp = v->hw_input = 0;
	v->ring_i = 0;
	ZeroMemory(&v->cur, sizeof v->cur);
}

static HRESULT open_device(video *v, IDXGIAdapter1 *ad) {
	static const D3D_FEATURE_LEVEL fls[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0,
	                                        D3D_FEATURE_LEVEL_9_3};
	UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
	HRESULT hr = E_FAIL;
	for (int attempt = 0; attempt < 3; attempt++) {
		const D3D_FEATURE_LEVEL *l = attempt == 1 ? fls + 1 : fls; // 11_1 unknown on old runtimes
		UINT nl = attempt == 1 ? 4 : 5;
		UINT f = attempt == 2 ? D3D11_CREATE_DEVICE_BGRA_SUPPORT : flags;
		hr = D3D11CreateDevice((IDXGIAdapter *)ad, D3D_DRIVER_TYPE_UNKNOWN, NULL, f, l, nl, D3D11_SDK_VERSION, &v->dev, &v->fl, &v->ctx);
		if (SUCCEEDED(hr)) break;
	}
	if (FAILED(hr)) return hr;
	ID3D11Multithread *mt = NULL;
	if (SUCCEEDED(ID3D11Device_QueryInterface(v->dev, &IID_ID3D11Multithread, (void **)&mt)) && mt) {
		ID3D11Multithread_SetMultithreadProtected(mt, TRUE);
		ID3D11Multithread_Release(mt);
	} else if (SUCCEEDED(ID3D11DeviceContext_QueryInterface(v->ctx, &IID_ID3D11Multithread, (void **)&mt)) && mt) {
		ID3D11Multithread_SetMultithreadProtected(mt, TRUE);
		ID3D11Multithread_Release(mt);
	}
	// Keep our GPU work ahead of games that saturate the GPU (silently ignored without privileges).
	IDXGIDevice *dd = NULL;
	if (SUCCEEDED(ID3D11Device_QueryInterface(v->dev, &IID_IDXGIDevice, (void **)&dd)) && dd) {
		HRESULT gp = IDXGIDevice_SetGPUThreadPriority(dd, 7);
		WPR_DBG("video: SetGPUThreadPriority(7) 0x%08lx", (unsigned long)gp);
		IDXGIDevice_Release(dd);
	}
	return S_OK;
}

static int adapter_has_output(IDXGIAdapter1 *ad, const WCHAR *name) {
	IDXGIOutput *o = find_output(ad, name, NULL);
	if (!o) return 0;
	IDXGIOutput_Release(o);
	return 1;
}

static int video_setup(video *v, char *err, int errlen) {
	wpr_output_info outs[16];
	int n = wpr_enum_outputs(outs, 16);
	const wpr_output_info *t = NULL;
	for (int i = 0; i < n && !t && v->dev_name[0]; i++)
		if (wcscmp(outs[i].dev, v->dev_name) == 0) t = &outs[i];
	for (int i = 0; i < n && !t && !v->dev_name[0]; i++)
		if (outs[i].id == v->cfg.display_id) t = &outs[i];
	for (int i = 0; i < n && !t; i++)
		if (outs[i].primary) t = &outs[i];
	if (!t && n) t = &outs[0];
	if (!t) {
		wpr_set_err(err, errlen, "no display attached to the desktop");
		return 0;
	}
	lstrcpynW(v->dev_name, t->dev, 32);
	v->out_w = t->rect.right - t->rect.left;
	v->out_h = t->rect.bottom - t->rect.top;

	IDXGIFactory1 *f = NULL;
	HRESULT hr = CreateDXGIFactory1(&IID_IDXGIFactory1, (void **)&f);
	if (FAILED(hr) || !f) {
		wpr_set_err(err, errlen, "CreateDXGIFactory1 failed (0x%08lx)", (unsigned long)hr);
		return 0;
	}
	HRESULT last = DXGI_ERROR_NOT_FOUND;
	// The enumerating adapter first; on hybrid laptops the output may only be duplicable on another one.
	for (int pass = 0; pass < 2 && !v->dev; pass++) {
		for (UINT a = 0; !v->dev; a++) {
			IDXGIAdapter1 *ad = NULL;
			if (FAILED(IDXGIFactory1_EnumAdapters1(f, a, &ad)) || !ad) break;
			if ((pass == 0) != ((int)a == t->adapter) || !adapter_has_output(ad, v->dev_name)) {
				IDXGIAdapter1_Release(ad);
				continue;
			}
			hr = open_device(v, ad);
			if (SUCCEEDED(hr)) {
				v->adapter = ad;
				hr = dupl_create(v);
				if (hr == DXGI_ERROR_UNSUPPORTED) { // wrong GPU for this output
					WPR_DBG("video: duplication unsupported on adapter %u, trying others", a);
					v->adapter = NULL;
					SAFE_RELEASE(v->ctx, ID3D11DeviceContext);
					SAFE_RELEASE(v->dev, ID3D11Device);
				} else if (FAILED(hr)) {
					WPR_DBG("video: duplication not available yet (0x%08lx), will retry", (unsigned long)hr);
				}
			}
			last = hr;
			if (!v->dev) IDXGIAdapter1_Release(ad);
		}
	}
	IDXGIFactory1_Release(f);
	if (!v->dev) {
		wpr_set_err(err, errlen, "desktop duplication failed (0x%08lx)", (unsigned long)last);
		return 0;
	}
	DXGI_ADAPTER_DESC1 ad1;
	ZeroMemory(&ad1, sizeof ad1);
	IDXGIAdapter1_GetDesc1(v->adapter, &ad1);
	v->luid = ad1.AdapterLuid;
	if (wpr_debug) {
		char an[128];
		wpr_utf16_to_utf8(ad1.Description, an, sizeof an);
		WPR_DBG("video: adapter \"%s\" feature level 0x%x", an, (unsigned)v->fl);
	}

	if (!v->enc_w) {
		int w = v->cfg.width > 0 ? v->cfg.width : v->out_w;
		int h = v->cfg.height > 0 ? v->cfg.height : v->out_h;
		v->enc_w = (w < 64 ? 64 : w) & ~1;
		v->enc_h = (h < 64 ? 64 : h) & ~1;
	}

	// GPU colour conversion available?
	v->has_vp = 0;
	if (SUCCEEDED(ID3D11Device_QueryInterface(v->dev, &IID_ID3D11VideoDevice, (void **)&v->vdev)) && v->vdev &&
	    SUCCEEDED(ID3D11DeviceContext_QueryInterface(v->ctx, &IID_ID3D11VideoContext, (void **)&v->vctx)) && v->vctx) {
		ID3D11VideoProcessorEnumerator *e = NULL;
		if (SUCCEEDED(make_vpe(v, v->out_w, v->out_h, DXGI_FORMAT_B8G8R8A8_UNORM, &e))) {
			v->has_vp = 1;
			ID3D11VideoProcessorEnumerator_Release(e);
		}
	}
	if (!v->has_vp) WPR_DBG("video: no D3D11 video processor, CPU conversion path");

	int force_sw = env_int("WPR_FORCE_SW", 0);
	int ok = 0;
	if (v->has_vp && !force_sw) ok = enc_try(v, 1);
	if (!ok && v->hevc) {
		wpr_set_err(err, errlen, "no usable hardware HEVC encoder on this GPU");
		return 0;
	}
	if (!ok) ok = enc_try(v, 0);
	if (!ok) {
		wpr_set_err(err, errlen, "no usable H.264 encoder (Media Foundation)");
		return 0;
	}
	return 1;
}

// ---------------------------------------------------------------------------
// capture thread

static void video_loop(video *v) {
	int64_t interval = 1000000 / v->fps;
	int64_t min_gap = interval * 92 / 100;
	int64_t last_enc = 0, dirty_cap = 0, next_retry = 0;
	int dirty = 0, fails = 0;
	while (!v->stop) {
		LONG nfps = InterlockedExchange(&v->new_fps, 0);
		if (nfps > 0 && nfps != v->fps) {
			v->fps = (int)nfps;
			v->frame_dur = 10000000 / v->fps;
			interval = 1000000 / v->fps;
			min_gap = interval * 92 / 100;
			WPR_DBG("video: fps -> %d (seamless)", v->fps);
		}
		if (v->force_failed && !v->lost) {
			int hw = v->hw_input;
			WPR_DBG("video: restarting encoder for a keyframe");
			enc_free(v);
			v->force_failed = 0;
			if (!enc_try(v, hw)) v->lost = 1;
			continue;
		}
		if (v->lost || fails > 30) {
			WPR_DBG("video: rebuilding pipeline (lost=%d fails=%d)", v->lost, fails);
			pipeline_free(v);
			v->lost = v->force_failed = 0;
			fails = 0;
			dirty = 0;
			char e[256];
			while (!v->stop && !video_setup(v, e, sizeof e)) {
				WPR_DBG("video: rebuild failed: %s", e);
				pipeline_free(v);
				for (int i = 0; i < 20 && !v->stop; i++) Sleep(50);
			}
			v->key_req_us = wpr_now_us();
			InterlockedExchange(&v->want_key, 1);
			continue;
		}
		LONG kb = InterlockedExchange(&v->new_kbps, 0);
		if (kb > 0 && kb != v->kbps) {
			v->kbps = kb;
			UINT32 bps = (UINT32)kb * 1000;
			HRESULT hr = capi_u32(v, &WPR_CAPI_MeanBitRate, bps);
			capi_u32(v, &WPR_CAPI_BufferSize, bps / 4 > 65536 ? bps / 4 : 65536);
			if (v->vbr) capi_u32(v, &WPR_CAPI_MaxBitRate, bps / 2 * 3);
			WPR_DBG("video: bitrate -> %ld kbps (0x%08lx)", kb, (unsigned long)hr);
		}
		int64_t now = wpr_now_us();
		if (!v->dupl) {
			if (now >= next_retry) {
				HRESULT hr = dupl_create(v);
				if (FAILED(hr)) {
					next_retry = now + 250000;
					if (dxgi_fatal(hr) || hr == DXGI_ERROR_UNSUPPORTED || hr == DXGI_ERROR_NOT_FOUND) v->lost = 1;
				}
			}
			if (!v->dupl) {
				// Desktop unavailable (secure desktop, mode change): still honour keyframe requests.
				if (v->want_key && v->have_desk && can_submit(v) && now - v->key_req_us >= 8000) {
					encode_frame(v, now);
					last_enc = now;
				}
				Sleep(5);
				continue;
			}
		}
		if (InterlockedExchange(&v->want_refresh,0) && !dirty && v->have_desk) {
            dirty=1; dirty_cap=now;
        }
        if (dirty && can_submit(v) && now - last_enc >= min_gap) {
			int r = encode_frame(v, dirty_cap);
			// 0 = encoder busy: keep the frame; an async MFT says when it accepts input again.
			if (r != 0) dirty = 0;
			if (r != 0 || !v->async) last_enc = now;
			fails = r < 0 ? fails + 1 : 0;
			continue;
		}
		if (!dirty && v->want_key && v->have_desk && now - v->key_req_us >= 8000) {
			dirty = 1; // static screen: re-encode the last frame as a keyframe promptly (8 ms)
			dirty_cap = now;
			continue;
		}
		int64_t t = 16000;
		if (dirty) {
			t = can_submit(v) ? last_enc + min_gap - now : 1000;
		} else if (v->want_key && v->have_desk) {
			int64_t k = v->key_req_us + 8000 - now;
			if (k < t) t = k;
		}
		if (t < 0) t = 0;
		UINT ms = (UINT)((t + 999) / 1000);
		if (v->held) { // released right before the next acquire (lets DWM batch updates)
			IDXGIOutputDuplication_ReleaseFrame(v->dupl);
			v->held = 0;
		}
		DXGI_OUTDUPL_FRAME_INFO fi;
		IDXGIResource *res = NULL;
		HRESULT hr = IDXGIOutputDuplication_AcquireNextFrame(v->dupl, ms, &fi, &res);
		if (hr == DXGI_ERROR_WAIT_TIMEOUT) continue;
		if (FAILED(hr)) {
			WPR_DBG("video: AcquireNextFrame 0x%08lx", (unsigned long)hr);
			dupl_release(v);
			if (dxgi_fatal(hr)) {
				v->lost = 1;
			} else {
				wpr_attach_input_desktop(); // ACCESS_LOST: desktop switch, mode change, UAC
				next_retry = 0;
			}
			continue;
		}
		v->held = 1;
		int64_t cap = wpr_now_us();
		int changed = 0;
		if (fi.LastPresentTime.QuadPart != 0 || !v->have_desk) {
			ID3D11Texture2D *tex = NULL;
			if (res && SUCCEEDED(IDXGIResource_QueryInterface(res, &IID_ID3D11Texture2D, (void **)&tex)) && tex) {
				if (SUCCEEDED(desk_ensure(v, tex))) {
					if (v->hdr) wpr_hdr_draw(v->hdr,v->ctx,tex,hdr_white_scale(v));
                    else ID3D11DeviceContext_CopyResource(v->ctx, (ID3D11Resource *)v->desk, (ID3D11Resource *)tex);
					v->have_desk = 1;
					changed = 1;
				}
				ID3D11Texture2D_Release(tex);
			}
		}
		if (v->dupl && fi.LastMouseUpdateTime.QuadPart != 0) {
			int was = v->cur.visible;
			v->cur.visible = fi.PointerPosition.Visible ? 1 : 0;
			v->cur.x = fi.PointerPosition.Position.x;
			v->cur.y = fi.PointerPosition.Position.y;
			if (v->cfg.show_cursor) {
				if (fi.PointerShapeBufferSize) {
					if (fi.PointerShapeBufferSize > v->ptr_cap) {
						uint8_t *nb = realloc(v->ptr_buf, fi.PointerShapeBufferSize);
						if (nb) {
							v->ptr_buf = nb;
							v->ptr_cap = fi.PointerShapeBufferSize;
						}
					}
					DXGI_OUTDUPL_POINTER_SHAPE_INFO si;
					UINT req = 0;
					if (v->ptr_cap >= fi.PointerShapeBufferSize &&
					    SUCCEEDED(IDXGIOutputDuplication_GetFramePointerShape(v->dupl, v->ptr_cap, v->ptr_buf, &req, &si)))
						cur_upload(v, &si, v->ptr_buf);
				}
				if (was || v->cur.visible) changed = 1;
			}
		}
		if (res) IDXGIResource_Release(res);
		if (changed) {
            InterlockedIncrement64(&v->changes);
			dirty = 1;
			dirty_cap = cap;
		}
	}
	if (v->held && v->dupl) {
		IDXGIOutputDuplication_ReleaseFrame(v->dupl);
		v->held = 0;
	}
}

typedef UINT(WINAPI *pfn_timeBeginPeriod)(UINT);

static DWORD WINAPI video_thread(LPVOID p) {
	video *v = p;
	HRESULT co = CoInitializeEx(NULL, COINIT_MULTITHREADED);
	wpr_boost_thread(L"Capture", THREAD_PRIORITY_HIGHEST);
	// 1 ms timer resolution so short AcquireNextFrame / pacing timeouts are honoured.
	pfn_timeBeginPeriod tbp = (pfn_timeBeginPeriod)(void *)wpr_sys_proc(L"winmm.dll", "timeBeginPeriod");
	pfn_timeBeginPeriod tep = (pfn_timeBeginPeriod)(void *)wpr_sys_proc(L"winmm.dll", "timeEndPeriod");
	if (tbp) tbp(1);
	if (!env_int("WPR_NO_GPU_PRIORITY", 0)) {
		pfn_D3DKMTSetProcessSchedulingPriorityClass sp =
		    (pfn_D3DKMTSetProcessSchedulingPriorityClass)(void *)wpr_sys_proc(L"gdi32.dll", "D3DKMTSetProcessSchedulingPriorityClass");
		if (sp) {
			LONG st = sp(GetCurrentProcess(), 4 /* D3DKMT_SCHEDULINGPRIORITYCLASS_HIGH */);
			WPR_DBG("video: GPU scheduling priority HIGH -> 0x%08lx", (unsigned long)st);
		}
	}
	char err[256] = {0};
	int ok = video_setup(v, err, sizeof err);
	if (!ok) {
		memcpy(v->err, err, sizeof v->err);
		pipeline_free(v);
		v->init_ok = 0;
		SetEvent(v->ready);
	} else {
		v->init_ok = 1;
		SetEvent(v->ready);
		video_loop(v);
		pipeline_free(v);
	}
	if (tep) tep(1);
	if (SUCCEEDED(co)) CoUninitialize();
	return 0;
}

static void video_destroy(video *v) {
	if (v->thread) CloseHandle(v->thread);
	if (v->ready) CloseHandle(v->ready);
	DeleteCriticalSection(&v->qlock);
	free(v->obuf);
	free(v->tbuf);
	free(v->nals);
	free(v->ptr_buf);
	free(v);
}

// ---------------------------------------------------------------------------
// public API

static int g_codec_cache[3] = {-1, -1, -1};

static int probe_mft(const GUID *sub, UINT32 flags, int verify_d3d11) {
	MFT_REGISTER_TYPE_INFO in = {MFMediaType_Video, MFVideoFormat_NV12};
	MFT_REGISTER_TYPE_INFO out = {MFMediaType_Video, *sub};
	IMFActivate **acts = NULL;
	UINT32 n = 0;
	HRESULT hr = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, &in, &out, &acts, &n);
	int ok = 0;
	if (SUCCEEDED(hr) && acts && n > 0) {
		if (!verify_d3d11) {
			ok = 1;
		} else {
			for (UINT32 i = 0; i < n && !ok; i++) {
				IMFTransform *t = NULL;
				if (SUCCEEDED(IMFActivate_ActivateObject(acts[i], &IID_IMFTransform, (void **)&t)) && t) {
					IMFAttributes *at = NULL;
					UINT32 aware = 0;
					if (SUCCEEDED(IMFTransform_GetAttributes(t, &at)) && at) {
						IMFAttributes_GetUINT32(at, &MF_SA_D3D11_AWARE, &aware);
						IMFAttributes_Release(at);
					}
					if (aware) ok = 1;
					IMFShutdown *sd = NULL;
					if (SUCCEEDED(IMFTransform_QueryInterface(t, &IID_IMFShutdown, (void **)&sd)) && sd) {
						IMFShutdown_Shutdown(sd);
						IMFShutdown_Release(sd);
					}
					IMFTransform_Release(t);
					IMFActivate_ShutdownObject(acts[i]);
				}
			}
		}
	}
	if (acts) {
		for (UINT32 i = 0; i < n; i++) IMFActivate_Release(acts[i]);
		CoTaskMemFree(acts);
	}
	return ok;
}

int wpr_codec_supported(int codec) {
	if (codec < 0 || codec > 2) return 0;
	if (codec == WPR_CODEC_AV1) return 0; // AV1 MFTs exist on new GPUs, but the OBU path is not implemented
	if (g_codec_cache[codec] >= 0) return g_codec_cache[codec];
	wpr_ensure_init();
	int com = wpr_com_enter();
	const GUID *sub = codec == WPR_CODEC_HEVC ? &MFVideoFormat_HEVC : &MFVideoFormat_H264;
	// For HEVC, verify a D3D11-aware hardware MFT actually activates (avoids false positives on Store/broken MFTs).
	int r = probe_mft(sub, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, codec == WPR_CODEC_HEVC);
	// H.264 always works: Microsoft's software encoder ships with Windows (except N editions without the Media Feature Pack).
	if (!r && codec == WPR_CODEC_H264) r = probe_mft(sub, MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER, 0);
	wpr_com_leave(com);
	g_codec_cache[codec] = r;
	return r;
}

int64_t wpr_video_start(const wpr_video_cfg *cfg, uintptr_t h, char *err, int errlen) {
	wpr_ensure_init();
	if (!cfg) {
		wpr_set_err(err, errlen, "no config");
		return 0;
	}
	if (cfg->codec == WPR_CODEC_AV1) {
		wpr_set_err(err, errlen, "AV1 encoding is not supported on Windows hosts");
		return 0;
	}
	video *v = calloc(1, sizeof *v);
	if (!v) {
		wpr_set_err(err, errlen, "out of memory");
		return 0;
	}
	v->handle = h;
	v->cfg = *cfg;
	v->hevc = cfg->codec == WPR_CODEC_HEVC;
	v->fps = cfg->fps > 0 ? (cfg->fps > 240 ? 240 : cfg->fps) : 60;
	v->kbps = cfg->bitrate_kbps > 0 ? cfg->bitrate_kbps : 8000;
	v->frame_dur = 10000000 / v->fps;
	InitializeSRWLock(&v->cb_lock);
	InitializeCriticalSection(&v->qlock);
	v->key_req_us = wpr_now_us();
	v->want_key = 1;
	v->ready = CreateEventW(NULL, TRUE, FALSE, NULL);
	v->thread = v->ready ? CreateThread(NULL, 0, video_thread, v, 0, NULL) : NULL;
	if (!v->thread) {
		wpr_set_err(err, errlen, "CreateThread failed");
		video_destroy(v);
		return 0;
	}
	if (WaitForSingleObject(v->ready, 20000) != WAIT_OBJECT_0) {
		wpr_set_err(err, errlen, "video init timeout");
		AcquireSRWLockExclusive(&v->cb_lock);
		v->dead = 1;
		ReleaseSRWLockExclusive(&v->cb_lock);
		InterlockedExchange(&v->stop, 1);
		return 0; // the thread still owns v; leak it rather than race
	}
	if (!v->init_ok) {
		wpr_set_err(err, errlen, "%s", v->err[0] ? v->err : "video init failed");
		WaitForSingleObject(v->thread, INFINITE);
		video_destroy(v);
		return 0;
	}
	int64_t id = reg_add(&g_vreg, v);
	if (!id) {
		wpr_set_err(err, errlen, "too many video streams");
		AcquireSRWLockExclusive(&v->cb_lock);
		v->dead = 1;
		ReleaseSRWLockExclusive(&v->cb_lock);
		InterlockedExchange(&v->stop, 1);
		if (WaitForSingleObject(v->thread, 10000) == WAIT_OBJECT_0) video_destroy(v);
	}
	return id;
}

int wpr_video_color_mode(int64_t s) {
	video *v = reg_lock(&g_vreg, s);
	if (!v)
		return 0;
	LONG mode = InterlockedCompareExchange(&v->color_mode, 0, 0);
	reg_unlock(&g_vreg);
	return (int)mode;
}

uint64_t wpr_video_change_seq(int64_t s) {
    video *v=reg_lock(&g_vreg,s);if(!v)return 0;
    uint64_t seq=(uint64_t)InterlockedCompareExchange64(&v->changes,0,0);
    reg_unlock(&g_vreg);return seq;
}

void wpr_video_refresh(int64_t s) {
    video *v=reg_lock(&g_vreg,s);
    if (!v) return;
    InterlockedExchange(&v->want_refresh,1);
    reg_unlock(&g_vreg);
}

void wpr_video_keyframe(int64_t s) {
	video *v = reg_lock(&g_vreg, s);
	if (!v) return;
	if (!v->want_key) {
		InterlockedExchange64(&v->key_req_us, wpr_now_us());
		InterlockedExchange(&v->want_key, 1);
	}
	reg_unlock(&g_vreg);
}

void wpr_video_bitrate(int64_t s, int32_t kbps) {
	if (kbps <= 0) return;
	video *v = reg_lock(&g_vreg, s);
	if (!v) return;
	InterlockedExchange(&v->new_kbps, kbps);
	reg_unlock(&g_vreg);
}

void wpr_video_fps(int64_t s, int32_t fps) {
	if (fps <= 0) return;
	if (fps > 240) fps = 240;
	video *v = reg_lock(&g_vreg, s);
	if (!v) return;
	InterlockedExchange(&v->new_fps, fps);
	reg_unlock(&g_vreg);
}

void wpr_video_stop(int64_t s) {
	video *v = reg_take(&g_vreg, s);
	if (!v) return;
	AcquireSRWLockExclusive(&v->cb_lock); // waits for an in-flight wprOnVideo; none after this
	v->dead = 1;
	ReleaseSRWLockExclusive(&v->cb_lock);
	InterlockedExchange(&v->stop, 1);
	if (WaitForSingleObject(v->thread, 10000) == WAIT_OBJECT_0) video_destroy(v);
}
