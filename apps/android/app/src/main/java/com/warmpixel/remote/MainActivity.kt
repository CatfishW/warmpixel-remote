package com.warmpixel.remote

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.view.Display
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlin.math.roundToInt

/**
 * Warmpixel Remote for Android: full controller + native Android host (PC->Phone
 * and Phone->Phone remote control & silent view-only).
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var frame: FrameLayout
    private var dark = false
    private var inSession = false
    private val updateTick = object : Runnable {
        override fun run() {
            if (isFinishing || isDestroyed) return
            if (!inSession) updater.check(false)
            web.postDelayed(this, 60_000L)
        }
    }
    private val updater by lazy {
        Updater(this) { json ->
            runOnUiThread {
                if (isFinishing || isDestroyed || !::web.isInitialized) return@runOnUiThread
                web.evaluateJavascript("window.dispatchEvent(new CustomEvent('wpr-app-update',{detail:$json}))", null)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        HostBridge.ensureStarted(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(false)
        }
        frame = FrameLayout(this)
        frame.addView(web)
        // Keep the entire scrolling viewport inside the system bars, including
        // when a cutout moves to the side or the keyboard replaces the nav bar.
        ViewCompat.setOnApplyWindowInsetsListener(frame) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            WindowInsetsCompat.CONSUMED
        }
        paintSystemBars()
        web.overScrollMode = WebView.OVER_SCROLL_NEVER
        if (Build.VERSION.SDK_INT >= 26) {
            web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                return u.scheme != "https" || u.host != "appassets.androidplatform.net" ||
                    u.port != -1 || !u.path.orEmpty().startsWith("/assets/web/")
            }
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                injectRefreshHz()
            }
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                injectRefreshHz()
            }
        }
        web.webChromeClient = WebChromeClient()
        web.addJavascriptInterface(Bridge(), "WPRNative")
        val initialHz = maxDisplayRefreshHz()
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                WebViewCompat.addDocumentStartJavaScript(
                    web,
                    "window.__wprRefreshHz=$initialHz;",
                    setOf("https://appassets.androidplatform.net")
                )
            }
        } catch (_: Throwable) {}
        HostBridge.attachActivity(this) { json ->
            runOnUiThread {
                if (isFinishing || isDestroyed || !::web.isInitialized) return@runOnUiThread
                web.evaluateJavascript("window.dispatchEvent(new CustomEvent('wpr-host-event',{detail:$json}))", null)
            }
        }
        setContentView(frame)
        val version = updater.versionName()
        if (savedInstanceState?.getString("appVersion") != version || web.restoreState(savedInstanceState) == null) {
            web.loadUrl("https://appassets.androidplatform.net/assets/web/index.html?v=$version")
        }
    }

    fun requestScreenCapturePermission() {
        try {
            val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            @Suppress("DEPRECATION")
            startActivityForResult(mpm.createScreenCaptureIntent(), REQ_MEDIA_PROJECTION)
        } catch (_: Throwable) {}
    }

    @Deprecated("Uses platform MediaProjection result contract")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_MEDIA_PROJECTION && resultCode == RESULT_OK && data != null) {
            val svc = Intent(this, HostService::class.java).apply {
                action = HostService.ACTION_START
                putExtra(HostService.EXTRA_RESULT_CODE, resultCode)
                putExtra(HostService.EXTRA_RESULT_DATA, data)
            }
            ContextCompat.startForegroundService(this, svc)
        }
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        // Ask ViewRoot for individual motion events before WebView coalesces
        // a whole display interval. Keep normal batching outside a session.
        if (inSession && event.actionMasked == MotionEvent.ACTION_DOWN) {
            web.requestUnbufferedDispatch(event)
        }
        return super.dispatchTouchEvent(event)
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        web.resumeTimers()
        updater.returnedFromInstaller()
        HostBridge.emitStateRefresh()
        injectRefreshHz()
        web.evaluateJavascript("window.dispatchEvent(new Event('wpr-app-resume'))", null)
        updateTick.run()
    }

    override fun onPause() {
        web.removeCallbacks(updateTick)
        super.onPause()
    }

    override fun onDestroy() {
        HostBridge.attachActivity(null, null)
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun paintSystemBars() {
        val light = !dark && !inSession
        val background = if (inSession) Color.BLACK else if (dark) 0xFF1F1C18.toInt() else 0xFFF3EAD8.toInt()
        frame.setBackgroundColor(background)
        web.setBackgroundColor(background)
        if (Build.VERSION.SDK_INT < 35) {
            window.statusBarColor = background
            window.navigationBarColor = if (Build.VERSION.SDK_INT >= 26) background else Color.BLACK
        }
        WindowInsetsControllerCompat(window, frame).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    private fun currentDisplay(): Display? {
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                display?.let { return it }
            } catch (_: Throwable) {}
        }
        val dm = getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
        dm?.getDisplay(Display.DEFAULT_DISPLAY)?.let { return it }
        @Suppress("DEPRECATION")
        return try {
            windowManager?.defaultDisplay
        } catch (_: Throwable) {
            null
        }
    }

    private fun maxDisplayRefreshHz(display: Display? = currentDisplay()): Int {
        if (display == null) return HostBridge.refreshRate(this)
        return try {
            val active = display.refreshRate
            val mode = display.mode
            val maxSameSize = if (mode != null) {
                display.supportedModes
                    ?.filter { it.physicalWidth == mode.physicalWidth && it.physicalHeight == mode.physicalHeight }
                    ?.maxOfOrNull { it.refreshRate }
            } else {
                display.supportedModes?.maxOfOrNull { it.refreshRate }
            }
            val hz = maxOf(active, maxSameSize ?: active)
            if (hz.isFinite()) hz.roundToInt().coerceIn(30, 240) else 60
        } catch (_: Throwable) {
            HostBridge.refreshRate(this)
        }
    }

    private fun injectRefreshHz(hz: Int = maxDisplayRefreshHz()) {
        if (isFinishing || isDestroyed || !::web.isInitialized) return
        val safeHz = hz.coerceIn(30, 240)
        web.evaluateJavascript(
            "window.__wprRefreshHz=$safeHz;window.dispatchEvent(new CustomEvent('wpr-refresh-hz',{detail:$safeHz}));",
            null
        )
    }

    inner class Bridge {
        @JavascriptInterface
        fun theme(isDark: Boolean) = runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            dark = isDark
            paintSystemBars()
        }

        @JavascriptInterface
        fun session(on: Boolean) = runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            inSession = on
            paintSystemBars()
            val c = WindowInsetsControllerCompat(window, web)
            val display = currentDisplay()
            val attrs = window.attributes
            val mode = display?.mode
            val bestMode = if (on && display != null) {
                val modes = try { display.supportedModes } catch (_: Throwable) { null }
                if (mode != null && modes != null) {
                    modes.filter { it.physicalWidth == mode.physicalWidth && it.physicalHeight == mode.physicalHeight }
                        .maxByOrNull { it.refreshRate }
                } else {
                    modes?.maxByOrNull { it.refreshRate }
                }
            } else null
            attrs.preferredDisplayModeId = bestMode?.modeId ?: 0
            window.attributes = attrs
            val targetHz = bestMode?.refreshRate?.takeIf { it.isFinite() }?.roundToInt()?.coerceIn(30, 240)
                ?: maxDisplayRefreshHz(display)
            injectRefreshHz(targetHz)
            if (on) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                c.hide(WindowInsetsCompat.Type.systemBars())
                c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                c.show(WindowInsetsCompat.Type.systemBars())
            }
            ViewCompat.requestApplyInsets(frame)
        }

        @JavascriptInterface
        fun haptic() = hapticMs(10)

        @JavascriptInterface
        fun hapticMs(ms: Int) = runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            val dur = when {
                ms >= 20 -> 26L
                ms >= 11 -> 16L
                else -> 11L
            }
            val amp = when {
                ms >= 20 -> 235
                ms >= 11 -> 175
                else -> 115
            }
            var vibrated = false
            try {
                val vib: Vibrator? = if (Build.VERSION.SDK_INT >= 31) {
                    (getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
                } else {
                    @Suppress("DEPRECATION")
                    getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                }
                if (vib?.hasVibrator() == true) {
                    if (Build.VERSION.SDK_INT >= 26) {
                        vib.vibrate(VibrationEffect.createOneShot(dur, amp))
                    } else {
                        @Suppress("DEPRECATION")
                        vib.vibrate(dur)
                    }
                    vibrated = true
                }
            } catch (_: Throwable) {}
            if (!vibrated) {
                @Suppress("DEPRECATION")
                web.performHapticFeedback(
                    HapticFeedbackConstants.KEYBOARD_TAP,
                    HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING or HapticFeedbackConstants.FLAG_IGNORE_GLOBAL_SETTING
                )
            }
        }

        @JavascriptInterface
        fun platform(): String = "android"

        @JavascriptInterface
        fun hasHost(): Boolean = true

        @JavascriptInterface
        fun hostApi(path: String, bodyJson: String?): String = HostBridge.api(path, bodyJson)

        // In-app updates (设置 → 检查更新, and the 新版本 banner on the home screen).
        @JavascriptInterface
        fun appVersion(): String = updater.versionName()

        @JavascriptInterface
        fun updateState(): String = updater.stateJson()

        @JavascriptInterface
        fun checkUpdate() = updater.check(true)

        @JavascriptInterface
        fun installUpdate() = runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            updater.install(this@MainActivity)
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK && !inSession && web.canGoBack()) {
            web.goBack(); return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("appVersion", updater.versionName())
        web.saveState(outState)
    }

    companion object {
        private const val REQ_MEDIA_PROJECTION = 47471
    }
}
