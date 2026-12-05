// native_darwin.m — macOS implementation of native.h
//
// Video: ScreenCaptureKit delivers IOSurface-backed NV12 frames straight into a
// hardware VideoToolbox session (zero copy, no colour conversion on the CPU).
// The encoder runs in low-latency rate-control mode (no B-frames, no lookahead),
// and keyframes are only produced on demand (PLI / new viewer).
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>
#include <dlfcn.h>
#include <stdio.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "native.h"

#define WPR_EVENT_MAGIC 0x57505221 // 'WPR!' tag on events we inject

int64_t wpr_now_us(void) {
	CMTime t = CMClockGetTime(CMClockGetHostTimeClock());
	return (int64_t)(CMTimeGetSeconds(t) * 1e6);
}

static void set_err(char *err, int errlen, NSString *msg) {
	if (err && errlen > 0) {
		strlcpy(err, msg.UTF8String ?: "error", (size_t)errlen);
	}
}

// ---------------------------------------------------------------------------
// init / displays / permissions

static id g_activity;

int wpr_init(void) {
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		// Make sure AppKit is connected to the window server even in headless mode.
		[NSApplication sharedApplication];
		// A remote-desktop host must never be App-Napped: a napped, windowless process
		// gets its window-server connection suspended and ScreenCaptureKit fails with
		// -3805 "application connection interrupted".
		g_activity = [[NSProcessInfo processInfo]
		    beginActivityWithOptions:(NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical)
		                      reason:@"Warmpixel Remote host"];
	});
	return 0;
}

static NSString *display_name(CGDirectDisplayID did, int32_t *refresh) {
	__block NSString *name = nil;
	void (^find)(void) = ^{
		for (NSScreen *s in NSScreen.screens) {
			NSNumber *n = s.deviceDescription[@"NSScreenNumber"];
			if (n && n.unsignedIntValue == did) {
				if (@available(macOS 10.15, *)) name = s.localizedName;
                if (@available(macOS 12, *)) { if (*refresh <= 0) *refresh = (int32_t)s.maximumFramesPerSecond; }
			}
		}
	};
	// AppKit (NSScreen) must only be touched on the main thread; off-main access can
	// break the process's window-server connection and with it ScreenCaptureKit.
	if ([NSThread isMainThread]) find();
	else dispatch_sync(dispatch_get_main_queue(), find);
	return name ?: [NSString stringWithFormat:@"Display %u", did];
}

int wpr_list_displays(wpr_display *out, int max) {
	CGDirectDisplayID ids[16];
	uint32_t n = 0;
	if (CGGetActiveDisplayList(16, ids, &n) != kCGErrorSuccess) return 0;
	int count = 0;
	for (uint32_t i = 0; i < n && count < max; i++) {
		CGDirectDisplayID did = ids[i];
		if (CGDisplayIsInMirrorSet(did) && !CGDisplayIsMain(did) && CGDisplayMirrorsDisplay(did) != kCGNullDirectDisplay) continue;
		CGRect b = CGDisplayBounds(did);
		wpr_display *d = &out[count++];
		memset(d, 0, sizeof(*d));
		d->id = did;
		d->x = (int32_t)b.origin.x;
		d->y = (int32_t)b.origin.y;
		d->w = (int32_t)b.size.width;
		d->h = (int32_t)b.size.height;
		CGDisplayModeRef mode = CGDisplayCopyDisplayMode(did);
		if (mode) {
			d->pw = (int32_t)CGDisplayModeGetPixelWidth(mode);
			d->ph = (int32_t)CGDisplayModeGetPixelHeight(mode);
			double hz = CGDisplayModeGetRefreshRate(mode);
			d->refresh_hz = hz > 1 ? (int32_t)(hz + 0.5) : 0;
			CGDisplayModeRelease(mode);
		} else {
			d->pw = d->w;
			d->ph = d->h;
			d->refresh_hz = 60;
		}
		d->primary = CGDisplayIsMain(did) ? 1 : 0;
		strlcpy(d->name, display_name(did, &d->refresh_hz).UTF8String ?: "Display", sizeof(d->name));
	}
	return count;
}

int wpr_perm(int which) {
	if (which == 0) return CGPreflightScreenCaptureAccess() ? 1 : 0;
	return AXIsProcessTrusted() ? 1 : 0;
}

void wpr_perm_request(int which) {
	if (which == 0) {
		CGRequestScreenCaptureAccess();
		return;
	}
	NSDictionary *opts = @{(__bridge id)kAXTrustedCheckOptionPrompt : @YES};
	AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
}

// ---------------------------------------------------------------------------
// shareable content helper

static SCShareableContent *shareable_content(NSError **outErr) {
	__block SCShareableContent *content = nil;
	__block NSError *error = nil;
	dispatch_semaphore_t sem = dispatch_semaphore_create(0);
	[SCShareableContent getShareableContentExcludingDesktopWindows:NO
	                                           onScreenWindowsOnly:YES
	                                             completionHandler:^(SCShareableContent *c, NSError *e) {
		                                             content = c;
		                                             error = e;
		                                             dispatch_semaphore_signal(sem);
	                                             }];
	dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
	if (outErr) *outErr = error;
	return content;
}

static _Atomic int g_privacy_on = 0;

static SCContentFilter *make_filter(SCShareableContent *content, SCDisplay *display) {
	// In privacy mode our own black shield windows must not appear in the stream.
	if (atomic_load(&g_privacy_on)) {
		NSMutableArray *mine = [NSMutableArray array];
		for (SCRunningApplication *app in content.applications) {
			if (app.processID == getpid()) [mine addObject:app];
		}
		return [[SCContentFilter alloc] initWithDisplay:display excludingApplications:mine exceptingWindows:@[]];
	}
	return [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
}

// ---------------------------------------------------------------------------
// video: capture + encode

typedef struct {
	int64_t capture_us;
	int64_t submit_us;
} frame_ref;

@interface WPRVideo : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) uintptr_t handle;
@property(nonatomic) wpr_video_cfg cfg;
@property(nonatomic, strong) SCStream *stream;
@property(nonatomic, strong) SCStreamConfiguration *streamConfig;
@property(nonatomic, strong) SCDisplay *display;
@property(nonatomic) VTCompressionSessionRef session;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic) CVPixelBufferRef last;
@property(nonatomic) BOOL hevc;
- (void)finishedFrame;
- (uint64_t)changeSeq;
@property(nonatomic) BOOL stopped;
@property(nonatomic, strong) NSError *streamError;
@property(nonatomic, strong) dispatch_semaphore_t startSem;
@end

static void encode_done(void *outputRef, void *sourceRef, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sb);

@implementation WPRVideo {
	_Atomic int _wantKey;
    _Atomic uint64_t _changes;
    unsigned _inFlight; // capture-queue owned
    BOOL _pending;
    BOOL _retryScheduled;
    CMTime _pendingPTS;
    int64_t _pendingCapture;
	uint8_t *_buf;
	size_t _cap;
}

- (BOOL)createEncoderWidth:(int)w height:(int)h error:(NSString **)msg {
	CMVideoCodecType type = self.hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264;
	NSDictionary *spec = @{
		(id)kVTVideoEncoderSpecification_EnableLowLatencyRateControl : @YES,
		(id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder : @YES,
	};
	VTCompressionSessionRef s = NULL;
	OSStatus st = VTCompressionSessionCreate(NULL, w, h, type, (__bridge CFDictionaryRef)spec, NULL, NULL, encode_done,
	                                         (__bridge void *)self, &s);
	BOOL lowLatency = st == noErr;
	if (st != noErr) {
		// HEVC low-latency mode is not available on every OS/GPU: fall back to normal real-time mode.
		NSDictionary *spec2 = @{(id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder : @YES};
		st = VTCompressionSessionCreate(NULL, w, h, type, (__bridge CFDictionaryRef)spec2, NULL, NULL, encode_done,
		                                (__bridge void *)self, &s);
	}
	if (st != noErr) {
		*msg = [NSString stringWithFormat:@"VTCompressionSessionCreate failed (%d)", (int)st];
		return NO;
	}
	OSStatus rt = VTSessionSetProperty(s, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
	VTSessionSetProperty(s, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
	// Never let the encoder hold frames back (lookahead / pipelining adds a frame or more of latency).
	OSStatus md = VTSessionSetProperty(s, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFNumberRef)@(0));
	if (getenv("WPR_DEBUG")) fprintf(stderr, "wpr: encoder %s lowLatency=%d realtime=%d maxDelay=%d %dx%d\n", self.hevc ? "hevc" : "h264", lowLatency, (int)rt, (int)md, w, h);
	if (self.hevc) {
		VTSessionSetProperty(s, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_HEVC_Main_AutoLevel);
	} else {
		// Prefer standard High profile (6400xx) matching Chrome/Safari/iOS/Android SDP negotiation.
		if (VTSessionSetProperty(s, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_High_AutoLevel) != noErr)
			VTSessionSetProperty(s, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_ConstrainedHigh_AutoLevel);
		VTSessionSetProperty(s, kVTCompressionPropertyKey_H264EntropyMode, kVTH264EntropyMode_CABAC);
	}
	int fps = self.cfg.fps > 0 ? self.cfg.fps : 60;
	VTSessionSetProperty(s, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef)@(fps));
	int gop = self.cfg.gop > 0 ? self.cfg.gop : 0x7fffffff;
	VTSessionSetProperty(s, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFNumberRef)@(gop));
	if (@available(macOS 12.0, *)) {
		VTSessionSetProperty(s, kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, kCFBooleanTrue);
	}
	VTSessionSetProperty(s, kVTCompressionPropertyKey_MaximizePowerEfficiency, kCFBooleanFalse);
	VTSessionSetProperty(s, kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2);
	VTSessionSetProperty(s, kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_ITU_R_709_2);
	VTSessionSetProperty(s, kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2);
	self.session = s;
	[self applyBitrate:self.cfg.bitrate_kbps];
	VTCompressionSessionPrepareToEncodeFrames(s);
	return YES;
}

- (void)applyBitrate:(int)kbps {
	if (!self.session || kbps <= 0) return;
	int64_t bps = (int64_t)kbps * 1000;
	VTSessionSetProperty(self.session, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(bps));
	// Allow 1.5x burst over a tight 0.5 s window to prevent multi-frame spikes on Wi-Fi / 4G.
	NSArray *limits = @[ @(bps * 3 / 32), @(0.5) ];
	VTSessionSetProperty(self.session, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFArrayRef)limits);
}

- (void)applyFPS:(int)fps {
	if (fps < 1) fps = 1;
	if (fps > 240) fps = 240;
	if (self.session) {
		VTSessionSetProperty(self.session, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef)@(fps));
	}
	if (self.stream && self.streamConfig && !self.stopped) {
		self.streamConfig.minimumFrameInterval = CMTimeMake(1, fps + 2);
		[self.stream updateConfiguration:self.streamConfig completionHandler:nil];
	}
}

- (void)requestKeyframe {
	atomic_store(&_wantKey, 1);
	// If the screen is static no new frame may arrive; re-encode the last one promptly (8 ms).
	dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_MSEC), self.queue, ^{
		if (self.stopped || !atomic_load(&self->_wantKey) || !self.last) return;
		[self encode:self.last captureUs:wpr_now_us() pts:CMClockGetTime(CMClockGetHostTimeClock())];
	});
}

- (void)encode:(CVPixelBufferRef)pb captureUs:(int64_t)cap pts:(CMTime)pts {
	if (!self.session || self.stopped) return;
    BOOL ready=wprVideoReady(self.handle)!=0;
    if (_inFlight >= 1 || !ready) {
        _pending = YES;
        _pendingPTS = pts;
        _pendingCapture = cap;
        if (!ready && !_retryScheduled) {
            _retryScheduled=YES;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,3*NSEC_PER_MSEC),self.queue,^{
                self->_retryScheduled=NO;
                if(!self.stopped && self->_pending && self.last)
                    [self encode:self.last captureUs:self->_pendingCapture pts:self->_pendingPTS];
            });
        }
        return;
    }
    _pending = NO;
    NSDictionary *props = nil;
	if (atomic_exchange(&_wantKey, 0)) {
		props = @{(id)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES};
	}
	frame_ref *ref = malloc(sizeof(frame_ref));
	if (!ref) { if (props) atomic_store(&_wantKey,1); return; }
    _inFlight++;
	ref->capture_us = cap;
	ref->submit_us = wpr_now_us();
	OSStatus st = VTCompressionSessionEncodeFrame(self.session, pb, pts, kCMTimeInvalid, (__bridge CFDictionaryRef)props, ref, NULL);
	if (st != noErr) {
        _inFlight--;
		free(ref);
		if (props) atomic_store(&_wantKey, 1);
	}
}

- (uint64_t)changeSeq {return atomic_load(&_changes);}

- (void)finishedFrame {
    dispatch_async(self.queue, ^{
        if (self->_inFlight) self->_inFlight--;
        if (self->_pending && self.last && !self.stopped)
            [self encode:self.last captureUs:self->_pendingCapture pts:self->_pendingPTS];
    });
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sb ofType:(SCStreamOutputType)type {
	if (type != SCStreamOutputTypeScreen || self.stopped) return;
	CFArrayRef atts = CMSampleBufferGetSampleAttachmentsArray(sb, false);
	if (atts && CFArrayGetCount(atts) > 0) {
		NSDictionary *a = (__bridge NSDictionary *)CFArrayGetValueAtIndex(atts, 0);
		NSNumber *status = a[SCStreamFrameInfoStatus];
		if (status && status.integerValue != SCFrameStatusComplete) return; // idle / blank frames carry no image
	}
	CVPixelBufferRef pb = CMSampleBufferGetImageBuffer(sb);
	if (!pb) return;
	CMTime pts = CMSampleBufferGetPresentationTimeStamp(sb);
	int64_t cap = (int64_t)(CMTimeGetSeconds(pts) * 1e6);
	CVPixelBufferRetain(pb);
	if (self.last) CVPixelBufferRelease(self.last);
	self.last = pb;
    atomic_fetch_add(&_changes,1);
	[self encode:pb captureUs:cap pts:pts];
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
	NSLog(@"wpr: capture stopped: %@", error);
	self.streamError = error;
	if (self.startSem) dispatch_semaphore_signal(self.startSem); // unblock a start that is still waiting
	if (!self.stopped) wprOnVideoStopped(self.handle, (char *)(error.localizedDescription ?: @"capture stopped").UTF8String);
}

- (void)deliver:(CMSampleBufferRef)sb ref:(frame_ref *)ref {
	if (self.stopped) return;
	CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sb);
	BOOL key = YES;
	CFArrayRef atts = CMSampleBufferGetSampleAttachmentsArray(sb, false);
	if (atts && CFArrayGetCount(atts) > 0) {
		CFDictionaryRef a = CFArrayGetValueAtIndex(atts, 0);
		CFBooleanRef notSync = NULL;
		if (CFDictionaryGetValueIfPresent(a, kCMSampleAttachmentKey_NotSync, (const void **)&notSync) && notSync == kCFBooleanTrue)
			key = NO;
	}
	CMBlockBufferRef bb = CMSampleBufferGetDataBuffer(sb);
	size_t total = CMBlockBufferGetDataLength(bb);
	size_t need = total + 1024;
	int nalLen = 4;
	size_t psCount = 0;
	if (self.hevc) {
		CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, 0, NULL, NULL, &psCount, &nalLen);
	} else {
		CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, &psCount, &nalLen);
	}
	if (key) {
		for (size_t i = 0; i < psCount; i++) {
			const uint8_t *p;
			size_t n;
			OSStatus st = self.hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, i, &p, &n, NULL, NULL)
			                        : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &p, &n, NULL, NULL);
			if (st == noErr) need += n + 4;
		}
	}
	need += total / 2; // start codes may be longer than short length prefixes
	if (need > _cap) {
		_cap = need * 2;
		_buf = realloc(_buf, _cap);
	}
	size_t off = 0;
	static const uint8_t sc[4] = {0, 0, 0, 1};
	if (key) {
		for (size_t i = 0; i < psCount; i++) {
			const uint8_t *p;
			size_t n;
			OSStatus st = self.hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, i, &p, &n, NULL, NULL)
			                        : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &p, &n, NULL, NULL);
			if (st != noErr) continue;
			memcpy(_buf + off, sc, 4);
			off += 4;
			memcpy(_buf + off, p, n);
			off += n;
		}
	}
	// AVCC/HVCC length-prefixed NAL units -> Annex-B
	uint8_t *src = NULL;
	char *ptr = NULL;
	size_t lengthAtOffset = 0;
	uint8_t *tmp = NULL;
	if (CMBlockBufferGetDataPointer(bb, 0, &lengthAtOffset, NULL, &ptr) == kCMBlockBufferNoErr && lengthAtOffset == total) {
		src = (uint8_t *)ptr;
	} else {
		tmp = malloc(total);
		CMBlockBufferCopyDataBytes(bb, 0, total, tmp);
		src = tmp;
	}
	size_t pos = 0;
	while (pos + (size_t)nalLen <= total) {
		uint32_t n = 0;
		for (int i = 0; i < nalLen; i++) n = (n << 8) | src[pos + i];
		pos += nalLen;
		if (n == 0 || pos + n > total) break;
		if (off + 4 + n > _cap) {
			_cap = (off + 4 + n) * 2;
			_buf = realloc(_buf, _cap);
		}
		memcpy(_buf + off, sc, 4);
		off += 4;
		memcpy(_buf + off, src + pos, n);
		off += n;
		pos += n;
	}
	if (tmp) free(tmp);
	int32_t enc_us = (int32_t)(wpr_now_us() - ref->submit_us);
	wprOnVideo(self.handle, _buf, (int)off, key ? 1 : 0, ref->capture_us, enc_us);
}

- (void)dealloc {
	if (_buf) free(_buf);
}
@end

static void encode_done(void *outputRef, void *sourceRef, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sb) {
	frame_ref *ref = (frame_ref *)sourceRef;
	WPRVideo *v = (__bridge WPRVideo *)outputRef;
	if (status == noErr && sb && !(flags & kVTEncodeInfo_FrameDropped) && CMSampleBufferDataIsReady(sb)) {
		@autoreleasepool {
			[v deliver:sb ref:ref];
		}
	}
	[v finishedFrame];
	free(ref);
}

int wpr_codec_supported(int codec) {
	if (codec == WPR_CODEC_H264) return 1;
	if (codec == WPR_CODEC_HEVC) {
		return VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) ? 1 : 0; // Apple silicon / T2 Macs all encode HEVC in hardware
	}
	return 0; // no AV1 hardware encoder on current Macs
}

static NSMutableSet *g_live; // keeps WPRVideo objects alive while running

int64_t wpr_video_start(const wpr_video_cfg *cfg, uintptr_t h, char *err, int errlen) {
	@autoreleasepool {
		if (!CGPreflightScreenCaptureAccess()) {
			set_err(err, errlen, @"screen recording permission not granted");
			return 0;
		}
		NSError *e = nil;
		SCShareableContent *content = shareable_content(&e);
		if (!content) {
			set_err(err, errlen, [NSString stringWithFormat:@"SCShareableContent: %@", e.localizedDescription ?: @"timeout"]);
			return 0;
		}
		SCDisplay *display = nil;
		for (SCDisplay *d in content.displays) {
			if (d.displayID == cfg->display_id) display = d;
		}
		if (!display) display = content.displays.firstObject;
		if (!display) {
			set_err(err, errlen, @"no display");
			return 0;
		}
		WPRVideo *v = [WPRVideo new];
		v.handle = h;
		v.cfg = *cfg;
		v.display = display;
		v.hevc = cfg->codec == WPR_CODEC_HEVC;
		dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, -1);
		v.queue = dispatch_queue_create("wpr.capture", attr);

		CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display.displayID);
		int nativeW = mode ? (int)CGDisplayModeGetPixelWidth(mode) : (int)display.width;
		int nativeH = mode ? (int)CGDisplayModeGetPixelHeight(mode) : (int)display.height;
		if (mode) CGDisplayModeRelease(mode);
		int w = cfg->width > 0 ? cfg->width : nativeW;
		int hh = cfg->height > 0 ? cfg->height : nativeH;
		w &= ~1;
		hh &= ~1;

		NSString *msg = nil;
		if (![v createEncoderWidth:w height:hh error:&msg]) {
			set_err(err, errlen, msg);
			return 0;
		}
		SCStreamConfiguration *sc = [SCStreamConfiguration new];
		sc.width = w;
		sc.height = hh;
		int fps = cfg->fps > 0 ? cfg->fps : 60;
		// Slight headroom (+2 Hz) avoids DisplayLink beat-frequency frame drops at 60/120 Hz.
		sc.minimumFrameInterval = CMTimeMake(1, fps + 2);
		sc.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
		sc.colorMatrix = kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
        sc.colorSpaceName = kCGColorSpaceITUR_709;
        if (@available(macOS 15.0, *)) sc.captureDynamicRange = SCCaptureDynamicRangeSDR;
		sc.showsCursor = cfg->show_cursor ? YES : NO;
		sc.queueDepth = 2;
		sc.scalesToFit = YES;
		if (@available(macOS 14.0, *)) {
			sc.preservesAspectRatio = YES;
			sc.captureResolution = SCCaptureResolutionBest;
		}
		v.streamConfig = sc;
		v.stream = [[SCStream alloc] initWithFilter:make_filter(content, display) configuration:sc delegate:v];
		NSError *addErr = nil;
		if (![v.stream addStreamOutput:v type:SCStreamOutputTypeScreen sampleHandlerQueue:v.queue error:&addErr]) {
			set_err(err, errlen, addErr.localizedDescription);
			return 0;
		}
		__block NSError *startErr = nil;
		__block BOOL started = NO;
		dispatch_semaphore_t sem = dispatch_semaphore_create(0);
		v.startSem = sem;
		[v.stream startCaptureWithCompletionHandler:^(NSError *e2) {
			startErr = e2;
			started = (e2 == nil);
			dispatch_semaphore_signal(sem);
		}];
		long timedOut = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
		v.startSem = nil;
		if (startErr || v.streamError || timedOut || !started) {
			NSError *e3 = startErr ?: v.streamError;
			set_err(err, errlen, e3 ? e3.localizedDescription : @"capture did not start (timeout)");
			v.stopped = YES;
			[v.stream stopCaptureWithCompletionHandler:^(NSError *e4){}];
			if (v.session) {
				VTCompressionSessionInvalidate(v.session);
				CFRelease(v.session);
				v.session = NULL;
			}
			return 0;
		}
		@synchronized([WPRVideo class]) {
			if (!g_live) g_live = [NSMutableSet set];
			[g_live addObject:v];
		}
		[v requestKeyframe];
		return (int64_t)(uintptr_t)(__bridge void *)v;
	}
}

static WPRVideo *video_obj(int64_t s) {
	if (!s) return nil;
	WPRVideo *v = (__bridge WPRVideo *)(void *)(uintptr_t)s;
	@synchronized([WPRVideo class]) {
		if (![g_live containsObject:v]) return nil;
	}
	return v;
}

uint64_t wpr_video_change_seq(int64_t s) {return [video_obj(s) changeSeq];}

void wpr_video_refresh(int64_t s) {
    WPRVideo *v=video_obj(s);
    if (!v) return;
    dispatch_async(v.queue,^{
        if (v.last && !v.stopped) [v encode:v.last captureUs:wpr_now_us() pts:CMClockGetTime(CMClockGetHostTimeClock())];
    });
}

void wpr_video_keyframe(int64_t s) { [video_obj(s) requestKeyframe]; }

void wpr_video_bitrate(int64_t s, int32_t kbps) {
	WPRVideo *v = video_obj(s);
	if (!v) return;
	dispatch_async(v.queue, ^{
		[v applyBitrate:kbps];
	});
}

void wpr_video_fps(int64_t s, int32_t fps) {
	WPRVideo *v = video_obj(s);
	if (!v || fps <= 0) return;
	dispatch_async(v.queue, ^{
		[v applyFPS:fps];
	});
}

static void refilter_all(void) {
	NSArray *all;
	@synchronized([WPRVideo class]) {
		all = g_live.allObjects;
	}
	if (all.count == 0) return;
	SCShareableContent *content = shareable_content(NULL);
	if (!content) return;
	for (WPRVideo *v in all) {
		SCDisplay *d = nil;
		for (SCDisplay *x in content.displays)
			if (x.displayID == v.display.displayID) d = x;
		if (d) [v.stream updateContentFilter:make_filter(content, d) completionHandler:nil];
	}
}

void wpr_video_stop(int64_t s) {
	WPRVideo *v = video_obj(s);
	if (!v) return;
	@synchronized([WPRVideo class]) {
		[g_live removeObject:v];
	}
	v.stopped = YES;
	dispatch_semaphore_t sem = dispatch_semaphore_create(0);
	[v.stream stopCaptureWithCompletionHandler:^(NSError *e) {
		dispatch_semaphore_signal(sem);
	}];
	dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
	dispatch_sync(v.queue, ^{
		if (v.session) {
			VTCompressionSessionCompleteFrames(v.session, kCMTimeInvalid);
			VTCompressionSessionInvalidate(v.session);
			CFRelease(v.session);
			v.session = NULL;
		}
		if (v.last) {
			CVPixelBufferRelease(v.last);
			v.last = NULL;
		}
	});
}

// ---------------------------------------------------------------------------
// audio: system output via ScreenCaptureKit (excludes our own process)

@interface WPRAudio : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) uintptr_t handle;
@property(nonatomic, strong) SCStream *stream;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic) BOOL stopped;
@end

@implementation WPRAudio {
	float *_interleaved;
	size_t _cap;
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sb ofType:(SCStreamOutputType)type {
	if (type != SCStreamOutputTypeAudio || self.stopped) return;
	CMItemCount frames = CMSampleBufferGetNumSamples(sb);
	if (frames <= 0) return;
	size_t ablSize = 0;
	CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, &ablSize, NULL, 0, NULL, NULL, 0, NULL);
	AudioBufferList *abl = malloc(ablSize);
	CMBlockBufferRef block = NULL;
	OSStatus st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, NULL, abl, ablSize, NULL, NULL,
	                                                                      kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &block);
	if (st == noErr) {
		const AudioStreamBasicDescription *asbd = CMAudioFormatDescriptionGetStreamBasicDescription(CMSampleBufferGetFormatDescription(sb));
		BOOL nonInterleaved = asbd && (asbd->mFormatFlags & kAudioFormatFlagIsNonInterleaved);
		size_t need = (size_t)frames * 2;
		if (need > _cap) {
			_cap = need * 2;
			_interleaved = realloc(_interleaved, _cap * sizeof(float));
		}
		if (nonInterleaved && abl->mNumberBuffers >= 1) {
			float *l = abl->mBuffers[0].mData;
			float *r = abl->mNumberBuffers > 1 ? abl->mBuffers[1].mData : l;
			for (CMItemCount i = 0; i < frames; i++) {
				_interleaved[2 * i] = l[i];
				_interleaved[2 * i + 1] = r[i];
			}
		} else if (abl->mNumberBuffers >= 1) {
			UInt32 ch = abl->mBuffers[0].mNumberChannels;
			float *s = abl->mBuffers[0].mData;
			for (CMItemCount i = 0; i < frames; i++) {
				_interleaved[2 * i] = s[i * ch];
				_interleaved[2 * i + 1] = ch > 1 ? s[i * ch + 1] : s[i * ch];
			}
		}
		wprOnAudio(self.handle, _interleaved, (int)frames);
	}
	if (block) CFRelease(block);
	free(abl);
}
- (void)dealloc {
	if (_interleaved) free(_interleaved);
}
@end

static NSMutableSet *g_audio;

int64_t wpr_audio_start(uintptr_t h, char *err, int errlen) {
	@autoreleasepool {
		if (!CGPreflightScreenCaptureAccess()) {
			set_err(err, errlen, @"screen recording permission not granted");
			return 0;
		}
		SCShareableContent *content = shareable_content(NULL);
		SCDisplay *display = content.displays.firstObject;
		if (!display) {
			set_err(err, errlen, @"no display for audio capture");
			return 0;
		}
		WPRAudio *a = [WPRAudio new];
		a.handle = h;
		a.queue = dispatch_queue_create("wpr.audio", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, -1));
		SCStreamConfiguration *sc = [SCStreamConfiguration new];
		sc.capturesAudio = YES;
		sc.excludesCurrentProcessAudio = YES;
		sc.sampleRate = 48000;
		sc.channelCount = 2;
		sc.width = 2;
		sc.height = 2;
		sc.minimumFrameInterval = CMTimeMake(1, 1);
		sc.queueDepth = 1;
		a.stream = [[SCStream alloc] initWithFilter:[[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]]
		                              configuration:sc
		                                   delegate:a];
		NSError *e = nil;
		if (![a.stream addStreamOutput:a type:SCStreamOutputTypeAudio sampleHandlerQueue:a.queue error:&e]) {
			set_err(err, errlen, e.localizedDescription);
			return 0;
		}
		__block NSError *startErr = nil;
		dispatch_semaphore_t sem = dispatch_semaphore_create(0);
		[a.stream startCaptureWithCompletionHandler:^(NSError *e2) {
			startErr = e2;
			dispatch_semaphore_signal(sem);
		}];
		dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
		if (startErr) {
			set_err(err, errlen, startErr.localizedDescription);
			return 0;
		}
		@synchronized([WPRAudio class]) {
			if (!g_audio) g_audio = [NSMutableSet set];
			[g_audio addObject:a];
		}
		return (int64_t)(uintptr_t)(__bridge void *)a;
	}
}

void wpr_audio_stop(int64_t s) {
	WPRAudio *a = (__bridge WPRAudio *)(void *)(uintptr_t)s;
	@synchronized([WPRAudio class]) {
		if (![g_audio containsObject:a]) return;
		[g_audio removeObject:a];
	}
	a.stopped = YES;
	dispatch_semaphore_t sem = dispatch_semaphore_create(0);
	[a.stream stopCaptureWithCompletionHandler:^(NSError *e) {
		dispatch_semaphore_signal(sem);
	}];
	dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
}

// ---------------------------------------------------------------------------
// cursor: shape watcher (the client draws the cursor locally for zero-lag feel)

@interface WPRCursor : NSObject
@property(nonatomic) uintptr_t handle;
@property(nonatomic, strong) dispatch_source_t timer;
@property(nonatomic) uint64_t lastHash;
@end
@implementation WPRCursor
@end

static uint64_t fnv(const uint8_t *p, size_t n) {
	uint64_t h = 1469598103934665603ULL;
	for (size_t i = 0; i < n; i++) {
		h ^= p[i];
		h *= 1099511628211ULL;
	}
	return h;
}

static void cursor_tick(WPRCursor *c) {
	@autoreleasepool {
		NSCursor *cur = [NSCursor currentSystemCursor];
		if (!cur) return;
		NSImage *img = cur.image;
		NSSize size = img.size; // points
		if (size.width < 1 || size.height < 1 || size.width > 256 || size.height > 256) return;
		int scale = 2; // render at 2x so it stays crisp on Retina/HiDPI clients
		int w = (int)(size.width * scale), h = (int)(size.height * scale);
		NSRect r = NSMakeRect(0, 0, size.width, size.height);
		CGImageRef cg = [img CGImageForProposedRect:&r context:nil hints:@{NSImageHintCTM : [NSAffineTransform transform]}];
		if (!cg) return;
		size_t bytes = (size_t)w * h * 4;
		uint8_t *buf = calloc(1, bytes);
		CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
		CGContextRef ctx = CGBitmapContextCreate(buf, w, h, 8, w * 4, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
		CGColorSpaceRelease(cs);
		if (!ctx) {
			free(buf);
			return;
		}
		CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
		CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), cg);
		CGContextRelease(ctx);
		NSPoint hot = cur.hotSpot;
		uint64_t hsh = fnv(buf, bytes) ^ ((uint64_t)(hot.x * 7) << 32) ^ (uint64_t)(hot.y * 13);
		if (hsh != c.lastHash) {
			c.lastHash = hsh;
			for (size_t i = 0; i < bytes; i += 4) { // un-premultiply
				uint8_t a = buf[i + 3];
				if (a && a < 255) {
					buf[i] = (uint8_t)MIN(255, buf[i] * 255 / a);
					buf[i + 1] = (uint8_t)MIN(255, buf[i + 1] * 255 / a);
					buf[i + 2] = (uint8_t)MIN(255, buf[i + 2] * 255 / a);
				}
			}
			wprOnCursor(c.handle, buf, w, h, (int)(hot.x * scale), (int)(hot.y * scale));
		}
		free(buf);
	}
}

static NSMutableSet *g_cursors;

int64_t wpr_cursor_start(uintptr_t h) {
	WPRCursor *c = [WPRCursor new];
	c.handle = h;
	// NSCursor is AppKit: sample it on the main queue (cheap, ~30 Hz).
	c.timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
	dispatch_source_set_timer(c.timer, DISPATCH_TIME_NOW, 33 * NSEC_PER_MSEC, 5 * NSEC_PER_MSEC);
	__weak WPRCursor *weak = c;
	dispatch_source_set_event_handler(c.timer, ^{
		WPRCursor *s = weak;
		if (s) cursor_tick(s);
	});
	dispatch_resume(c.timer);
	@synchronized([WPRCursor class]) {
		if (!g_cursors) g_cursors = [NSMutableSet set];
		[g_cursors addObject:c];
	}
	return (int64_t)(uintptr_t)(__bridge void *)c;
}

void wpr_cursor_stop(int64_t s) {
	WPRCursor *c = (__bridge WPRCursor *)(void *)(uintptr_t)s;
	@synchronized([WPRCursor class]) {
		if (![g_cursors containsObject:c]) return;
		dispatch_source_cancel(c.timer);
		[g_cursors removeObject:c];
	}
}

int wpr_cursor_pos(int32_t *x, int32_t *y, int32_t *visible) {
	CGEventRef e = CGEventCreate(NULL);
	if (!e) return 0;
	CGPoint p = CGEventGetLocation(e);
	CFRelease(e);
	*x = (int32_t)p.x;
	*y = (int32_t)p.y;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
	*visible = CGCursorIsVisible() ? 1 : 0;
#pragma clang diagnostic pop
	return 1;
}

// ---------------------------------------------------------------------------
// input injection

static CGEventSourceRef g_src;
static CGEventFlags g_flags;
static uint32_t g_buttons; // bitmask of held mouse buttons
static uint8_t g_keys[128];
static CGPoint g_last_down_pt;
static double g_last_down_t;
static int g_click_count;
static int g_last_btn = -1;
static dispatch_queue_t g_inq;

static void input_setup(void) {
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		g_src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
		g_inq = dispatch_queue_create("wpr.input", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, -1));
	});
}

static void post(CGEventRef e) {
	CGEventSetIntegerValueField(e, kCGEventSourceUserData, WPR_EVENT_MAGIC);
	CGEventPost(kCGHIDEventTap, e);
	CFRelease(e);
}

static CGPoint cursor_now(void) {
	CGEventRef e = CGEventCreate(NULL);
	CGPoint p = CGEventGetLocation(e);
	CFRelease(e);
	return p;
}

static CGPoint clamp_to_screens(CGPoint p) {
	CGDirectDisplayID ids[16];
	uint32_t n = 0;
	CGGetActiveDisplayList(16, ids, &n);
	for (uint32_t i = 0; i < n; i++) {
		if (CGRectContainsPoint(CGDisplayBounds(ids[i]), p)) return p;
	}
	CGRect b = CGDisplayBounds(CGMainDisplayID());
	p.x = MAX(CGRectGetMinX(b), MIN(CGRectGetMaxX(b) - 1, p.x));
	p.y = MAX(CGRectGetMinY(b), MIN(CGRectGetMaxY(b) - 1, p.y));
	return p;
}

static void move_to(CGPoint p, int dx, int dy) {
	CGEventType t = kCGEventMouseMoved;
	CGMouseButton b = kCGMouseButtonLeft;
	if (g_buttons & 1) {
		t = kCGEventLeftMouseDragged;
	} else if (g_buttons & 2) {
		t = kCGEventRightMouseDragged;
		b = kCGMouseButtonRight;
	} else if (g_buttons) {
		t = kCGEventOtherMouseDragged;
		b = kCGMouseButtonCenter;
	}
	CGEventRef e = CGEventCreateMouseEvent(g_src, t, p, b);
	CGEventSetIntegerValueField(e, kCGMouseEventDeltaX, dx);
	CGEventSetIntegerValueField(e, kCGMouseEventDeltaY, dy);
	CGEventSetFlags(e, g_flags);
	post(e);
}

void wpr_mouse_abs(uint32_t display_id, double nx, double ny) {
	input_setup();
	dispatch_async(g_inq, ^{
		CGRect b = CGDisplayBounds(display_id ? display_id : CGMainDisplayID());
		if (CGRectIsEmpty(b)) b = CGDisplayBounds(CGMainDisplayID());
		double cx = MAX(0, MIN(0.99999, nx)), cy = MAX(0, MIN(0.99999, ny));
		CGPoint p = CGPointMake(b.origin.x + cx * b.size.width, b.origin.y + cy * b.size.height);
		CGPoint old = cursor_now();
		move_to(p, (int)(p.x - old.x), (int)(p.y - old.y));
	});
}

void wpr_mouse_rel(int32_t dx, int32_t dy) {
	input_setup();
	dispatch_async(g_inq, ^{
		CGPoint p = cursor_now();
		p.x += dx;
		p.y += dy;
		move_to(clamp_to_screens(p), dx, dy);
	});
}

void wpr_mouse_button(int button, int down) {
	input_setup();
	dispatch_async(g_inq, ^{
		CGPoint p = cursor_now();
		CGEventType t;
		CGMouseButton b;
		switch (button) {
		case 0:
			t = down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
			b = kCGMouseButtonLeft;
			break;
		case 1:
			t = down ? kCGEventRightMouseDown : kCGEventRightMouseUp;
			b = kCGMouseButtonRight;
			break;
		default:
			t = down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
			b = button == 2 ? kCGMouseButtonCenter : (CGMouseButton)button; // 3 = back, 4 = forward
			break;
		}
		if (down) {
			double now = CFAbsoluteTimeGetCurrent();
			double dist = hypot(p.x - g_last_down_pt.x, p.y - g_last_down_pt.y);
			if (button == g_last_btn && now - g_last_down_t < NSEvent.doubleClickInterval && dist < 5) {
				g_click_count = g_click_count >= 3 ? 1 : g_click_count + 1;
			} else {
				g_click_count = 1;
			}
			g_last_down_t = now;
			g_last_down_pt = p;
			g_last_btn = button;
			g_buttons |= (1u << button);
		} else {
			g_buttons &= ~(1u << button);
		}
		CGEventRef e = CGEventCreateMouseEvent(g_src, t, p, b);
		CGEventSetIntegerValueField(e, kCGMouseEventClickState, g_click_count ? g_click_count : 1);
		CGEventSetIntegerValueField(e, kCGMouseEventButtonNumber, button == 2 ? 2 : button);
		CGEventSetFlags(e, g_flags);
		post(e);
	});
}

void wpr_mouse_wheel(int32_t dx, int32_t dy) {
	input_setup();
	dispatch_async(g_inq, ^{
		CGEventRef e = CGEventCreateScrollWheelEvent2(g_src, kCGScrollEventUnitPixel, 2, -dy, -dx, 0);
		CGEventSetIntegerValueField(e, kCGScrollWheelEventIsContinuous, 1);
		CGEventSetFlags(e, g_flags);
		post(e);
	});
}

static CGEventFlags flag_for(uint32_t kc) {
	switch (kc) {
	case 0x38: case 0x3C: return kCGEventFlagMaskShift;     // shift / right shift
	case 0x3B: case 0x3E: return kCGEventFlagMaskControl;   // control / right control
	case 0x3A: case 0x3D: return kCGEventFlagMaskAlternate; // option / right option
	case 0x37: case 0x36: return kCGEventFlagMaskCommand;   // command / right command
	case 0x3F: return kCGEventFlagMaskSecondaryFn;         // fn
	default: return 0;
	}
}

void wpr_key(uint32_t code, int down) {
	input_setup();
	dispatch_async(g_inq, ^{
		if (code >= 128) return;
		CGEventFlags f = flag_for(code);
		if (code == 0x39) { // caps lock toggles on key down
			if (down) g_flags ^= kCGEventFlagMaskAlphaShift;
		} else if (f) {
			// keep the flag while either left or right variant is held
			g_keys[code] = down ? 1 : 0;
			BOOL any = NO;
			for (uint32_t k = 0; k < 128; k++)
				if (g_keys[k] && flag_for(k) == f) any = YES;
			if (any) g_flags |= f;
			else g_flags &= ~f;
		}
		g_keys[code] = down ? 1 : 0;
		CGEventRef e = CGEventCreateKeyboardEvent(g_src, (CGKeyCode)code, down ? true : false);
		if (f || code == 0x39) CGEventSetType(e, kCGEventFlagsChanged);
		CGEventSetFlags(e, g_flags | (CGEventGetFlags(e) & kCGEventFlagMaskNumericPad));
		post(e);
	});
}

void wpr_text(const char *utf8) {
	input_setup();
	NSString *s = [NSString stringWithUTF8String:utf8 ?: ""];
	if (s.length == 0) return;
	dispatch_async(g_inq, ^{
		NSUInteger len = s.length;
		for (NSUInteger i = 0; i < len; i += 16) {
			NSUInteger n = MIN(16, len - i);
			unichar chars[16];
			[s getCharacters:chars range:NSMakeRange(i, n)];
			CGEventRef d = CGEventCreateKeyboardEvent(g_src, 0, true);
			CGEventSetFlags(d, 0);
			CGEventKeyboardSetUnicodeString(d, n, chars);
			post(d);
			CGEventRef u = CGEventCreateKeyboardEvent(g_src, 0, false);
			CGEventSetFlags(u, 0);
			CGEventKeyboardSetUnicodeString(u, n, chars);
			post(u);
		}
	});
}

void wpr_release_all(void) {
	input_setup();
	for (uint32_t k = 0; k < 128; k++) {
		if (g_keys[k]) wpr_key(k, 0);
	}
	for (int b = 0; b < 5; b++) {
		if (g_buttons & (1u << b)) wpr_mouse_button(b, 0);
	}
	dispatch_async(g_inq, ^{
		g_flags &= kCGEventFlagMaskAlphaShift;
	});
}

// ---------------------------------------------------------------------------
// privacy screen: black shield windows above everything; excluded from capture

static NSMutableArray<NSWindow *> *g_shields;

static void on_main(dispatch_block_t b) {
	if ([NSThread isMainThread]) b();
	else dispatch_async(dispatch_get_main_queue(), b);
}

int wpr_privacy(int on) {
	atomic_store(&g_privacy_on, on ? 1 : 0);
	on_main(^{
		if (on) {
			if (!g_shields) g_shields = [NSMutableArray array];
			if (g_shields.count == 0) {
				for (NSScreen *s in NSScreen.screens) {
					NSWindow *w = [[NSWindow alloc] initWithContentRect:s.frame
					                                          styleMask:NSWindowStyleMaskBorderless
					                                            backing:NSBackingStoreBuffered
					                                              defer:NO];
					w.backgroundColor = NSColor.blackColor;
					w.level = CGShieldingWindowLevel();
					w.ignoresMouseEvents = YES;
					w.releasedWhenClosed = NO;
					w.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorStationary |
					                       NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorFullScreenAuxiliary;
					NSTextField *label = [NSTextField labelWithString:@"Warmpixel Remote · 隐私屏已开启"];
					label.textColor = [NSColor colorWithWhite:0.35 alpha:1];
					label.font = [NSFont monospacedSystemFontOfSize:14 weight:NSFontWeightRegular];
					[label sizeToFit];
					[label setFrameOrigin:NSMakePoint((s.frame.size.width - label.frame.size.width) / 2, 40)];
					[w.contentView addSubview:label];
					[w orderFrontRegardless];
					[g_shields addObject:w];
				}
			}
		} else {
			for (NSWindow *w in g_shields) [w orderOut:nil];
			[g_shields removeAllObjects];
		}
		dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
			refilter_all();
		});
	});
	return 1;
}

// ---------------------------------------------------------------------------
// block local input: an event tap swallows HID events that we did not inject

static CFMachPortRef g_tap;
static CFRunLoopSourceRef g_tap_src;
static _Atomic int g_block_on;

static CGEventRef tap_cb(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *refcon) {
	if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
		if (g_tap) CGEventTapEnable(g_tap, true);
		return event;
	}
	if (!atomic_load(&g_block_on)) return event;
	if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == WPR_EVENT_MAGIC) return event;
	return NULL;
}

static void tap_thread(void) {
	CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventKeyUp) | CGEventMaskBit(kCGEventFlagsChanged) |
	                   CGEventMaskBit(kCGEventMouseMoved) | CGEventMaskBit(kCGEventLeftMouseDown) | CGEventMaskBit(kCGEventLeftMouseUp) |
	                   CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventRightMouseUp) |
	                   CGEventMaskBit(kCGEventOtherMouseDown) | CGEventMaskBit(kCGEventOtherMouseUp) |
	                   CGEventMaskBit(kCGEventLeftMouseDragged) | CGEventMaskBit(kCGEventRightMouseDragged) |
	                   CGEventMaskBit(kCGEventOtherMouseDragged) | CGEventMaskBit(kCGEventScrollWheel);
	g_tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, tap_cb, NULL);
	if (!g_tap) return;
	g_tap_src = CFMachPortCreateRunLoopSource(NULL, g_tap, 0);
	CFRunLoopAddSource(CFRunLoopGetCurrent(), g_tap_src, kCFRunLoopCommonModes);
	CGEventTapEnable(g_tap, true);
	CFRunLoopRun();
}

int wpr_block_input(int on) {
	if (!AXIsProcessTrusted()) return 0;
	atomic_store(&g_block_on, on ? 1 : 0);
	static dispatch_once_t once;
	if (on) {
		dispatch_once(&once, ^{
			[NSThread detachNewThreadWithBlock:^{
				tap_thread();
			}];
		});
	}
	return 1;
}

// ---------------------------------------------------------------------------
// power / session

static void run_osascript(NSString *script) {
	NSTask *t = [NSTask new];
	t.launchPath = @"/usr/bin/osascript";
	t.arguments = @[ @"-e", script ];
	@try {
		[t launch];
	} @catch (NSException *e) {
	}
}

int wpr_power(int action) {
	switch (action) {
	case 0: { // lock
		void *h = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY);
		void (*lock)(void) = h ? (void (*)(void))dlsym(h, "SACLockScreenImmediate") : NULL;
		if (lock) {
			lock();
			return 1;
		}
		run_osascript(@"tell application \"System Events\" to keystroke \"q\" using {command down, control down}");
		return 1;
	}
	case 1: run_osascript(@"tell application \"loginwindow\" to «event aevtrlgo»"); return 1;
	case 2: run_osascript(@"tell application \"loginwindow\" to «event aevtrrst»"); return 1;
	case 3: run_osascript(@"tell application \"loginwindow\" to «event aevtrsdn»"); return 1;
	case 4: run_osascript(@"tell application \"System Events\" to sleep"); return 1;
	default: return 0; // secure attention sequence does not exist on macOS
	}
}

// ---------------------------------------------------------------------------
// clipboard

int64_t wpr_clip_seq(void) { return (int64_t)NSPasteboard.generalPasteboard.changeCount; }

char *wpr_clip_get_text(void) {
	@autoreleasepool {
		NSString *s = [NSPasteboard.generalPasteboard stringForType:NSPasteboardTypeString];
		if (!s) return NULL;
		return strdup(s.UTF8String ?: "");
	}
}

int wpr_clip_set_text(const char *utf8) {
	@autoreleasepool {
		NSPasteboard *pb = NSPasteboard.generalPasteboard;
		[pb clearContents];
		return [pb setString:[NSString stringWithUTF8String:utf8 ?: ""] forType:NSPasteboardTypeString] ? 1 : 0;
	}
}

uint8_t *wpr_clip_get_png(int *len) {
	@autoreleasepool {
		NSPasteboard *pb = NSPasteboard.generalPasteboard;
		NSData *d = [pb dataForType:NSPasteboardTypePNG];
		if (!d) {
			NSData *tiff = [pb dataForType:NSPasteboardTypeTIFF];
			if (tiff) {
				NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiff];
				d = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
			}
		}
		if (!d || d.length == 0) return NULL;
		uint8_t *out = malloc(d.length);
		memcpy(out, d.bytes, d.length);
		*len = (int)d.length;
		return out;
	}
}

int wpr_clip_set_png(const uint8_t *png, int len) {
	@autoreleasepool {
		NSPasteboard *pb = NSPasteboard.generalPasteboard;
		[pb clearContents];
		return [pb setData:[NSData dataWithBytes:png length:len] forType:NSPasteboardTypePNG] ? 1 : 0;
	}
}

void wpr_free(void *p) { free(p); }

// ---------------------------------------------------------------------------
// main loop (darwin only): AppKit needs the process main thread for windows.

void wpr_run_main_loop(void) {
	@autoreleasepool {
		[NSApplication sharedApplication];
		[NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
		[NSApp run];
	}
}
