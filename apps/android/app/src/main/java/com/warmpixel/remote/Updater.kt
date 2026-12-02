package com.warmpixel.remote

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.content.pm.PackageInstaller
import android.net.Uri
import android.util.Base64
import java.io.ByteArrayOutputStream
import android.os.Build
import android.provider.Settings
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
    private val prefs = ctx.getSharedPreferences("wpr-update", Context.MODE_PRIVATE)
    private val dir = File(ctx.cacheDir, "updates").apply { mkdirs() }

    @Volatile private var state = JSONObject().put("state", "")
    @Volatile private var busy = false
    private var readyFile: File? = null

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

    /** Checks at most every 6 h unless forced (the 检查更新 button). */
    @Synchronized
    fun check(force: Boolean) {
        if (busy) return
        val now = System.currentTimeMillis()
        if (!force && now - prefs.getLong("last", 0) < 6 * 3600_000L) return
        busy = true
        thread(name = "wpr-update") {
            try {
                doCheck()
                prefs.edit().putLong("last", now).apply()
            } catch (e: Exception) {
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
        val code = man.optJSONObject("android")?.optLong("versionCode") ?: 0
        val version = man.optString("version")
        val notes = man.optString("notes")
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

    /** Opens the system installer for the downloaded APK. */
    fun install(activity: android.app.Activity) {
        val apk = readyFile ?: return
        if (Build.VERSION.SDK_INT >= 26 && !ctx.packageManager.canRequestPackageInstalls()) {
            // First time: let the user allow "install unknown apps" for us, then come back.
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.packageName)))
            set(JSONObject(state.toString()).put("needsPermission", true))
            return
        }
        val pi = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(ctx.packageName)
        val id = pi.createSession(params)
        pi.openSession(id).use { s ->
            s.openWrite("base.apk", 0, apk.length()).use { out -> apk.inputStream().use { it.copyTo(out) }; s.fsync(out) }
            val intent = Intent(ctx, InstallStatusActivity::class.java)
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
            s.commit(PendingIntent.getActivity(ctx, 0, intent, flags).intentSender)
        }
        set(JSONObject(state.toString()).put("state", "installing"))
    }

    companion object {
        init { System.loadLibrary("wpr") }
        private val publicKey = Base64.decode("HsImpOTMiJUpwzNOeNUCd6EtlQBTqkA7kRTqKkHiRo8=", Base64.DEFAULT)
    }
}

// Only PackageInstaller receives the pending intent for this non-exported activity.
class InstallStatusActivity : android.app.Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE) == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)?.let { startActivity(it) }
        }
        finish()
    }
}
