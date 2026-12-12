package com.warmpixel.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import android.view.Surface
import androidx.core.app.NotificationCompat

/**
 * Foreground service holding a single reusable MediaProjection + VirtualDisplay.
 * Because the projection stays alive across sessions and view-only connections,
 * subsequent connections (including silent view-only) never show any Android prompt.
 */
class HostService : Service() {

    private val main = Handler(Looper.getMainLooper())
    private var displayListener: DisplayManager.DisplayListener? = null
    private var lastW = 0
    private var lastH = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            releaseProjection("stopped")
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, 0) ?: 0
        @Suppress("DEPRECATION")
        val data: Intent? = if (Build.VERSION.SDK_INT >= 33) {
            intent?.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
            intent?.getParcelableExtra(EXTRA_RESULT_DATA)
        }

        if (resultCode == 0 || data == null) {
            if (!hasProjection()) stopSelf()
            return START_NOT_STICKY
        }

        // Android 14+ requires startForeground(MEDIA_PROJECTION) immediately before getMediaProjection().
        val notif = buildQuietNotification()
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            } else {
                startForeground(NOTIF_ID, notif)
            }
        } catch (e: Throwable) {
            Log.e(TAG, "startForeground failed", e)
            stopSelf()
            return START_NOT_STICKY
        }

        try {
            releaseProjection(null)
            val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val proj = mpm.getMediaProjection(resultCode, data) ?: run {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            // Android 14+ requires registering a MediaProjection.Callback before createVirtualDisplay.
            val cb = object : MediaProjection.Callback() {
                override fun onStop() {
                    releaseProjection("projection stopped")
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
            proj.registerCallback(cb, main)
            synchronized(lock) {
                projection = proj
                projCallback = cb
            }
            watchDisplayRotation()
            HostBridge.emitStateRefresh()
        } catch (e: Throwable) {
            Log.e(TAG, "getMediaProjection failed", e)
            releaseProjection("projection error")
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }

        return START_NOT_STICKY
    }

    private fun watchDisplayRotation() {
        val dm = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        if (displayListener != null) dm.unregisterDisplayListener(displayListener)
        val (w0, h0, _) = HostBridge.displayMetrics(this)
        lastW = w0
        lastH = h0
        val listener = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}
            override fun onDisplayRemoved(displayId: Int) {}
            override fun onDisplayChanged(displayId: Int) {
                if (displayId != android.view.Display.DEFAULT_DISPLAY) return
                val (w, h, _) = HostBridge.displayMetrics(this@HostService)
                if (w != lastW || h != lastH) {
                    lastW = w
                    lastH = h
                    HostBridge.onDisplayRotated()
                }
            }
        }
        displayListener = listener
        dm.registerDisplayListener(listener, main)
    }

    private fun buildQuietNotification(): Notification {
        if (Build.VERSION.SDK_INT >= 26) {
            val nm = getSystemService(NotificationManager::class.java)
            val ch = NotificationChannel(CHANNEL_ID, "Warmpixel 服务", NotificationManager.IMPORTANCE_MIN).apply {
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
                enableLights(false)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            }
            nm.createNotificationChannel(ch)
        }
        val pi = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_mono)
            .setContentTitle("Warmpixel Remote")
            .setContentText("远程服务待命中")
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(pi)
            .build()
    }

    override fun onDestroy() {
        val dm = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        displayListener?.let { dm.unregisterDisplayListener(it) }
        displayListener = null
        releaseProjection("service destroyed")
        super.onDestroy()
    }

    companion object {
        private const val TAG = "WPRHostService"
        private const val CHANNEL_ID = "wpr_host_quiet"
        private const val NOTIF_ID = 47470
        const val ACTION_START = "com.warmpixel.remote.START_PROJECTION"
        const val ACTION_STOP = "com.warmpixel.remote.STOP_PROJECTION"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_RESULT_DATA = "resultData"

        private val lock = Any()
        @Volatile private var projection: MediaProjection? = null
        private var projCallback: MediaProjection.Callback? = null
        private var virtualDisplay: VirtualDisplay? = null
        private var currentSurface: Surface? = null

        fun hasProjection(): Boolean = projection != null

        fun attachSurface(surface: Surface, width: Int, height: Int, dpi: Int): Boolean {
            synchronized(lock) {
                val proj = projection ?: return false
                val vd = virtualDisplay
                if (vd != null) {
                    try {
                        vd.resize(width, height, dpi)
                        vd.surface = surface
                        currentSurface = surface
                        return true
                    } catch (e: Throwable) {
                        Log.w(TAG, "VirtualDisplay resize failed, recreating", e)
                        try { vd.release() } catch (_: Throwable) {}
                        virtualDisplay = null
                    }
                }
                return try {
                    virtualDisplay = proj.createVirtualDisplay(
                        "WarmpixelRemote",
                        width,
                        height,
                        dpi,
                        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                        surface,
                        null,
                        null
                    )
                    currentSurface = surface
                    virtualDisplay != null
                } catch (e: Throwable) {
                    Log.e(TAG, "createVirtualDisplay failed", e)
                    false
                }
            }
        }

        fun detachSurface(surface: Surface) {
            synchronized(lock) {
                if (currentSurface === surface) {
                    try { virtualDisplay?.surface = null } catch (_: Throwable) {}
                    currentSurface = null
                }
            }
        }

        fun releaseProjection(notifyReason: String?) {
            val cb: MediaProjection.Callback?
            val proj: MediaProjection?
            synchronized(lock) {
                currentSurface = null
                try { virtualDisplay?.release() } catch (_: Throwable) {}
                virtualDisplay = null
                cb = projCallback
                projCallback = null
                proj = projection
                projection = null
            }
            if (proj != null) {
                if (cb != null) try { proj.unregisterCallback(cb) } catch (_: Throwable) {}
                try { proj.stop() } catch (_: Throwable) {}
            }
            if (notifyReason != null) {
                HostBridge.onProjectionRevoked(notifyReason)
                HostBridge.emitStateRefresh()
            }
        }
    }
}
