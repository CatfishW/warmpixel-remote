package com.warmpixel.remote

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Hardware MediaCodec Surface encoder (H.264 / HEVC) fed by HostService's
 * persistent VirtualDisplay. Produces Annex-B access units with SPS/PPS
 * prepended to every keyframe for zero-latency WebRTC delivery.
 */
class ScreenCapture(
    val handle: Long,
    rawW: Int,
    rawH: Int,
    private val fps: Int,
    private val kbps: Int,
    codecType: Int,
) {
    private val rawWidth: Int = rawW.coerceAtLeast(16)
    private val rawHeight: Int = rawH.coerceAtLeast(16)
    var width: Int = (rawWidth and 1.inv()).coerceAtLeast(16)
        private set
    var height: Int = (rawHeight and 1.inv()).coerceAtLeast(16)
        private set
    private val mime: String = if (codecType == 1) MediaFormat.MIMETYPE_VIDEO_HEVC else MediaFormat.MIMETYPE_VIDEO_AVC
    private val stopped = AtomicBoolean(false)

    private val lock = Any()
    private val drainLock = Any()
    private var codec: MediaCodec? = null
    private var inputSurface: Surface? = null
    private var worker: Thread? = null
    private var codecReleased = false
    @Volatile private var configBytes: ByteArray? = null

    fun start(dpi: Int): String? {
        if (stopped.get()) {
            return "编码器已停止"
        }
        if (!HostService.hasProjection()) {
            return "请在手机上点击「屏幕录制 → 去授权」开启画面采集"
        }
        var localEnc: MediaCodec? = null
        var localSurf: Surface? = null
        return try {
            val enc = MediaCodec.createEncoderByType(mime)
            localEnc = enc
            val caps = try {
                enc.codecInfo.getCapabilitiesForType(mime)
            } catch (_: Throwable) {
                null
            }
            val (alignedW, alignedH) = resolveDimensions(caps?.videoCapabilities)
            width = alignedW
            height = alignedH

            configureEncoder(enc, caps, alignedW, alignedH)
            val surface = enc.createInputSurface()
            localSurf = surface
            enc.start()

            synchronized(lock) {
                if (stopped.get()) {
                    try { enc.stop() } catch (_: Throwable) {}
                    try { enc.release() } catch (_: Throwable) {}
                    try { surface.release() } catch (_: Throwable) {}
                    return "编码器已停止"
                }
                codec = enc
                inputSurface = surface
            }
            localEnc = null
            localSurf = null

            val attached = HostService.attachSurface(surface, alignedW, alignedH, dpi)
            if (!attached) {
                stop()
                return "屏幕采集授权已失效，请重新授权"
            }

            synchronized(lock) {
                if (stopped.get()) {
                    return "编码器已停止"
                }
                val t = Thread({ drainLoop(enc) }, "wpr-venc-$handle").apply {
                    priority = Thread.MAX_PRIORITY
                }
                worker = t
                t.start()
            }
            null
        } catch (e: Throwable) {
            Log.e(TAG, "start encoder ($mime ${width}x$height) failed", e)
            try { localEnc?.release() } catch (_: Throwable) {}
            try { localSurf?.release() } catch (_: Throwable) {}
            stop()
            e.message ?: "硬件编码器启动失败"
        }
    }

    private fun alignDown(value: Int, align: Int): Int {
        val a = align.coerceAtLeast(2)
        val aligned = (value / a) * a
        return aligned.coerceAtLeast(maxOf(16, a))
    }

    private fun resolveDimensions(vc: MediaCodecInfo.VideoCapabilities?): Pair<Int, Int> {
        if (vc == null) {
            return alignDown(rawWidth, 16) to alignDown(rawHeight, 16)
        }
        val wAlign = vc.widthAlignment.coerceAtLeast(2)
        val hAlign = vc.heightAlignment.coerceAtLeast(2)
        var w = alignDown(rawWidth, wAlign)
        var h = alignDown(rawHeight, hAlign)
        if (vc.isSizeSupported(w, h)) return w to h

        val maxW = vc.supportedWidths.upper
        val maxH = vc.supportedHeights.upper
        val minW = vc.supportedWidths.lower.coerceAtLeast(16)
        val minH = vc.supportedHeights.lower.coerceAtLeast(16)
        val scale = minOf(1.0, maxW.toDouble() / w.coerceAtLeast(1), maxH.toDouble() / h.coerceAtLeast(1))
        val strictWAlign = maxOf(16, wAlign)
        val strictHAlign = maxOf(16, hAlign)
        w = alignDown((w * scale).toInt(), strictWAlign).coerceIn(minW, maxW)
        h = alignDown((h * scale).toInt(), strictHAlign).coerceIn(minH, maxH)
        if (vc.isSizeSupported(w, h)) return w to h

        w = alignDown(w, wAlign).coerceIn(minW, maxW)
        h = alignDown(h, hAlign).coerceIn(minH, maxH)
        return w to h
    }

    private fun baseFormat(w: Int, h: Int, bitrateBps: Int, clampedFps: Int): MediaFormat {
        return MediaFormat.createVideoFormat(mime, w, h).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, bitrateBps)
            setInteger(MediaFormat.KEY_FRAME_RATE, clampedFps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, I_FRAME_INTERVAL_SEC)
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, REPEAT_PREVIOUS_FRAME_US)
        }
    }

    private fun configureEncoder(enc: MediaCodec, caps: MediaCodecInfo.CodecCapabilities?, w: Int, h: Int) {
        val bitrateBps = kbps.coerceIn(800, 120_000) * 1000
        val clampedFps = fps.coerceIn(15, 120)

        val tuned = baseFormat(w, h, bitrateBps, clampedFps).apply {
            setInteger(MediaFormat.KEY_PRIORITY, 0) // realtime
            if (Build.VERSION.SDK_INT >= 23) {
                setInteger(MediaFormat.KEY_OPERATING_RATE, clampedFps)
            }
            if (Build.VERSION.SDK_INT >= 26) {
                setInteger(MediaFormat.KEY_LATENCY, 1)
            }
            if (Build.VERSION.SDK_INT >= 24) {
                setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT709)
                setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED)
                setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_SDR_VIDEO)
            }
            setFloat(KEY_MAX_FPS_TO_ENCODER, clampedFps.toFloat())
            if (mime == MediaFormat.MIMETYPE_VIDEO_AVC) {
                val maxHighLevel = caps?.profileLevels
                    ?.filter { it.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileHigh }
                    ?.maxOfOrNull { it.level }
                if (maxHighLevel != null) {
                    val level = if (maxHighLevel >= MediaCodecInfo.CodecProfileLevel.AVCLevel31) {
                        minOf(maxHighLevel, MediaCodecInfo.CodecProfileLevel.AVCLevel52)
                    } else {
                        maxHighLevel
                    }
                    setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileHigh)
                    setInteger(MediaFormat.KEY_LEVEL, level)
                }
            }
        }
        try {
            enc.configure(tuned, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            return
        } catch (e: Exception) {
            Log.w(TAG, "tuned configure ($mime ${w}x$h) rejected, falling back: ${e.message}")
            try { enc.reset() } catch (_: Throwable) {}
        }

        // Retry without profile/level/operating-rate/latency hints on strict OEM HALs.
        val compat = baseFormat(w, h, bitrateBps, clampedFps).apply {
            setInteger(MediaFormat.KEY_PRIORITY, 0)
            if (Build.VERSION.SDK_INT >= 24) {
                setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT709)
                setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED)
                setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_SDR_VIDEO)
            }
        }
        try {
            enc.configure(compat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            return
        } catch (e: Exception) {
            Log.w(TAG, "compat configure ($mime ${w}x$h) rejected, retrying basic: ${e.message}")
            try { enc.reset() } catch (_: Throwable) {}
        }

        val basic = baseFormat(w, h, bitrateBps, clampedFps)
        enc.configure(basic, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
    }

    private fun measureEncodeUs(ptsUs: Long): Int {
        if (ptsUs <= 0L) return DEFAULT_ENC_US
        // SurfaceFlinger / VirtualDisplay timestamps normally use CLOCK_MONOTONIC (System.nanoTime),
        // while some OEM HALs use CLOCK_BOOTTIME (elapsedRealtimeNanos) or a 0-based PTS origin.
        val monoDelta = (System.nanoTime() / 1000L) - ptsUs
        if (monoDelta in 0L..MAX_VALID_ENC_US) {
            return monoDelta.toInt()
        }
        val bootDelta = (SystemClock.elapsedRealtimeNanos() / 1000L) - ptsUs
        if (bootDelta in 0L..MAX_VALID_ENC_US) {
            return bootDelta.toInt()
        }
        return DEFAULT_ENC_US
    }

    private fun drainLoop(enc: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        var scratch = ByteArray(256 * 1024)
        var lastCapUs = 0L
        while (!stopped.get() && !Thread.currentThread().isInterrupted) {
            var total = 0
            var isKey = false
            var deliver = false
            var encUs = DEFAULT_ENC_US
            var eos = false

            synchronized(drainLock) {
                if (codecReleased || stopped.get()) return
                val idx = try {
                    enc.dequeueOutputBuffer(info, 10_000L)
                } catch (_: Throwable) {
                    return
                }
                if (idx < 0) return@synchronized
                try {
                    eos = (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                    val buf = enc.getOutputBuffer(idx)
                    val size = info.size
                    if (buf != null && size > 0) {
                        buf.position(info.offset)
                        buf.limit(info.offset + size)
                        val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        isKey = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
                        if (isConfig) {
                            val cfg = ByteArray(size)
                            buf.get(cfg)
                            configBytes = cfg
                        } else {
                            val cfg = if (isKey) configBytes else null
                            val needPrefix = cfg != null && cfg.isNotEmpty()
                            total = size + (if (needPrefix) cfg!!.size else 0)
                            if (scratch.size < total) {
                                scratch = ByteArray(maxOf(total, scratch.size * 2))
                            }
                            var off = 0
                            if (needPrefix) {
                                System.arraycopy(cfg!!, 0, scratch, 0, cfg.size)
                                off = cfg.size
                            }
                            buf.get(scratch, off, size)
                            encUs = measureEncodeUs(info.presentationTimeUs)
                            deliver = true
                        }
                    }
                } finally {
                    try {
                        enc.releaseOutputBuffer(idx, false)
                    } catch (_: Throwable) {}
                }
            }

            if (deliver && !stopped.get()) {
                val rawCapUs = System.currentTimeMillis() * 1000L - encUs.toLong()
                val capUs = maxOf(lastCapUs + 1L, rawCapUs)
                lastCapUs = capUs
                HostBridge.deliverVideoFrame(handle, scratch, 0, total, isKey, capUs, encUs)
            }
            if (eos) break
        }
    }

    fun requestKeyframe() {
        synchronized(lock) {
            val enc = codec ?: return
            if (stopped.get()) return
            try {
                val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                enc.setParameters(b)
            } catch (_: Throwable) {}
        }
    }

    fun setBitrate(kbps: Int) {
        synchronized(lock) {
            val enc = codec ?: return
            if (stopped.get()) return
            try {
                val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, kbps.coerceIn(500, 120_000) * 1000) }
                enc.setParameters(b)
            } catch (_: Throwable) {}
        }
    }

    fun stop() {
        if (!stopped.compareAndSet(false, true)) return
        val surf: Surface?
        val enc: MediaCodec?
        val w: Thread?
        synchronized(lock) {
            surf = inputSurface
            inputSurface = null
            enc = codec
            codec = null
            w = worker
            worker = null
        }
        if (surf != null) {
            HostService.detachSurface(surf)
        }
        if (enc != null) {
            try {
                enc.signalEndOfInputStream()
            } catch (_: Throwable) {}
        }
        if (w != null && w !== Thread.currentThread()) {
            try {
                w.interrupt()
            } catch (_: Throwable) {}
            val deadline = SystemClock.uptimeMillis() + STOP_JOIN_TIMEOUT_MS
            while (w.isAlive) {
                val rem = deadline - SystemClock.uptimeMillis()
                if (rem <= 0L) break
                try {
                    w.join(rem)
                } catch (_: InterruptedException) {
                    // Keep waiting until deadline so drainLoop exits before MediaCodec release.
                }
            }
        }
        synchronized(drainLock) {
            codecReleased = true
            try { enc?.stop() } catch (_: Throwable) {}
            try { enc?.release() } catch (_: Throwable) {}
            try { surf?.release() } catch (_: Throwable) {}
        }
    }

    companion object {
        private const val TAG = "WPRCapture"
        private const val I_FRAME_INTERVAL_SEC = 60
        private const val REPEAT_PREVIOUS_FRAME_US = 250_000L // 4 fps static settle (< 6 fps ABR moving threshold)
        private const val KEY_MAX_FPS_TO_ENCODER = "max-fps-to-encoder"
        private const val STOP_JOIN_TIMEOUT_MS = 2000L
        private const val DEFAULT_ENC_US = 2_000
        private const val MAX_VALID_ENC_US = 100_000L

        fun isCodecSupported(codec: Int): Boolean {
            if (codec == 0) return true // H.264 is universally supported on Android 7+
            if (codec != 1) return false // Prefer hardware H.265 / H.264 on mobile
            return try {
                val list = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
                list.any { info ->
                    if (!info.isEncoder) return@any false
                    if (!info.supportedTypes.any { it.equals(MediaFormat.MIMETYPE_VIDEO_HEVC, true) }) return@any false
                    if (Build.VERSION.SDK_INT >= 29) info.isHardwareAccelerated
                    else !info.name.startsWith("OMX.google.", true) && !info.name.startsWith("c2.android.", true)
                }
            } catch (_: Throwable) {
                false
            }
        }
    }
}
