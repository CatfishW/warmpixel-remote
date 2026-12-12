package com.warmpixel.remote

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Path
import android.graphics.Point
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/**
 * AccessibilityService that turns normalized Warmpixel Remote pointer/keyboard/nav
 * events into native Android touch gestures, continuous drags, scrolls, system
 * navigation actions, and text input.
 */
class RemoteInputService : AccessibilityService() {

    private val main = Handler(Looper.getMainLooper())

    // Pointer state (always accessed on main looper).
    private var curNx = 0.5
    private var curNy = 0.5
    private var leftDown = false
    private var gestureActive = false
    private var activeStroke: GestureDescription.StrokeDescription? = null
    private var strokeX = 0f
    private var strokeY = 0f
    private var pendingUp = false
    private var pendingMove = false
    private var pendingX = 0f
    private var pendingY = 0f
    private val legacyPath = ArrayList<Pair<Float, Float>>()
    private var legacyDownAt = 0L

    // Wheel accumulator (coalesces high-rate scroll wheel / trackpad events into one smooth swipe).
    private var wheelAccX = 0
    private var wheelAccY = 0
    private var wheelScheduled = false
    private val wheelFlush = Runnable {
        wheelScheduled = false
        val dx = wheelAccX
        val dy = wheelAccY
        wheelAccX = 0
        wheelAccY = 0
        if (!leftDown && !gestureActive && (dx != 0 || dy != 0)) {
            dispatchWheelSwipe(dx, dy)
        }
    }

    // Modifier state for PC-keyboard -> Android input.
    private var shiftDown = false
    private var ctrlDown = false
    private var metaDown = false

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

    override fun onInterrupt() {
        resetPointer()
    }

    override fun onDestroy() {
        resetPointer()
        if (instance === this) instance = null
        super.onDestroy()
    }

    private fun screenPx(): Pair<Float, Float> {
        val wm = getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return 1080f to 2400f
        return if (Build.VERSION.SDK_INT >= 30) {
            val b = wm.currentWindowMetrics.bounds
            max(1f, b.width().toFloat()) to max(1f, b.height().toFloat())
        } else {
            val pt = Point()
            @Suppress("DEPRECATION")
            val d = wm.defaultDisplay ?: return 1080f to 2400f
            @Suppress("DEPRECATION")
            d.getRealSize(pt)
            max(1f, pt.x.toFloat()) to max(1f, pt.y.toFloat())
        }
    }

    private fun toPx(nx: Double, ny: Double): Pair<Float, Float> {
        val (w, h) = screenPx()
        val safeNx = if (nx.isFinite()) nx.coerceIn(0.0, 1.0) else curNx.coerceIn(0.0, 1.0)
        val safeNy = if (ny.isFinite()) ny.coerceIn(0.0, 1.0) else curNy.coerceIn(0.0, 1.0)
        val x = (safeNx * max(1f, w - 1f)).toFloat()
        val y = (safeNy * max(1f, h - 1f)).toFloat()
        return x to y
    }

    fun handleMouseAbs(nx: Double, ny: Double) {
        if (!nx.isFinite() || !ny.isFinite()) return
        val clampedX = nx.coerceIn(0.0, 1.0)
        val clampedY = ny.coerceIn(0.0, 1.0)
        main.post {
            curNx = clampedX
            curNy = clampedY
            if (!leftDown) return@post
            val (px, py) = toPx(curNx, curNy)
            if (Build.VERSION.SDK_INT >= 26) {
                pendingX = px
                pendingY = py
                pendingMove = true
            } else {
                if (legacyPath.size < 64) {
                    val last = legacyPath.lastOrNull()
                    if (last == null || hypot((px - last.first).toDouble(), (py - last.second).toDouble()) >= 4.0) {
                        legacyPath.add(px to py)
                    }
                }
            }
        }
    }

    fun handleMouseRel(dx: Int, dy: Int) {
        main.post {
            val (w, h) = screenPx()
            val nx = curNx + dx / max(1f, w)
            val ny = curNy + dy / max(1f, h)
            if (!nx.isFinite() || !ny.isFinite()) return@post
            handleMouseAbs(nx.coerceIn(0.0, 1.0), ny.coerceIn(0.0, 1.0))
        }
    }

    fun handleMouseButton(btn: Int, down: Boolean) {
        main.post {
            // Wire protocol: 0=left, 1=right, 2=middle, 3=back, 4=forward
            when (btn) {
                0 -> handleLeftButton(down)
                1, 3 -> if (down) performGlobalAction(GLOBAL_ACTION_BACK)
                2 -> if (down) performGlobalAction(GLOBAL_ACTION_HOME)
            }
        }
    }

    private fun handleLeftButton(down: Boolean) {
        val (px, py) = toPx(curNx, curNy)
        if (down) {
            if (leftDown) return
            leftDown = true
            pendingUp = false
            pendingMove = false
            pendingX = px
            pendingY = py
            if (Build.VERSION.SDK_INT >= 26) {
                startContinuousStroke(px, py)
            } else {
                legacyPath.clear()
                legacyPath.add(px to py)
                legacyDownAt = System.currentTimeMillis()
            }
        } else {
            if (!leftDown) return
            leftDown = false
            if (Build.VERSION.SDK_INT >= 26) {
                pendingX = px
                pendingY = py
                pendingUp = true
                if (!gestureActive && activeStroke != null) {
                    continueOrFinishStroke()
                }
            } else {
                legacyPath.add(px to py)
                val dur = (System.currentTimeMillis() - legacyDownAt).coerceIn(30L, 1200L)
                dispatchLegacyPath(legacyPath.toList(), dur)
                legacyPath.clear()
            }
        }
    }

    private fun startContinuousStroke(x: Float, y: Float) {
        if (Build.VERSION.SDK_INT < 26) return
        if (!x.isFinite() || !y.isFinite() || x < 0f || y < 0f) return
        val stroke = try {
            val path = Path().apply { moveTo(x, y) }
            GestureDescription.StrokeDescription(path, 0L, 16L, true)
        } catch (_: Throwable) {
            return
        }
        strokeX = x
        strokeY = y
        activeStroke = stroke
        gestureActive = true
        val ok = try {
            dispatchGesture(
                GestureDescription.Builder().addStroke(stroke).build(),
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        gestureActive = false
                        continueOrFinishStroke()
                    }
                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        gestureActive = false
                        activeStroke = null
                        leftDown = false
                        pendingUp = false
                    }
                },
                main
            )
        } catch (_: Throwable) {
            false
        }
        if (!ok) {
            gestureActive = false
            activeStroke = null
        }
    }

    private fun continueOrFinishStroke() {
        if (Build.VERSION.SDK_INT < 26) return
        val prev = activeStroke ?: return
        val tx = pendingX
        val ty = pendingY
        if (!strokeX.isFinite() || !strokeY.isFinite() || !tx.isFinite() || !ty.isFinite() ||
            strokeX < 0f || strokeY < 0f || tx < 0f || ty < 0f) {
            activeStroke = null
            gestureActive = false
            pendingUp = false
            return
        }
        val finish = pendingUp || !leftDown
        val moved = pendingMove && hypot((tx - strokeX).toDouble(), (ty - strokeY).toDouble()) >= 1.5
        pendingMove = false

        val path = Path().apply {
            moveTo(strokeX, strokeY)
            if (moved || finish) {
                lineTo(tx, ty)
            }
        }
        val dur = when {
            finish -> 16L
            moved -> 16L
            else -> 48L // stationary hold -> smooth long-press without flooding IPC
        }
        val next = try {
            prev.continueStroke(path, 0L, dur, !finish)
        } catch (_: Throwable) {
            activeStroke = null
            gestureActive = false
            pendingUp = false
            return
        }
        strokeX = if (moved || finish) tx else strokeX
        strokeY = if (moved || finish) ty else strokeY
        if (finish) {
            activeStroke = null
            pendingUp = false
        } else {
            activeStroke = next
        }
        gestureActive = true
        val ok = try {
            dispatchGesture(
                GestureDescription.Builder().addStroke(next).build(),
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        gestureActive = false
                        if (!finish) continueOrFinishStroke()
                    }
                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        gestureActive = false
                        activeStroke = null
                        leftDown = false
                        pendingUp = false
                    }
                },
                main
            )
        } catch (_: Throwable) {
            false
        }
        if (!ok) {
            gestureActive = false
            activeStroke = null
            pendingUp = false
        }
    }

    private fun dispatchLegacyPath(points: List<Pair<Float, Float>>, durationMs: Long) {
        val valid = points.filter { it.first.isFinite() && it.second.isFinite() && it.first >= 0f && it.second >= 0f }
        if (valid.isEmpty()) return
        try {
            val path = Path().apply {
                moveTo(valid[0].first, valid[0].second)
                for (i in 1 until valid.size) {
                    lineTo(valid[i].first, valid[i].second)
                }
            }
            val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs.coerceIn(24L, 1500L))
            dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, main)
        } catch (_: Throwable) {}
    }

    fun handleMouseWheel(dx: Int, dy: Int) {
        main.post {
            wheelAccX += dx
            wheelAccY += dy
            if (!wheelScheduled) {
                wheelScheduled = true
                main.postDelayed(wheelFlush, 40L)
            }
        }
    }

    private fun dispatchWheelSwipe(dx: Int, dy: Int) {
        val (w, h) = screenPx()
        if (!w.isFinite() || !h.isFinite() || w <= 0f || h <= 0f) return
        val (cx, cy) = toPx(curNx, curNy)
        // DOM wheel: positive dy scrolls content DOWN -> finger swipes UP.
        val scaleY = (abs(dy).toFloat() / 120f).coerceIn(0.6f, 2.5f)
        val scaleX = (abs(dx).toFloat() / 120f).coerceIn(0.6f, 2.5f)
        val moveY = if (abs(dy) >= abs(dx)) (if (dy > 0) -1f else 1f) * min(h * 0.36f, h * 0.16f * scaleY) else 0f
        val moveX = if (abs(dx) > abs(dy)) (if (dx > 0) -1f else 1f) * min(w * 0.36f, w * 0.16f * scaleX) else 0f
        val sx = cx.coerceIn(w * 0.12f, w * 0.88f)
        val sy = cy.coerceIn(h * 0.15f, h * 0.85f)
        val ex = (sx + moveX).coerceIn(w * 0.05f, w * 0.95f)
        val ey = (sy + moveY).coerceIn(h * 0.05f, h * 0.95f)
        if (!sx.isFinite() || !sy.isFinite() || !ex.isFinite() || !ey.isFinite()) return
        if (hypot((ex - sx).toDouble(), (ey - sy).toDouble()) < 8.0) return
        try {
            val path = Path().apply {
                moveTo(sx, sy)
                lineTo(ex, ey)
            }
            val stroke = GestureDescription.StrokeDescription(path, 0L, 140L)
            dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, main)
        } catch (_: Throwable) {}
    }

    fun handleReleaseAll() {
        main.post { resetPointer() }
    }

    private fun resetPointer() {
        shiftDown = false
        ctrlDown = false
        metaDown = false
        if (leftDown) {
            leftDown = false
            pendingUp = true
            if (!gestureActive && activeStroke != null && Build.VERSION.SDK_INT >= 26) {
                continueOrFinishStroke()
            }
        }
    }

    fun handleMobileNav(action: String): Boolean {
        val ok = when (action) {
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "quick_settings" -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
            "power_dialog" -> performGlobalAction(GLOBAL_ACTION_POWER_DIALOG)
            "lock" -> if (Build.VERSION.SDK_INT >= 28) performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN) else false
            "screenshot" -> if (Build.VERSION.SDK_INT >= 28) performGlobalAction(GLOBAL_ACTION_TAKE_SCREENSHOT) else false
            else -> false
        }
        return ok
    }

    fun handleKey(hid: Int, down: Boolean) {
        main.post {
            when (hid) {
                0xE1, 0xE5 -> { shiftDown = down; return@post }
                0xE0, 0xE4 -> { ctrlDown = down; return@post }
                0xE3, 0xE7 -> { metaDown = down; return@post }
            }
            if (!down) return@post

            // System navigation shortcuts
            if (hid == 0x29) { // Escape -> Back
                performGlobalAction(GLOBAL_ACTION_BACK)
                return@post
            }

            // Clipboard / selection shortcuts (Ctrl or Cmd)
            if (ctrlDown || metaDown) {
                val node = findFocusedEditable()
                when (hid) {
                    0x06 -> node?.performAction(AccessibilityNodeInfo.ACTION_COPY)
                    0x19 -> node?.performAction(AccessibilityNodeInfo.ACTION_PASTE)
                    0x1B -> node?.performAction(AccessibilityNodeInfo.ACTION_CUT)
                    0x04 -> if (node != null) {
                        val len = node.text?.length ?: 0
                        val args = Bundle().apply {
                            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, len)
                        }
                        node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, args)
                    }
                }
                node?.recycle()
                return@post
            }

            when (hid) {
                0x28, 0x58 -> { // Enter / NumpadEnter
                    val node = findFocusedEditable()
                    if (node != null) {
                        val sent = if (Build.VERSION.SDK_INT >= 30) {
                            node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
                        } else false
                        node.recycle()
                        if (!sent) insertTextIntoFocused("\n")
                    }
                    return@post
                }
                0x2A -> { // Backspace
                    deleteBeforeCursor()
                    return@post
                }
            }

            val ch = hidToChar(hid, shiftDown)
            if (ch != null) {
                insertTextIntoFocused(ch)
            }
        }
    }

    fun handleText(text: String) {
        if (text.isEmpty()) return
        main.post { insertTextIntoFocused(text) }
    }

    private fun findFocusedEditable(): AccessibilityNodeInfo? {
        val focused = findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        if (focused != null) return focused
        return rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    }

    private fun insertTextIntoFocused(insert: String) {
        val node = findFocusedEditable() ?: return
        try {
            val cur = if (node.isShowingHintTextCompatible()) "" else (node.text?.toString() ?: "")
            val selStart = node.textSelectionStart
            val selEnd = node.textSelectionEnd
            val start = if (selStart in 0..cur.length) selStart else cur.length
            val end = if (selEnd in start..cur.length) selEnd else start
            val next = cur.substring(0, start) + insert + cur.substring(end)
            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
            }
            if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
                val caret = start + insert.length
                val sel = Bundle().apply {
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, caret)
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, caret)
                }
                node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel)
                return
            }
            // Fallback for custom views / WebViews: paste via clipboard.
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("wpr", insert))
            node.performAction(AccessibilityNodeInfo.ACTION_PASTE)
        } finally {
            node.recycle()
        }
    }

    private fun deleteBeforeCursor() {
        val node = findFocusedEditable() ?: return
        try {
            if (node.isShowingHintTextCompatible()) return
            val cur = node.text?.toString() ?: return
            if (cur.isEmpty()) return
            val selStart = node.textSelectionStart
            val selEnd = node.textSelectionEnd
            val start = if (selStart in 0..cur.length) selStart else cur.length
            val end = if (selEnd in start..cur.length) selEnd else start
            val (delFrom, delTo) = if (end > start) {
                start to end
            } else if (start > 0) {
                val prev = Character.offsetByCodePoints(cur, start, -1)
                prev to start
            } else {
                return
            }
            val next = cur.substring(0, delFrom) + cur.substring(delTo)
            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
            }
            if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
                val sel = Bundle().apply {
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, delFrom)
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, delFrom)
                }
                node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel)
            }
        } finally {
            node.recycle()
        }
    }

    private fun AccessibilityNodeInfo.isShowingHintTextCompatible(): Boolean =
        Build.VERSION.SDK_INT >= 26 && isShowingHintText

    private fun hidToChar(hid: Int, shift: Boolean): String? {
        if (hid in 0x04..0x1D) {
            val c = ('a'.code + (hid - 0x04)).toChar()
            return (if (shift) c.uppercaseChar() else c).toString()
        }
        return when (hid) {
            0x1E -> if (shift) "!" else "1"
            0x1F -> if (shift) "@" else "2"
            0x20 -> if (shift) "#" else "3"
            0x21 -> if (shift) "$" else "4"
            0x22 -> if (shift) "%" else "5"
            0x23 -> if (shift) "^" else "6"
            0x24 -> if (shift) "&" else "7"
            0x25 -> if (shift) "*" else "8"
            0x26 -> if (shift) "(" else "9"
            0x27 -> if (shift) ")" else "0"
            0x2C -> " "
            0x2D -> if (shift) "_" else "-"
            0x2E -> if (shift) "+" else "="
            0x2F -> if (shift) "{" else "["
            0x30 -> if (shift) "}" else "]"
            0x31 -> if (shift) "|" else "\\"
            0x33 -> if (shift) ":" else ";"
            0x34 -> if (shift) "\"" else "'"
            0x35 -> if (shift) "~" else "`"
            0x36 -> if (shift) "<" else ","
            0x37 -> if (shift) ">" else "."
            0x38 -> if (shift) "?" else "/"
            else -> null
        }
    }

    companion object {
        @Volatile
        var instance: RemoteInputService? = null
            private set

        fun isEnabled(): Boolean = instance != null
    }
}
