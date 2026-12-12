// nvenc_windows.c — Direct D3D11 NVENC (nvEncodeAPI64.dll) encoder for Windows x64.
//
// Zero-copy D3D11 NV12 texture input, synchronous zero-buffer ultra-low-latency
// encoding (1 frame in -> 1 Annex-B bitstream out immediately), and live zero-stall
// bitrate/FPS reconfiguration via nvEncReconfigureEncoder(resetEncoder=0, forceIDR=0).
// On non-x64 Windows builds (e.g. arm64), compiles cleanly to no-op stubs so
// video_windows.c falls back to Media Foundation with zero warnings.
#define WPR_NVENC_INCLUDE_ABI
#include "wpr_nvenc_windows.h"

#if defined(_M_AMD64) || defined(__x86_64__)

#define WPR_NVENC_MAX_REG 8

// Compile-time ABI sanity checks (exact x86_64 Windows LLP64 sizes verified against NVIDIA SDK 12.1 nvEncodeAPI.h).
_Static_assert(sizeof(NV_ENC_BUFFER_FORMAT) == 4, "NV_ENC_BUFFER_FORMAT enum must be 4 bytes");
_Static_assert(sizeof(NVENCSTATUS) == 4, "NVENCSTATUS enum must be 4 bytes");
_Static_assert(sizeof(NV_ENC_DEVICE_TYPE) == 4, "NV_ENC_DEVICE_TYPE enum must be 4 bytes");
_Static_assert(sizeof(NV_ENC_CAPS) == 4, "NV_ENC_CAPS enum must be 4 bytes");
_Static_assert(sizeof(NV_ENC_TUNING_INFO) == 4, "NV_ENC_TUNING_INFO enum must be 4 bytes");
_Static_assert(sizeof(NV_ENCODE_API_FUNCTION_LIST) == 2552, "NV_ENCODE_API_FUNCTION_LIST ABI size mismatch");
_Static_assert(sizeof(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS) == 1552, "NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS ABI size mismatch");
_Static_assert(sizeof(NV_ENC_CAPS_PARAM) == 256, "NV_ENC_CAPS_PARAM ABI size mismatch");
_Static_assert(sizeof(NV_ENC_CREATE_BITSTREAM_BUFFER) == 776, "NV_ENC_CREATE_BITSTREAM_BUFFER ABI size mismatch");
_Static_assert(sizeof(NV_ENC_RC_PARAMS) == 128, "NV_ENC_RC_PARAMS ABI size mismatch");
_Static_assert(sizeof(NV_ENC_CONFIG_H264) == 1792, "NV_ENC_CONFIG_H264 ABI size mismatch");
_Static_assert(sizeof(NV_ENC_CONFIG_HEVC) == 1560, "NV_ENC_CONFIG_HEVC ABI size mismatch");
_Static_assert(sizeof(NV_ENC_CONFIG) == 3584, "NV_ENC_CONFIG ABI size mismatch");
_Static_assert(sizeof(NV_ENC_INITIALIZE_PARAMS) == 1808, "NV_ENC_INITIALIZE_PARAMS ABI size mismatch");
_Static_assert(sizeof(NV_ENC_RECONFIGURE_PARAMS) == 1824, "NV_ENC_RECONFIGURE_PARAMS ABI size mismatch");
_Static_assert(sizeof(NV_ENC_PRESET_CONFIG) == 5128, "NV_ENC_PRESET_CONFIG ABI size mismatch");
_Static_assert(sizeof(NV_ENC_PIC_PARAMS) == 3360, "NV_ENC_PIC_PARAMS ABI size mismatch");
_Static_assert(sizeof(NV_ENC_LOCK_BITSTREAM) == 1552, "NV_ENC_LOCK_BITSTREAM ABI size mismatch");
_Static_assert(sizeof(NV_ENC_MAP_INPUT_RESOURCE) == 1544, "NV_ENC_MAP_INPUT_RESOURCE ABI size mismatch");
_Static_assert(sizeof(NV_ENC_REGISTER_RESOURCE) == 1536, "NV_ENC_REGISTER_RESOURCE ABI size mismatch");
_Static_assert(sizeof(NV_ENC_SEQUENCE_PARAM_PAYLOAD) == 1544, "NV_ENC_SEQUENCE_PARAM_PAYLOAD ABI size mismatch");

typedef struct {
	ID3D11Texture2D *tex;
	NV_ENC_REGISTERED_PTR reg;
} nvenc_reg_slot;

struct wpr_nvenc {
	NV_ENCODE_API_FUNCTION_LIST fn;
	void *encoder;
	NV_ENC_OUTPUT_PTR bitstream;

	int hevc;
	uint32_t width, height;
	int fps, kbps, preset;
	uint32_t api_major, api_minor;
	uint32_t frame_idx;

	int can_custom_vbv;
	int can_dyn_bitrate;

	NV_ENC_INITIALIZE_PARAMS init_params;
	NV_ENC_CONFIG enc_cfg;

	nvenc_reg_slot regs[WPR_NVENC_MAX_REG];
	int nregs;

	NV_ENC_INPUT_PTR mapped_input;
	int bs_locked;
};

// Cached DLL handle and entry points (never FreeLibrary'd so driver worker threads cannot race teardown).
static INIT_ONCE g_nvenc_once = INIT_ONCE_STATIC_INIT;
static HMODULE g_nvenc_dll = NULL;
static PFN_NvEncodeAPIGetMaxSupportedVersion g_get_max_ver = NULL;
static PFN_NvEncodeAPICreateInstance g_create_inst = NULL;
static uint32_t g_max_major = 0;
static uint32_t g_max_minor = 0;
static int g_dll_ready = 0;
static char g_dll_err[160] = {0};

static int nvenc_env_int(const char *name, int def) {
	const char *s = getenv(name);
	return (s && *s) ? atoi(s) : def;
}

static const char *nvenc_status_str(NVENCSTATUS st) {
	switch (st) {
	case NV_ENC_SUCCESS: return "NV_ENC_SUCCESS";
	case NV_ENC_ERR_NO_ENCODE_DEVICE: return "NV_ENC_ERR_NO_ENCODE_DEVICE";
	case NV_ENC_ERR_UNSUPPORTED_DEVICE: return "NV_ENC_ERR_UNSUPPORTED_DEVICE";
	case NV_ENC_ERR_INVALID_ENCODERDEVICE: return "NV_ENC_ERR_INVALID_ENCODERDEVICE";
	case NV_ENC_ERR_INVALID_DEVICE: return "NV_ENC_ERR_INVALID_DEVICE";
	case NV_ENC_ERR_DEVICE_NOT_EXIST: return "NV_ENC_ERR_DEVICE_NOT_EXIST";
	case NV_ENC_ERR_INVALID_PTR: return "NV_ENC_ERR_INVALID_PTR";
	case NV_ENC_ERR_INVALID_EVENT: return "NV_ENC_ERR_INVALID_EVENT";
	case NV_ENC_ERR_INVALID_PARAM: return "NV_ENC_ERR_INVALID_PARAM";
	case NV_ENC_ERR_INVALID_CALL: return "NV_ENC_ERR_INVALID_CALL";
	case NV_ENC_ERR_OUT_OF_MEMORY: return "NV_ENC_ERR_OUT_OF_MEMORY";
	case NV_ENC_ERR_ENCODER_NOT_INITIALIZED: return "NV_ENC_ERR_ENCODER_NOT_INITIALIZED";
	case NV_ENC_ERR_UNSUPPORTED_PARAM: return "NV_ENC_ERR_UNSUPPORTED_PARAM";
	case NV_ENC_ERR_LOCK_BUSY: return "NV_ENC_ERR_LOCK_BUSY";
	case NV_ENC_ERR_NOT_ENOUGH_BUFFER: return "NV_ENC_ERR_NOT_ENOUGH_BUFFER";
	case NV_ENC_ERR_INVALID_VERSION: return "NV_ENC_ERR_INVALID_VERSION";
	case NV_ENC_ERR_MAP_FAILED: return "NV_ENC_ERR_MAP_FAILED";
	case NV_ENC_ERR_NEED_MORE_INPUT: return "NV_ENC_ERR_NEED_MORE_INPUT";
	case NV_ENC_ERR_ENCODER_BUSY: return "NV_ENC_ERR_ENCODER_BUSY";
	case NV_ENC_ERR_EVENT_NOT_REGISTERD: return "NV_ENC_ERR_EVENT_NOT_REGISTERD";
	case NV_ENC_ERR_GENERIC: return "NV_ENC_ERR_GENERIC";
	case NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY: return "NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY";
	case NV_ENC_ERR_UNIMPLEMENTED: return "NV_ENC_ERR_UNIMPLEMENTED";
	case NV_ENC_ERR_RESOURCE_REGISTER_FAILED: return "NV_ENC_ERR_RESOURCE_REGISTER_FAILED";
	case NV_ENC_ERR_RESOURCE_NOT_REGISTERED: return "NV_ENC_ERR_RESOURCE_NOT_REGISTERED";
	case NV_ENC_ERR_RESOURCE_NOT_MAPPED: return "NV_ENC_ERR_RESOURCE_NOT_MAPPED";
	case NV_ENC_ERR_NEED_MORE_OUTPUT: return "NV_ENC_ERR_NEED_MORE_OUTPUT";
	default: return "NV_ENC_ERR_UNKNOWN";
	}
}

static int nvenc_status_fatal(NVENCSTATUS st) {
	return st == NV_ENC_ERR_DEVICE_NOT_EXIST || st == NV_ENC_ERR_INVALID_DEVICE || st == NV_ENC_ERR_INVALID_ENCODERDEVICE ||
	       st == NV_ENC_ERR_NO_ENCODE_DEVICE || st == NV_ENC_ERR_ENCODER_NOT_INITIALIZED;
}

static BOOL CALLBACK nvenc_load_once(PINIT_ONCE once, PVOID param, PVOID *ctx) {
	(void)once;
	(void)param;
	(void)ctx;
	HMODULE dll = LoadLibraryExW(L"nvEncodeAPI64.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
	if (!dll) dll = LoadLibraryW(L"nvEncodeAPI64.dll");
	if (!dll) {
		snprintf(g_dll_err, sizeof g_dll_err, "nvEncodeAPI64.dll load failed (err=%lu)", (unsigned long)GetLastError());
		return TRUE;
	}
	g_nvenc_dll = dll;
	FARPROC p_max = GetProcAddress(dll, "NvEncodeAPIGetMaxSupportedVersion");
	FARPROC p_crt = GetProcAddress(dll, "NvEncodeAPICreateInstance");
	memcpy(&g_get_max_ver, &p_max, sizeof g_get_max_ver);
	memcpy(&g_create_inst, &p_crt, sizeof g_create_inst);
	if (!g_get_max_ver || !g_create_inst) {
		snprintf(g_dll_err, sizeof g_dll_err, "nvEncodeAPI64.dll missing entry points");
		return TRUE;
	}
	uint32_t max_ver = 0;
	NVENCSTATUS st = g_get_max_ver(&max_ver);
	if (st != NV_ENC_SUCCESS) {
		snprintf(g_dll_err, sizeof g_dll_err, "NvEncodeAPIGetMaxSupportedVersion failed: %s (%d)", nvenc_status_str(st), (int)st);
		return TRUE;
	}
	g_max_major = max_ver >> 4;
	g_max_minor = max_ver & 0xFu;
	if (g_max_major < NVENCAPI_MAJOR_VERSION || (g_max_major == NVENCAPI_MAJOR_VERSION && g_max_minor < NVENCAPI_MINOR_VERSION)) {
		snprintf(g_dll_err, sizeof g_dll_err, "driver NVENC API %u.%u < required %d.%d", g_max_major, g_max_minor, NVENCAPI_MAJOR_VERSION,
		         NVENCAPI_MINOR_VERSION);
		return TRUE;
	}
	g_dll_ready = 1;
	return TRUE;
}

static int nvenc_ensure_dll(char *err, int errlen) {
	InitOnceExecuteOnce(&g_nvenc_once, nvenc_load_once, NULL, NULL);
	if (!g_dll_ready) {
		wpr_set_err(err, errlen, "%s", g_dll_err[0] ? g_dll_err : "nvEncodeAPI64.dll unavailable");
		return 0;
	}
	return 1;
}

static int nvenc_init_fn_list(NV_ENCODE_API_FUNCTION_LIST *fn, char *err, int errlen) {
	ZeroMemory(fn, sizeof *fn);
	fn->version = NV_ENCODE_API_FUNCTION_LIST_VER;
	NVENCSTATUS st = g_create_inst(fn);
	if (st != NV_ENC_SUCCESS) {
		wpr_set_err(err, errlen, "NvEncodeAPICreateInstance failed: %s (%d)", nvenc_status_str(st), (int)st);
		return 0;
	}
	if (!fn->nvEncOpenEncodeSessionEx || !fn->nvEncGetEncodeGUIDCount || !fn->nvEncGetEncodeGUIDs || !fn->nvEncGetEncodeCaps ||
	    !fn->nvEncGetEncodePresetConfigEx || !fn->nvEncInitializeEncoder || !fn->nvEncCreateBitstreamBuffer ||
	    !fn->nvEncDestroyBitstreamBuffer || !fn->nvEncRegisterResource || !fn->nvEncUnregisterResource || !fn->nvEncMapInputResource ||
	    !fn->nvEncUnmapInputResource || !fn->nvEncEncodePicture || !fn->nvEncLockBitstream || !fn->nvEncUnlockBitstream ||
	    !fn->nvEncDestroyEncoder || !fn->nvEncReconfigureEncoder) {
		wpr_set_err(err, errlen, "NvEncodeAPICreateInstance returned incomplete function table");
		return 0;
	}
	return 1;
}

static int nvenc_has_codec_guid(const NV_ENCODE_API_FUNCTION_LIST *fn, void *encoder, const GUID *target) {
	uint32_t count = 0;
	if (fn->nvEncGetEncodeGUIDCount(encoder, &count) != NV_ENC_SUCCESS || count == 0) return 0;
	if (count > 64) count = 64;
	GUID guids[64];
	uint32_t got = 0;
	if (fn->nvEncGetEncodeGUIDs(encoder, guids, count, &got) != NV_ENC_SUCCESS) return 0;
	for (uint32_t i = 0; i < got; i++) {
		if (memcmp(&guids[i], target, sizeof(GUID)) == 0) return 1;
	}
	return 0;
}

static int nvenc_get_cap(const NV_ENCODE_API_FUNCTION_LIST *fn, void *encoder, GUID codec, NV_ENC_CAPS cap) {
	NV_ENC_CAPS_PARAM p;
	ZeroMemory(&p, sizeof p);
	p.version = NV_ENC_CAPS_PARAM_VER;
	p.capsToQuery = cap;
	int val = 0;
	if (fn->nvEncGetEncodeCaps(encoder, codec, &p, &val) == NV_ENC_SUCCESS) return val;
	return 0;
}

static GUID nvenc_preset_guid(int preset) {
	switch (preset) {
	case 2: return NV_ENC_PRESET_P2_GUID;
	case 3: return NV_ENC_PRESET_P3_GUID;
	case 4: return NV_ENC_PRESET_P4_GUID;
	case 5: return NV_ENC_PRESET_P5_GUID;
	case 6: return NV_ENC_PRESET_P6_GUID;
	case 7: return NV_ENC_PRESET_P7_GUID;
	case 1:
	default: return NV_ENC_PRESET_P1_GUID;
	}
}

static uint32_t nvenc_clamp_bps(int kbps) {
	int64_t bps = (int64_t)kbps * 1000;
	if (bps < 100000) bps = 100000;
	if (bps > 250000000) bps = 250000000;
	return (uint32_t)bps;
}

static uint32_t nvenc_vbv_bits(uint32_t bps, int fps) {
	int f = fps > 0 ? fps : 60;
	int64_t two_frames = ((int64_t)bps * 2) / f;
	// Limit bursts on fast pans without starving low-cadence reference frames.
	int64_t burst = (int64_t)bps * 80 / 1000;
	int64_t vbv = two_frames > burst ? two_frames : burst;
	int override_ms = nvenc_env_int("WPR_NVENC_VBV_MS", 0);
	if (override_ms > 0) vbv = ((int64_t)bps * override_ms) / 1000;
	if (vbv < 65536) vbv = 65536;
	if (vbv > 64 * 1024 * 1024) vbv = 64 * 1024 * 1024;
	return (uint32_t)vbv;
}

static void nvenc_set_vui_bt709(NV_ENC_CONFIG_H264_VUI_PARAMETERS *vui) {
	vui->videoSignalTypePresentFlag = 1;
	vui->videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
	vui->videoFullRangeFlag = 0; // studio/limited 16..235 (matches D3D11 VP output)
	vui->colourDescriptionPresentFlag = 1;
	vui->colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
	vui->transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
	vui->colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
	vui->chromaSampleLocationFlag = 1;
	vui->chromaSampleLocationTop = 0;
	vui->chromaSampleLocationBot = 0;
	vui->bitstreamRestrictionFlag = 1;
}

int wpr_nvenc_codec_supported(int hevc) {
	if (!nvenc_ensure_dll(NULL, 0)) return 0;
	NV_ENCODE_API_FUNCTION_LIST fn;
	if (!nvenc_init_fn_list(&fn, NULL, 0)) return 0;

	IDXGIFactory1 *fac = NULL;
	if (FAILED(CreateDXGIFactory1(&IID_IDXGIFactory1, (void **)&fac)) || !fac) return 0;
	int supported = 0;
	const GUID *target = hevc ? &NV_ENC_CODEC_HEVC_GUID : &NV_ENC_CODEC_H264_GUID;
	for (UINT i = 0; !supported; i++) {
		IDXGIAdapter1 *ad = NULL;
		if (FAILED(IDXGIFactory1_EnumAdapters1(fac, i, &ad)) || !ad) break;
		DXGI_ADAPTER_DESC1 desc;
		ZeroMemory(&desc, sizeof desc);
		if (SUCCEEDED(IDXGIAdapter1_GetDesc1(ad, &desc)) && desc.VendorId == 0x10DE && !(desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
			ID3D11Device *dev = NULL;
			ID3D11DeviceContext *ctx = NULL;
			if (SUCCEEDED(D3D11CreateDevice((IDXGIAdapter *)ad, D3D_DRIVER_TYPE_UNKNOWN, NULL, 0, NULL, 0, D3D11_SDK_VERSION, &dev,
			                                NULL, &ctx)) &&
			    dev) {
				NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS op;
				ZeroMemory(&op, sizeof op);
				op.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
				op.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
				op.device = dev;
				op.apiVersion = NVENCAPI_VERSION;
				void *enc = NULL;
				if (fn.nvEncOpenEncodeSessionEx(&op, &enc) == NV_ENC_SUCCESS && enc) {
					supported = nvenc_has_codec_guid(&fn, enc, target);
					fn.nvEncDestroyEncoder(enc);
				}
			}
			if (ctx) ID3D11DeviceContext_Release(ctx);
			if (dev) ID3D11Device_Release(dev);
		}
		IDXGIAdapter1_Release(ad);
	}
	IDXGIFactory1_Release(fac);
	return supported;
}

wpr_nvenc *wpr_nvenc_new(ID3D11Device *dev, const wpr_nvenc_cfg *cfg, char *err, int errlen) {
	if (!dev || !cfg || cfg->width <= 0 || cfg->height <= 0) {
		wpr_set_err(err, errlen, "invalid nvenc parameters");
		return NULL;
	}
	if (!nvenc_ensure_dll(err, errlen)) return NULL;

	wpr_nvenc *e = calloc(1, sizeof *e);
	if (!e) {
		wpr_set_err(err, errlen, "out of memory");
		return NULL;
	}
	e->hevc = cfg->hevc != 0;
	e->width = (uint32_t)cfg->width;
	e->height = (uint32_t)cfg->height;
	e->fps = cfg->fps > 0 ? cfg->fps : 60;
	e->kbps = cfg->kbps > 0 ? cfg->kbps : 8000;
	e->api_major = NVENCAPI_MAJOR_VERSION;
	e->api_minor = NVENCAPI_MINOR_VERSION;

	int preset = nvenc_env_int("WPR_NVENC_PRESET", cfg->preset > 0 ? cfg->preset : 1);
	if (preset < 1) preset = 1;
	if (preset > 7) preset = 7;
	e->preset = preset;

	if (!nvenc_init_fn_list(&e->fn, err, errlen)) goto fail;

	NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS op;
	ZeroMemory(&op, sizeof op);
	op.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
	op.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
	op.device = dev;
	op.apiVersion = NVENCAPI_VERSION;

	NVENCSTATUS st = e->fn.nvEncOpenEncodeSessionEx(&op, &e->encoder);
	if (st != NV_ENC_SUCCESS || !e->encoder) {
		e->encoder = NULL;
		wpr_set_err(err, errlen, "nvEncOpenEncodeSessionEx failed: %s (%d)", nvenc_status_str(st), (int)st);
		goto fail;
	}

	GUID codec_guid = e->hevc ? NV_ENC_CODEC_HEVC_GUID : NV_ENC_CODEC_H264_GUID;
	if (!nvenc_has_codec_guid(&e->fn, e->encoder, &codec_guid)) {
		wpr_set_err(err, errlen, "codec %s not supported by NVENC GPU", e->hevc ? "HEVC" : "H.264");
		goto fail;
	}

	int max_w = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_WIDTH_MAX);
	int max_h = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_HEIGHT_MAX);
	int min_w = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_WIDTH_MIN);
	int min_h = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_HEIGHT_MIN);
	if ((max_w > 0 && (int)e->width > max_w) || (max_h > 0 && (int)e->height > max_h) || (min_w > 0 && (int)e->width < min_w) ||
	    (min_h > 0 && (int)e->height < min_h)) {
		wpr_set_err(err, errlen, "resolution %ux%u outside NVENC bounds [%d..%d]x[%d..%d]", e->width, e->height, min_w, max_w, min_h,
		            max_h);
		goto fail;
	}

	e->can_custom_vbv = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_SUPPORT_CUSTOM_VBV_BUF_SIZE) != 0;
	e->can_dyn_bitrate = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE) != 0;
	int cap_cabac = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_SUPPORT_CABAC) != 0;
	int cap_multi_ref = nvenc_get_cap(&e->fn, e->encoder, codec_guid, NV_ENC_CAPS_SUPPORT_MULTIPLE_REF_FRAMES) != 0;

	GUID preset_guid = nvenc_preset_guid(e->preset);
	NV_ENC_PRESET_CONFIG preset_cfg;
	ZeroMemory(&preset_cfg, sizeof preset_cfg);
	preset_cfg.version = NV_ENC_PRESET_CONFIG_VER;
	preset_cfg.presetCfg.version = NV_ENC_CONFIG_VER;

	st = e->fn.nvEncGetEncodePresetConfigEx(e->encoder, codec_guid, preset_guid, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY, &preset_cfg);
	if (st != NV_ENC_SUCCESS) {
		wpr_set_err(err, errlen, "nvEncGetEncodePresetConfigEx(P%d, ULL) failed: %s (%d)", e->preset, nvenc_status_str(st), (int)st);
		goto fail;
	}

	e->enc_cfg = preset_cfg.presetCfg;
	e->enc_cfg.version = NV_ENC_CONFIG_VER;
	e->enc_cfg.gopLength = cfg->gop > 0 ? (uint32_t)cfg->gop : NVENC_INFINITE_GOPLENGTH;
	e->enc_cfg.frameIntervalP = 1; // strict IPPP, zero B-frames
	e->enc_cfg.frameFieldMode = NV_ENC_PARAMS_FRAME_FIELD_MODE_FRAME;

	uint32_t bps = nvenc_clamp_bps(e->kbps);
	uint32_t vbv = nvenc_vbv_bits(bps, e->fps);
	NV_ENC_RC_PARAMS *rc = &e->enc_cfg.rcParams;
	rc->rateControlMode = NV_ENC_PARAMS_RC_CBR;
	int twopass = nvenc_env_int("WPR_NVENC_2PASS", 0);
	rc->multiPass = twopass == 2 ? NV_ENC_TWO_PASS_FULL_RESOLUTION
	                             : (twopass == 1 ? NV_ENC_TWO_PASS_QUARTER_RESOLUTION : NV_ENC_MULTI_PASS_DISABLED);
	rc->enableLookahead = 0;
	rc->lookaheadDepth = 0;
	rc->zeroReorderDelay = 1;
	rc->lowDelayKeyFrameScale = 1;
	rc->strictGOPTarget = 0;
	rc->enableAQ = nvenc_env_int("WPR_NVENC_AQ", 0) ? 1u : 0u;
	rc->enableTemporalAQ = 0;
	rc->averageBitRate = bps;
	rc->maxBitRate = bps;
	if (e->can_custom_vbv) {
		rc->vbvBufferSize = vbv;
		rc->vbvInitialDelay = vbv;
	}
	rc->enableMinQP = 0;
	rc->enableMaxQP = 0;
	int env_min_qp = nvenc_env_int("WPR_NVENC_MIN_QP", -1);
	if (env_min_qp >= 0 && env_min_qp <= 51) {
		rc->enableMinQP = 1;
		rc->minQP.qpInterP = (uint32_t)env_min_qp;
		rc->minQP.qpInterB = (uint32_t)env_min_qp;
		rc->minQP.qpIntra = (uint32_t)env_min_qp;
	}
	int env_max_qp = nvenc_env_int("WPR_NVENC_MAX_QP", -1);
	if (env_max_qp >= 0 && env_max_qp <= 51) {
		rc->enableMaxQP = 1;
		rc->maxQP.qpInterP = (uint32_t)env_max_qp;
		rc->maxQP.qpInterB = (uint32_t)env_max_qp;
		rc->maxQP.qpIntra = (uint32_t)env_max_qp;
	}

	if (e->hevc) {
		e->enc_cfg.profileGUID = NV_ENC_HEVC_PROFILE_MAIN_GUID;
		NV_ENC_CONFIG_HEVC *hc = &e->enc_cfg.encodeCodecConfig.hevcConfig;
		hc->idrPeriod = e->enc_cfg.gopLength;
		hc->repeatSPSPPS = 1;
		hc->disableSPSPPS = 0;
		hc->outputAUD = 0;
		hc->outputBufferingPeriodSEI = 0;
		hc->outputPictureTimingSEI = 0;
		hc->chromaFormatIDC = 1;
		hc->pixelBitDepthMinus8 = 0;
		hc->enableFillerDataInsertion = 0;
		hc->maxNumRefFramesInDPB = 1;
		hc->numRefL0 = cap_multi_ref ? NV_ENC_NUM_REF_FRAMES_1 : NV_ENC_NUM_REF_FRAMES_AUTOSELECT;
		hc->sliceMode = 0;
		hc->sliceModeData = 0;
		nvenc_set_vui_bt709(&hc->hevcVUIParameters);
	} else {
		e->enc_cfg.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID;
		NV_ENC_CONFIG_H264 *h4 = &e->enc_cfg.encodeCodecConfig.h264Config;
		h4->idrPeriod = e->enc_cfg.gopLength;
		h4->repeatSPSPPS = 1;
		h4->disableSPSPPS = 0;
		h4->outputAUD = 0;
		h4->outputBufferingPeriodSEI = 0;
		h4->outputPictureTimingSEI = 0;
		h4->chromaFormatIDC = 1;
		h4->enableFillerDataInsertion = 0;
		h4->entropyCodingMode = cap_cabac ? NV_ENC_H264_ENTROPY_CODING_MODE_CABAC : NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC;
		h4->maxNumRefFrames = 1;
		h4->numRefL0 = cap_multi_ref ? NV_ENC_NUM_REF_FRAMES_1 : NV_ENC_NUM_REF_FRAMES_AUTOSELECT;
		h4->sliceMode = 0;
		h4->sliceModeData = 0;
		nvenc_set_vui_bt709(&h4->h264VUIParameters);
	}

	ZeroMemory(&e->init_params, sizeof e->init_params);
	e->init_params.version = NV_ENC_INITIALIZE_PARAMS_VER;
	e->init_params.encodeGUID = codec_guid;
	e->init_params.presetGUID = preset_guid;
	e->init_params.tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
	e->init_params.encodeWidth = e->width;
	e->init_params.encodeHeight = e->height;
	e->init_params.darWidth = e->width;
	e->init_params.darHeight = e->height;
	e->init_params.frameRateNum = (uint32_t)e->fps;
	e->init_params.frameRateDen = 1;
	e->init_params.enableEncodeAsync = 0; // SYNCHRONOUS: 1 frame in -> 1 Annex-B bitstream out immediately
	e->init_params.enablePTD = 1;
	e->init_params.enableWeightedPrediction = 0;
	int split_mode = nvenc_env_int("WPR_NVENC_SPLIT", 0);
	if (e->hevc && (split_mode == 1 || split_mode == 2 || split_mode == 3 || split_mode == 15)) {
		e->init_params.splitEncodeMode = (uint32_t)split_mode;
	} else {
		e->init_params.splitEncodeMode = NV_ENC_SPLIT_AUTO_MODE;
	}
	e->init_params.encodeConfig = &e->enc_cfg;

	st = e->fn.nvEncInitializeEncoder(e->encoder, &e->init_params);
	if (st != NV_ENC_SUCCESS) {
		wpr_set_err(err, errlen, "nvEncInitializeEncoder failed: %s (%d)", nvenc_status_str(st), (int)st);
		goto fail;
	}

	NV_ENC_CREATE_BITSTREAM_BUFFER bs;
	ZeroMemory(&bs, sizeof bs);
	bs.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
	st = e->fn.nvEncCreateBitstreamBuffer(e->encoder, &bs);
	if (st != NV_ENC_SUCCESS || !bs.bitstreamBuffer) {
		wpr_set_err(err, errlen, "nvEncCreateBitstreamBuffer failed: %s (%d)", nvenc_status_str(st), (int)st);
		goto fail;
	}
	e->bitstream = bs.bitstreamBuffer;

	WPR_DBG("nvenc: init ok %s P%d %ux%u@%d %dkbps vbv=%ubits dyn_br=%d drv_api=%u.%u", e->hevc ? "hevc" : "h264", e->preset, e->width,
	        e->height, e->fps, e->kbps, e->enc_cfg.rcParams.vbvBufferSize, e->can_dyn_bitrate, g_max_major, g_max_minor);
	return e;

fail:
	wpr_nvenc_free(e);
	return NULL;
}

void wpr_nvenc_unregister(wpr_nvenc *e, ID3D11Texture2D *tex) {
	if (!e || !e->encoder || !tex) return;
	for (int i = 0; i < e->nregs; i++) {
		if (e->regs[i].tex == tex) {
			if (e->regs[i].reg) e->fn.nvEncUnregisterResource(e->encoder, e->regs[i].reg);
			if (i + 1 < e->nregs) memmove(&e->regs[i], &e->regs[i + 1], (size_t)(e->nregs - i - 1) * sizeof(nvenc_reg_slot));
			e->nregs--;
			return;
		}
	}
}

void wpr_nvenc_unregister_all(wpr_nvenc *e) {
	if (!e || !e->encoder) {
		if (e) e->nregs = 0;
		return;
	}
	for (int i = 0; i < e->nregs; i++) {
		if (e->regs[i].reg) e->fn.nvEncUnregisterResource(e->encoder, e->regs[i].reg);
		e->regs[i].tex = NULL;
		e->regs[i].reg = NULL;
	}
	e->nregs = 0;
}

void wpr_nvenc_unlock(wpr_nvenc *e) {
	if (!e || !e->encoder) return;
	if (e->bs_locked) {
		e->fn.nvEncUnlockBitstream(e->encoder, e->bitstream);
		e->bs_locked = 0;
	}
	if (e->mapped_input) {
		e->fn.nvEncUnmapInputResource(e->encoder, e->mapped_input);
		e->mapped_input = NULL;
	}
}

void wpr_nvenc_free(wpr_nvenc *e) {
	if (!e) return;
	wpr_nvenc_unlock(e);
	wpr_nvenc_unregister_all(e);
	if (e->encoder && e->bitstream) {
		e->fn.nvEncDestroyBitstreamBuffer(e->encoder, e->bitstream);
		e->bitstream = NULL;
	}
	if (e->encoder) {
		e->fn.nvEncDestroyEncoder(e->encoder);
		e->encoder = NULL;
	}
	free(e);
}

static NV_ENC_REGISTERED_PTR nvenc_ensure_registered(wpr_nvenc *e, ID3D11Texture2D *tex, NVENCSTATUS *st_out) {
	for (int i = 0; i < e->nregs; i++) {
		if (e->regs[i].tex == tex) return e->regs[i].reg;
	}
	if (e->nregs == WPR_NVENC_MAX_REG) {
		if (e->regs[0].reg) e->fn.nvEncUnregisterResource(e->encoder, e->regs[0].reg);
		memmove(&e->regs[0], &e->regs[1], (WPR_NVENC_MAX_REG - 1) * sizeof(nvenc_reg_slot));
		e->nregs--;
	}
	NV_ENC_REGISTER_RESOURCE rr;
	ZeroMemory(&rr, sizeof rr);
	rr.version = NV_ENC_REGISTER_RESOURCE_VER;
	rr.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
	rr.width = e->width;
	rr.height = e->height;
	rr.pitch = 0;
	rr.subResourceIndex = 0;
	rr.resourceToRegister = tex;
	rr.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
	rr.bufferUsage = NV_ENC_INPUT_IMAGE;

	NVENCSTATUS st = e->fn.nvEncRegisterResource(e->encoder, &rr);
	if (st_out) *st_out = st;
	if (st != NV_ENC_SUCCESS || !rr.registeredResource) {
		WPR_DBG("nvenc: nvEncRegisterResource failed: %s (%d)", nvenc_status_str(st), (int)st);
		return NULL;
	}
	e->regs[e->nregs].tex = tex;
	e->regs[e->nregs].reg = rr.registeredResource;
	e->nregs++;
	return rr.registeredResource;
}

int wpr_nvenc_encode_lock(wpr_nvenc *e, ID3D11Texture2D *nv12_tex, uint64_t ts, uint64_t dur, int force_idr,
                          const uint8_t **out_data, size_t *out_len, int *out_idr, int *fatal_out) {
	if (fatal_out) *fatal_out = 0;
	if (out_data) *out_data = NULL;
	if (out_len) *out_len = 0;
	if (out_idr) *out_idr = 0;
	if (!e || !e->encoder || !nv12_tex) return -1;

	// Ensure any stale lock from a caller error path is cleaned up before starting.
	if (e->bs_locked || e->mapped_input) wpr_nvenc_unlock(e);

	NVENCSTATUS st = NV_ENC_SUCCESS;
	NV_ENC_REGISTERED_PTR reg = nvenc_ensure_registered(e, nv12_tex, &st);
	if (!reg) {
		if (fatal_out && nvenc_status_fatal(st)) *fatal_out = 1;
		return -1;
	}

	NV_ENC_MAP_INPUT_RESOURCE mr;
	ZeroMemory(&mr, sizeof mr);
	mr.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
	mr.registeredResource = reg;
	st = e->fn.nvEncMapInputResource(e->encoder, &mr);
	if (st != NV_ENC_SUCCESS || !mr.mappedResource) {
		WPR_DBG("nvenc: nvEncMapInputResource failed: %s (%d)", nvenc_status_str(st), (int)st);
		if (fatal_out && nvenc_status_fatal(st)) *fatal_out = 1;
		return -1;
	}
	e->mapped_input = mr.mappedResource;

	NV_ENC_PIC_PARAMS pic;
	ZeroMemory(&pic, sizeof pic);
	pic.version = NV_ENC_PIC_PARAMS_VER;
	pic.inputWidth = e->width;
	pic.inputHeight = e->height;
	pic.inputPitch = 0;
	pic.encodePicFlags = force_idr ? (NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS) : 0u;
	pic.frameIdx = e->frame_idx++;
	pic.inputTimeStamp = ts;
	pic.inputDuration = dur;
	pic.inputBuffer = mr.mappedResource;
	pic.outputBitstream = e->bitstream;
	pic.completionEvent = NULL;
	pic.bufferFmt = mr.mappedBufferFmt;
	pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;

	st = e->fn.nvEncEncodePicture(e->encoder, &pic);
	if (st == NV_ENC_ERR_ENCODER_BUSY || st == NV_ENC_ERR_NEED_MORE_INPUT) {
		wpr_nvenc_unlock(e);
		return 0;
	}
	if (st != NV_ENC_SUCCESS) {
		WPR_DBG("nvenc: nvEncEncodePicture failed: %s (%d)", nvenc_status_str(st), (int)st);
		if (fatal_out && nvenc_status_fatal(st)) *fatal_out = 1;
		wpr_nvenc_unlock(e);
		return -1;
	}

	NV_ENC_LOCK_BITSTREAM lb;
	ZeroMemory(&lb, sizeof lb);
	lb.version = NV_ENC_LOCK_BITSTREAM_VER;
	lb.outputBitstream = e->bitstream;
	lb.doNotWait = 0; // synchronous wait (~1-2 ms on RTX 4090)

	st = e->fn.nvEncLockBitstream(e->encoder, &lb);
	if (st != NV_ENC_SUCCESS) {
		WPR_DBG("nvenc: nvEncLockBitstream failed: %s (%d)", nvenc_status_str(st), (int)st);
		if (fatal_out && nvenc_status_fatal(st)) *fatal_out = 1;
		wpr_nvenc_unlock(e);
		return -1;
	}
	e->bs_locked = 1;

	if (out_data) *out_data = (const uint8_t *)lb.bitstreamBufferPtr;
	if (out_len) *out_len = (size_t)lb.bitstreamSizeInBytes;
	if (out_idr) *out_idr = (lb.pictureType == NV_ENC_PIC_TYPE_IDR) ? 1 : 0;
	return 1;
}

static int nvenc_reconfigure(wpr_nvenc *e, const NV_ENC_INITIALIZE_PARAMS *new_init, const NV_ENC_CONFIG *new_cfg) {
	NV_ENC_RECONFIGURE_PARAMS rp;
	ZeroMemory(&rp, sizeof rp);
	rp.version = NV_ENC_RECONFIGURE_PARAMS_VER;
	rp.reInitEncodeParams = *new_init;
	NV_ENC_CONFIG cfg_copy = *new_cfg;
	rp.reInitEncodeParams.encodeConfig = &cfg_copy;
	rp.resetEncoder = 0;
	rp.forceIDR = 0;

	NVENCSTATUS st = e->fn.nvEncReconfigureEncoder(e->encoder, &rp);
	if (st != NV_ENC_SUCCESS) {
		WPR_DBG("nvenc: nvEncReconfigureEncoder failed: %s (%d)", nvenc_status_str(st), (int)st);
		return 0;
	}
	e->init_params = *new_init;
	e->enc_cfg = cfg_copy;
	e->init_params.encodeConfig = &e->enc_cfg;
	return 1;
}

int wpr_nvenc_set_bitrate(wpr_nvenc *e, int kbps, int fps) {
	if (!e || !e->encoder || !e->can_dyn_bitrate || kbps <= 0) return 0;
	int f = fps > 0 ? fps : e->fps;
	uint32_t bps = nvenc_clamp_bps(kbps);
	uint32_t vbv = nvenc_vbv_bits(bps, f);

	NV_ENC_INITIALIZE_PARAMS ni = e->init_params;
	NV_ENC_CONFIG nc = e->enc_cfg;
	nc.rcParams.averageBitRate = bps;
	nc.rcParams.maxBitRate = bps;
	if (e->can_custom_vbv) {
		nc.rcParams.vbvBufferSize = vbv;
		nc.rcParams.vbvInitialDelay = vbv;
	}
	if (!nvenc_reconfigure(e, &ni, &nc)) return 0;
	e->kbps = kbps;
	return 1;
}

int wpr_nvenc_set_fps(wpr_nvenc *e, int fps, int kbps) {
	if (!e || !e->encoder || fps <= 0) return 0;
	int kb = kbps > 0 ? kbps : e->kbps;
	uint32_t bps = nvenc_clamp_bps(kb);
	uint32_t vbv = nvenc_vbv_bits(bps, fps);

	NV_ENC_INITIALIZE_PARAMS ni = e->init_params;
	NV_ENC_CONFIG nc = e->enc_cfg;
	ni.frameRateNum = (uint32_t)fps;
	ni.frameRateDen = 1;
	if (e->can_custom_vbv) {
		nc.rcParams.vbvBufferSize = vbv;
		nc.rcParams.vbvInitialDelay = vbv;
	}
	if (!nvenc_reconfigure(e, &ni, &nc)) return 0;
	e->fps = fps;
	return 1;
}

size_t wpr_nvenc_get_seq_params(wpr_nvenc *e, uint8_t *buf, size_t cap) {
	if (!e || !e->encoder || !e->fn.nvEncGetSequenceParams || !buf || cap == 0) return 0;
	uint32_t out_sz = 0;
	NV_ENC_SEQUENCE_PARAM_PAYLOAD sp;
	ZeroMemory(&sp, sizeof sp);
	sp.version = NV_ENC_SEQUENCE_PARAM_PAYLOAD_VER;
	sp.inBufferSize = (uint32_t)(cap > NV_MAX_SEQ_HDR_LEN ? NV_MAX_SEQ_HDR_LEN : cap);
	sp.spsppsBuffer = buf;
	sp.outSPSPPSPayloadSize = &out_sz;
	if (e->fn.nvEncGetSequenceParams(e->encoder, &sp) != NV_ENC_SUCCESS) return 0;
	return (size_t)(out_sz <= cap ? out_sz : 0);
}

void wpr_nvenc_info(const wpr_nvenc *e, uint32_t *api_major, uint32_t *api_minor, int *preset) {
	if (!e) return;
	if (api_major) *api_major = e->api_major;
	if (api_minor) *api_minor = e->api_minor;
	if (preset) *preset = e->preset;
}

#else // non-x64 Windows (e.g. arm64): cleanly fall back to Media Foundation

int wpr_nvenc_codec_supported(int hevc) {
	(void)hevc;
	return 0;
}

wpr_nvenc *wpr_nvenc_new(ID3D11Device *dev, const wpr_nvenc_cfg *cfg, char *err, int errlen) {
	(void)dev;
	(void)cfg;
	wpr_set_err(err, errlen, "nvenc-d3d11 unsupported on this architecture");
	return NULL;
}

void wpr_nvenc_free(wpr_nvenc *e) { (void)e; }
void wpr_nvenc_unregister(wpr_nvenc *e, ID3D11Texture2D *tex) {
	(void)e;
	(void)tex;
}
void wpr_nvenc_unregister_all(wpr_nvenc *e) { (void)e; }

int wpr_nvenc_encode_lock(wpr_nvenc *e, ID3D11Texture2D *nv12_tex, uint64_t ts, uint64_t dur, int force_idr,
                          const uint8_t **out_data, size_t *out_len, int *out_idr, int *fatal_out) {
	(void)e;
	(void)nv12_tex;
	(void)ts;
	(void)dur;
	(void)force_idr;
	if (out_data) *out_data = NULL;
	if (out_len) *out_len = 0;
	if (out_idr) *out_idr = 0;
	if (fatal_out) *fatal_out = 0;
	return -1;
}

void wpr_nvenc_unlock(wpr_nvenc *e) { (void)e; }

int wpr_nvenc_set_bitrate(wpr_nvenc *e, int kbps, int fps) {
	(void)e;
	(void)kbps;
	(void)fps;
	return 0;
}

int wpr_nvenc_set_fps(wpr_nvenc *e, int fps, int kbps) {
	(void)e;
	(void)fps;
	(void)kbps;
	return 0;
}

size_t wpr_nvenc_get_seq_params(wpr_nvenc *e, uint8_t *buf, size_t cap) {
	(void)e;
	(void)buf;
	(void)cap;
	return 0;
}

void wpr_nvenc_info(const wpr_nvenc *e, uint32_t *api_major, uint32_t *api_minor, int *preset) {
	(void)e;
	if (api_major) *api_major = 0;
	if (api_minor) *api_minor = 0;
	if (preset) *preset = 0;
}

#endif
