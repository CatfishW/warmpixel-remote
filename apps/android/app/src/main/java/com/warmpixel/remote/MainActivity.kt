package com.warmpixel.remote

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader

/**
 * Warmpixel Remote controller for Android: the bundled web client served from a
 * real https origin (WebViewAssetLoader), so WebRTC/clipboard/crypto all work,
 * plus immersive mode + keep-awake while a session is open.
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private var inSession = false
    private val updater by lazy {
        Updater(this) { json ->
            runOnUiThread { web.evaluateJavascript("window.dispatchEvent(new CustomEvent('wpr-app-update',{detail:$json}))", null) }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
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
        web.setBackgroundColor(0xFFF3EAD8.toInt())
        web.overScrollMode = WebView.OVER_SCROLL_NEVER
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                return u.scheme != "https" || u.host != "appassets.androidplatform.net" ||
                    u.port != -1 || !u.path.orEmpty().startsWith("/assets/web/")
            }
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)
        }
        web.webChromeClient = WebChromeClient()
        web.addJavascriptInterface(Bridge(), "WPRNative")
        setContentView(web)
        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else web.loadUrl("https://appassets.androidplatform.net/assets/web/index.html")
        updater.check(false)
    }

    override fun onResume() {
        super.onResume()
        updater.check(false) // throttled to every 6 h
    }


    inner class Bridge {
        @JavascriptInterface
        fun session(on: Boolean) = runOnUiThread {
            inSession = on
            val c = WindowInsetsControllerCompat(window, web)
            @Suppress("DEPRECATION")
            val display = windowManager.defaultDisplay
            val attrs = window.attributes
            attrs.preferredDisplayModeId = if (on) display.supportedModes
                .filter { it.physicalWidth == display.mode.physicalWidth && it.physicalHeight == display.mode.physicalHeight }
                .maxByOrNull { it.refreshRate }?.modeId ?: 0 else 0
            window.attributes = attrs
            if (on) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                c.hide(WindowInsetsCompat.Type.systemBars())
                c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                c.show(WindowInsetsCompat.Type.systemBars())
            }
        }

        @JavascriptInterface
        fun haptic() = runOnUiThread { web.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP) }

        @JavascriptInterface
        fun platform(): String = "android"

        // In-app updates (设置 → 检查更新, and the 新版本 banner on the home screen).
        @JavascriptInterface
        fun appVersion(): String = updater.versionName()

        @JavascriptInterface
        fun updateState(): String = updater.stateJson()

        @JavascriptInterface
        fun checkUpdate() = updater.check(true)

        @JavascriptInterface
        fun installUpdate() = runOnUiThread { updater.install(this@MainActivity) }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK && !inSession && web.canGoBack()) {
            web.goBack(); return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }
}
