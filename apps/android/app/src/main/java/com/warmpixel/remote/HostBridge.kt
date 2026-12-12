package com.warmpixel.remote

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.WindowManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

/**
 * JNI singleton bridging the embedded Go host engine (libwprhost.so) with
 * Android screen capture (HostService + ScreenCapture), touch/nav injection
 * (RemoteInputService), clipboard, and the WebView UI.
 */
object HostBridge {
    private const val TAG = "WPRHostBridge"
    private val started = AtomicBoolean(false)
    private val main = Handler(Looper.getMainLooper())
    private val captures = ConcurrentHashMap<Long, ScreenCapture>()
    private val clipSeq = AtomicLong(1L)

    @Volatile private var appCtx: Context? = null
    @Volatile private var activityRef: WeakReference<MainActivity>? = null
    @Volatile private var eventSink: ((String) -> Unit)? = null
    @Volatile private var lastSetClip: String = ""

    private external fun nativeStart(dataDir: String, deviceName: String, defaultServer: String)
    private external fun nativeStop()
    private external fun nativeApi(path: String, bodyJson: String?): String
    private external fun nativeOnVideoFrame(handle: Long, data: ByteArray, offset: Int, length: Int, key: Boolean, capUs: Long, encUs: Int)
    private external fun nativeOnVideoStopped(handle: Long, reason: String)

    init {
        System.loadLibrary("wprhost")
    }

    fun ensureStarted(context: Context) {
        val ctx = context.applicationContext
        appCtx = ctx
        if (!started.compareAndSet(false, true)) return

        val dataDir = File(ctx.filesDir, "wpr-host").apply { mkdirs() }.absolutePath
        val name = deviceDisplayName()
        nativeStart(dataDir, name, "https://remote.warmpix.com")
        watchClipboard(ctx)
        watchNetwork(ctx)
    }

    fun attachActivity(activity: MainActivity?, sink: ((String) -> Unit)?) {
        activityRef = activity?.let { WeakReference(it) }
        eventSink = sink
    }

    fun api(path: String, bodyJson: String?): String {
        if (!started.get()) {
            return """{"ok":false,"error":"手机被控服务尚未初始化"}"""
        }
        return try {
            nativeApi(path, bodyJson)
        } catch (e: Throwable) {
            Log.e(TAG, "nativeApi($path) error", e)
            JSONObject().put("ok", false).put("error", e.message ?: "internal").toString()
        }
    }

    fun deliverVideoFrame(handle: Long, data: ByteArray, offset: Int, length: Int, key: Boolean, capUs: Long, encUs: Int) {
        nativeOnVideoFrame(handle, data, offset, length, key, capUs, encUs)
    }

    fun onDisplayRotated() {
        for (h in captures.keys.toList()) {
            nativeOnVideoStopped(h, "orientation")
        }
    }

    fun onProjectionRevoked(reason: String) {
        val list = captures.values.toList()
        captures.clear()
        for (cap in list) {
            cap.stop()
            nativeOnVideoStopped(cap.handle, reason)
        }
    }

    fun emitStateRefresh() {
        onHostEvent("""{"type":"status-refresh"}""")
    }

    fun displayMetrics(ctx: Context): Triple<Int, Int, Int> {
        val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val dpi = ctx.resources.displayMetrics.densityDpi.coerceIn(120, 640)
        return if (Build.VERSION.SDK_INT >= 30) {
            val b = wm.currentWindowMetrics.bounds
            Triple(b.width().coerceAtLeast(16), b.height().coerceAtLeast(16), dpi)
        } else {
            val pt = Point()
            val dm = DisplayMetrics()
            @Suppress("DEPRECATION")
            val d = wm.defaultDisplay
            @Suppress("DEPRECATION")
            d.getRealSize(pt)
            @Suppress("DEPRECATION")
            d.getRealMetrics(dm)
            Triple(pt.x.coerceAtLeast(16), pt.y.coerceAtLeast(16), dm.densityDpi.coerceIn(120, 640))
        }
    }

    internal fun refreshRate(ctx: Context): Int {
        return try {
            val dm = ctx.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
            val d: Display? = dm?.getDisplay(Display.DEFAULT_DISPLAY)
            if (d != null) {
                val active = d.refreshRate
                val mode = d.mode
                val maxMode = if (mode != null) {
                    d.supportedModes
                        ?.filter { it.physicalWidth == mode.physicalWidth && it.physicalHeight == mode.physicalHeight }
                        ?.maxOfOrNull { it.refreshRate }
                } else {
                    d.supportedModes?.maxOfOrNull { it.refreshRate }
                }
                val hz = maxOf(active, maxMode ?: active)
                if (hz.isFinite()) hz.roundToInt().coerceIn(30, 240) else 60
            } else {
                60
            }
        } catch (_: Throwable) {
            60
        }
    }

    private fun deviceDisplayName(): String {
        val brand = Build.BRAND?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty()
        if (model.isEmpty()) return "Android"
        return if (brand.isNotEmpty() && !model.startsWith(brand, ignoreCase = true)) {
            "${brand.replaceFirstChar { it.uppercase() }} $model"
        } else {
            model
        }
    }

    private fun watchClipboard(ctx: Context) {
        main.post {
            try {
                val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.addPrimaryClipChangedListener {
                    clipSeq.incrementAndGet()
                }
            } catch (_: Throwable) {}
        }
    }

    private fun watchNetwork(ctx: Context) {
        try {
            val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            var first = true
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (first) {
                        first = false
                        return
                    }
                    // Wi-Fi <-> 5G transition: nudge Go agent to reconnect immediately.
                    Thread { api("reconnect", "{}") }.start()
                }
            })
        } catch (_: Throwable) {}
    }

    // ---- Callbacks invoked from Go via JNI (keep exact names & signatures!) ----

    @JvmName("onHostEvent")
    fun onHostEvent(json: String) {
        val safe = json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        eventSink?.invoke(safe)
    }

    @JvmName("getDisplaysJson")
    fun getDisplaysJson(): String {
        val ctx = appCtx ?: return "[]"
        val (w, h, _) = displayMetrics(ctx)
        val hz = refreshRate(ctx)
        val arr = JSONArray().put(
            JSONObject()
                .put("id", 0)
                .put("x", 0)
                .put("y", 0)
                .put("w", w)
                .put("h", h)
                .put("pw", w)
                .put("ph", h)
                .put("primary", true)
                .put("hz", hz)
                .put("name", deviceDisplayName())
        )
        return arr.toString()
    }

    @JvmName("hasPerm")
    fun hasPerm(which: Int): Boolean = when (which) {
        0 -> HostService.hasProjection()
        1 -> RemoteInputService.isEnabled()
        else -> false
    }

    @JvmName("requestPerm")
    fun requestPerm(which: Int) {
        main.post {
            val act = activityRef?.get()
            when (which) {
                0 -> act?.requestScreenCapturePermission()
                1 -> {
                    val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    (act ?: appCtx)?.startActivity(intent)
                }
                2 -> {
                    val ctx = act ?: appCtx ?: return@post
                    val intent = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        android.net.Uri.fromParts("package", ctx.packageName, null)
                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    ctx.startActivity(intent)
                }
            }
        }
    }

    @JvmName("isCodecSupported")
    fun isCodecSupported(codec: Int): Boolean = ScreenCapture.isCodecSupported(codec)

    @JvmName("startVideo")
    fun startVideo(handle: Long, w: Int, h: Int, fps: Int, kbps: Int, codec: Int): String {
        val ctx = appCtx ?: return "android context unavailable"
        val (_, _, dpi) = displayMetrics(ctx)
        val cap = ScreenCapture(handle, w, h, fps, kbps, codec)
        val err = cap.start(dpi)
        if (err != null) return err
        captures[handle] = cap
        return ""
    }

    @JvmName("stopVideo")
    fun stopVideo(handle: Long) {
        captures.remove(handle)?.stop()
    }

    @JvmName("videoKeyframe")
    fun videoKeyframe(handle: Long) {
        captures[handle]?.requestKeyframe()
    }

    @JvmName("videoBitrate")
    fun videoBitrate(handle: Long, kbps: Int) {
        captures[handle]?.setBitrate(kbps)
    }

    @JvmName("videoFps")
    fun videoFps(handle: Long, fps: Int) {
        // Surface MediaCodec tracks display frame timing automatically.
    }

    @JvmName("onMouseAbs")
    fun onMouseAbs(nx: Double, ny: Double) {
        RemoteInputService.instance?.handleMouseAbs(nx, ny)
    }

    @JvmName("onMouseRel")
    fun onMouseRel(dx: Int, dy: Int) {
        RemoteInputService.instance?.handleMouseRel(dx, dy)
    }

    @JvmName("onMouseButton")
    fun onMouseButton(btn: Int, down: Boolean) {
        RemoteInputService.instance?.handleMouseButton(btn, down)
    }

    @JvmName("onMouseWheel")
    fun onMouseWheel(dx: Int, dy: Int) {
        RemoteInputService.instance?.handleMouseWheel(dx, dy)
    }

    @JvmName("onReleaseAll")
    fun onReleaseAll() {
        RemoteInputService.instance?.handleReleaseAll()
    }

    @JvmName("onKey")
    fun onKey(hid: Int, down: Boolean) {
        RemoteInputService.instance?.handleKey(hid, down)
    }

    @JvmName("onText")
    fun onText(text: String) {
        RemoteInputService.instance?.handleText(text)
    }

    @JvmName("onMobileNav")
    fun onMobileNav(action: String) {
        RemoteInputService.instance?.handleMobileNav(action)
    }

    @JvmName("onPower")
    fun onPower(action: Int): Boolean {
        val svc = RemoteInputService.instance ?: return false
        return when (action) {
            0 -> svc.handleMobileNav("lock") // lock screen
            else -> svc.handleMobileNav("power_dialog")
        }
    }

    @JvmName("getClipSeq")
    fun getClipSeq(): Long = clipSeq.get()

    @JvmName("getClipText")
    fun getClipText(): String? {
        val ctx = appCtx ?: return null
        var result: String? = null
        val latch = java.util.concurrent.CountDownLatch(1)
        main.post {
            try {
                val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val clip = cm.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    val txt = clip.getItemAt(0).coerceToText(ctx)?.toString()
                    if (!txt.isNullOrEmpty() && txt != lastSetClip) {
                        result = txt
                    }
                }
            } catch (_: Throwable) {}
            latch.countDown()
        }
        try { latch.await(200, java.util.concurrent.TimeUnit.MILLISECONDS) } catch (_: Throwable) {}
        return result
    }

    @JvmName("setClipText")
    fun setClipText(text: String) {
        val ctx = appCtx ?: return
        lastSetClip = text
        main.post {
            try {
                val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("Warmpixel Remote", text))
            } catch (_: Throwable) {}
        }
    }
}
