package com.warmpixel.remote

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import java.io.ByteArrayOutputStream
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import kotlin.concurrent.thread

/**
 * In-app updates for the sideloaded APK: reads download/latest.json, downloads a
 * newer APK in the background, checks its size and SHA-256, then hands it to the
 * system installer (Android always shows its own confirm screen for apps outside
 * a store). Android also refuses an APK signed with a different key, so a
 * tampered download cannot replace the app.
 */
class Updater(private val ctx: Context, private val emit: (String) -> Unit) {
    private external fun verifyManifest(key: ByteArray, body: ByteArray, signature: ByteArray): Boolean
    private val bases = listOf("https://remote.warmpix.com/download/", "https://8.137.174.59:26421/wpr/download/")
    private val dir = File(ctx.cacheDir, "updates").apply { mkdirs() }

    @Volatile private var state = JSONObject().put("state", "")
    @Volatile private var busy = false
    @Volatile private var readyFile: File? = null
    @Volatile private var nextCheck = 0L

    fun stateJson(): String = state.toString()

    private fun set(o: JSONObject) {
        o.put("current", versionName())
        state = o
        emit(o.toString())
    }

    fun versionName(): String = ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: ""

    private fun versionCode(): Long {
        val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        return if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode else @Suppress("DEPRECATION") pi.versionCode.toLong()
    }

    // Each new process revalidates the cached APK so its install button survives
    // Android reclaiming the activity. An elapsed clock tolerates wall-clock changes.
    @Synchronized
    fun check(force: Boolean) {
        if (busy || state.optString("state") == "installing") return
        if (!force && SystemClock.elapsedRealtime() < nextCheck) return
        busy = true
        thread(name = "wpr-update") {
            try {
                doCheck()
                nextCheck = SystemClock.elapsedRealtime() + 12 * 60_000L
            } catch (e: Exception) {
                nextCheck = SystemClock.elapsedRealtime() + 60_000L
                set(JSONObject().put("state", "error").put("error", e.message ?: e.toString()))
            } finally {
                busy = false
            }
        }
    }

    private fun get(url: String, limit: Int): ByteArray {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 10_000; c.readTimeout = 20_000
        c.setRequestProperty("Cache-Control", "no-cache")
        try {
            if (c.responseCode != 200) throw Exception("HTTP ${c.responseCode}")
            return c.inputStream.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    require(out.size() + n <= limit) { "更新信息过大" }
                    out.write(buf, 0, n)
                }
                out.toByteArray()
            }
        } finally { c.disconnect() }
    }

    private fun doCheck() {
        set(JSONObject().put("state", "checking"))
        var base = ""
        var m: JSONObject? = null
        var lastErr: Exception? = null
        for (b in bases) {
            try {
                val body = get(b + "latest.json", 1 shl 20)
                val signature = Base64.decode(get(b + "latest.json.sig", 256), Base64.DEFAULT)
                require(verifyManifest(publicKey, body, signature)) { "更新清单签名无效" }
                m = JSONObject(body.toString(Charsets.UTF_8))
                base = b
                break
            } catch (e: Exception) { lastErr = e }
        }
        val man = m ?: throw (lastErr ?: Exception("无法获取更新信息"))
        val androidRelease = man.optJSONObject("android")
        val code = androidRelease?.optLong("versionCode") ?: 0
        val version = androidRelease?.optString("versionName", man.optString("version")) ?: man.optString("version")
        val notes = androidRelease?.optString("notes", man.optString("notes")) ?: man.optString("notes")
        if (code <= versionCode()) {
            set(JSONObject().put("state", "latest").put("latest", version)); return
        }
        val f = man.getJSONObject("files").optJSONObject("android") ?: run {
            set(JSONObject().put("state", "latest").put("latest", version)); return
        }
        val size = f.getLong("size")
        val sha = f.getString("sha256").lowercase()
        val url = f.getString("url").let { if (it.startsWith("https://")) it else base + it.trimStart('/') }
        require(size in 1..(512L shl 20) && sha.matches(Regex("[0-9a-f]{64}")) && URL(url).protocol == "https") { "无效的安装包信息" }
        val apk = File(dir, "wpr-$code.apk")
        if (!(apk.length() == size && sha256(apk) == sha)) {
            dir.listFiles()?.forEach { it.delete() }
            set(JSONObject().put("state", "downloading").put("latest", version).put("progress", 0))
            download(url, apk, size, version)
            if (apk.length() != size || sha256(apk) != sha) {
                apk.delete(); throw Exception("安装包校验失败")
            }
        }
        readyFile = apk
        set(JSONObject().put("state", "ready").put("latest", version).put("notes", notes))
    }

    private fun download(url: String, dst: File, size: Long, version: String) {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 10_000; c.readTimeout = 30_000
        try {
            if (c.responseCode != 200) throw Exception("下载失败 HTTP ${c.responseCode}")
            var done = 0L
            var lastEmit = 0L
            c.inputStream.use { input ->
                dst.outputStream().use { out ->
                    val buf = ByteArray(128 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        done += n
                        if (done > size) throw Exception("安装包大小不符")
                        out.write(buf, 0, n)
                        val t = System.currentTimeMillis()
                        if (t - lastEmit > 400) {
                            lastEmit = t
                            set(JSONObject().put("state", "downloading").put("latest", version).put("progress", done.toDouble() / size))
                        }
                    }
                }
            }
        } finally { c.disconnect() }
    }

    private fun sha256(f: File): String {
        if (!f.exists()) return ""
        val md = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { s ->
            val buf = ByteArray(128 * 1024)
            while (true) { val n = s.read(buf); if (n < 0) break; md.update(buf, 0, n) }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    fun returnedFromInstaller() {
        if (state.optString("state") == "installing" || state.optBoolean("needsPermission")) {
            // A cancelled installer or a trip to Settings must leave a usable retry.
            val ready = JSONObject(state.toString()).put("state", "ready")
            if (Build.VERSION.SDK_INT < 26 || ctx.packageManager.canRequestPackageInstalls()) ready.remove("needsPermission")
            set(ready)
        }
    }

    /** Opens the system installer for the downloaded APK. */
    fun install(activity: android.app.Activity) {
        if (busy || state.optString("state") != "ready") return
        val apk = readyFile?.takeIf { it.isFile } ?: return check(true)
        try {
            if (Build.VERSION.SDK_INT >= 26 && !ctx.packageManager.canRequestPackageInstalls()) {
                set(JSONObject(state.toString()).put("needsPermission", true))
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.packageName)))
                return
            }
            // Start the allowed system confirmation directly from the foreground
            // activity in response to the user's tap.
            val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".updates", apk)
            val openInstaller = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            activity.startActivity(openInstaller)
            set(JSONObject(state.toString()).put("state", "installing"))
        } catch (e: Exception) {
            set(JSONObject().put("state", "error").put("error", "无法启动安装，请重新检查更新。${e.message.orEmpty()}"))
        }
    }

    companion object {
        init { System.loadLibrary("wpr") }
        private val publicKey = Base64.decode("HsImpOTMiJUpwzNOeNUCd6EtlQBTqkA7kRTqKkHiRo8=", Base64.DEFAULT)
    }
}
