package com.anyscreen.player

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import androidx.appcompat.app.AppCompatActivity
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.AspectRatioFrameLayout
import coil.ImageLoader
import coil.decode.GifDecoder
import coil.load
import com.anyscreen.player.databinding.ActivityPlayerBinding
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException

class PlayerActivity : AppCompatActivity(), SocketManager.Listener {

    private lateinit var binding: ActivityPlayerBinding
    private lateinit var prefs: Prefs
    private lateinit var contentCache: ContentCache
    private lateinit var telemetryReporter: TelemetryReporter
    private val httpClient = OkHttpClient()
    private val mainHandler = Handler(Looper.getMainLooper())

    private val imageLoader by lazy {
        ImageLoader.Builder(this)
            .components { add(GifDecoder.Factory()) }
            .build()
    }

    private var socketManager: SocketManager? = null
    private var exoPlayer: ExoPlayer? = null
    private var playlist: Playlist? = null
    private var currentIndex = 0
    private var lastItem: PlaylistItem? = null
    private var advanceRunnable: Runnable? = null
    private var websiteReloadRunnable: Runnable? = null
    private var shownWebsiteKey: String? = null
    private var pendingWebsiteKey: String? = null
    private var websiteReady = false
    private var websiteLoadedAt = 0L
    private var scheduledReloadSeconds = 0
    private var videoWatchdogRunnable: Runnable? = null
    private var appliedRotation: Int? = null
    private var lastVideoPositionMs: Long? = null
    private var currentVisibleView: View? = null
    private var schedulePlan: SchedulePlan? = null
    private var activeScheduleId: String? = null
    private var remoteDigits = ""
    private var lastDigitAt = 0L
    private lateinit var statusDot: View
    private var statusTick = 0
    private val openSettingsRunnable = Runnable { openServerSettings() }
    private val statusRunnable = object : Runnable {
        override fun run() {
            val colors = mutableListOf<Int>()
            if (socketManager?.isAuthenticated != true) colors.add(0xFFE5484D.toInt())
            if (contentCache.isDownloading) colors.add(0xFFE5B83D.toInt())
            if (colors.isEmpty()) {
                statusDot.visibility = View.GONE
            } else {
                statusDot.visibility = View.VISIBLE
                statusDot.background = android.graphics.drawable.GradientDrawable().apply {
                    shape = android.graphics.drawable.GradientDrawable.OVAL
                    setColor(colors[statusTick++ % colors.size])
                }
            }
            mainHandler.postDelayed(this, 1500)
        }
    }

    private fun assignedItems(): List<PlaylistItem> = schedulePlan?.let { plan ->
        (plan.default?.items.orEmpty() + plan.schedules.flatMap { it.playable?.items.orEmpty() }).distinctBy { it.url }
    }.orEmpty()
    private val heartbeatRunnable = object : Runnable {
        override fun run() {
            sendHeartbeat()
            mainHandler.postDelayed(this, HEARTBEAT_INTERVAL_MS)
        }
    }
    private val previewRunnable = object : Runnable {
        override fun run() {
            capturePreview()
            mainHandler.postDelayed(this, PREVIEW_INTERVAL_MS)
        }
    }
    private val scheduleEvalRunnable = object : Runnable {
        override fun run() {
            reevaluateScheduleIfChanged()
            contentCache.prefetch(assignedItems())
            if (currentVisibleView == null || currentVisibleView === binding.idleText) playCurrent()
            mainHandler.postDelayed(this, SCHEDULE_EVAL_INTERVAL_MS)
        }
    }
    private val scheduleRefetchRunnable = object : Runnable {
        override fun run() {
            fetchSchedulePlan()
            mainHandler.postDelayed(this, SCHEDULE_REFETCH_INTERVAL_MS)
        }
    }
    private val foregroundCheckRunnable = object : Runnable {
        override fun run() {
            maybeEnableKioskLock()
            mainHandler.postDelayed(this, FOREGROUND_CHECK_INTERVAL_MS)
        }
    }
    private var isForeground = true

    private fun sendHeartbeat() {
        val telemetry = telemetryReporter.collect()
        val cacheSummary = contentCache.cacheSummary(assignedItems())
        cacheSummary.keys().forEach { key -> telemetry.put(key, cacheSummary.get(key)) }
        telemetry.put("isForeground", isForeground)
        socketManager?.sendHeartbeat(lastItem?.name, lastItem?.type, computePlaying(), telemetry)
    }

    private val devicePolicyManager by lazy { getSystemService(DEVICE_POLICY_SERVICE) as android.app.admin.DevicePolicyManager }
    private val adminComponent by lazy { android.content.ComponentName(this, DeviceOwnerReceiver::class.java) }

    private fun maybeEnableKioskLock() {
        try {
            if (!devicePolicyManager.isDeviceOwnerApp(packageName)) return
            devicePolicyManager.setLockTaskPackages(adminComponent, arrayOf(packageName))
            val am = getSystemService(ACTIVITY_SERVICE) as android.app.ActivityManager
            if (am.lockTaskModeState == android.app.ActivityManager.LOCK_TASK_MODE_NONE) startLockTask()
        } catch (e: Exception) {
        }
    }

    private var lastPreviewPayload: String? = null
    private val previewPaint = android.graphics.Paint(android.graphics.Paint.FILTER_BITMAP_FLAG)

    private fun sendPreview(payload: JSONObject) {
        val key = payload.toString()
        if (key == lastPreviewPayload) return
        lastPreviewPayload = key
        socketManager?.sendPreview(payload)
    }

    private fun sendBitmapPreview(bitmap: Bitmap) {
        val stream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, 50, stream)
        val base64 = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
        sendPreview(
            JSONObject()
                .put("url", "data:image/jpeg;base64,$base64")
                .put("width", bitmap.width)
                .put("height", bitmap.height)
        )
    }

    private fun schedulePreviewCapture(delayMs: Long) {
        mainHandler.removeCallbacks(previewRunnable)
        mainHandler.postDelayed(previewRunnable, delayMs)
    }

    private fun previewFrameSize(): android.util.Size? {
        val container = binding.contentContainer
        if (container.width <= 0 || container.height <= 0) return null
        val scale = PREVIEW_MAX_SIDE.toFloat() / maxOf(container.width, container.height)
        return android.util.Size(
            maxOf(1, Math.round(container.width * scale)),
            maxOf(1, Math.round(container.height * scale)),
        )
    }

    private fun previewRectOf(view: View, frame: android.util.Size): android.graphics.RectF? {
        val container = binding.contentContainer
        var left = 0f
        var top = 0f
        var current = view
        while (current !== container) {
            left += current.left + current.translationX
            top += current.top + current.translationY
            current = current.parent as? View ?: return null
        }
        val scale = frame.width.toFloat() / container.width
        return android.graphics.RectF(left * scale, top * scale, (left + view.width) * scale, (top + view.height) * scale)
    }

    private fun previewCopySize(target: android.graphics.RectF) = android.util.Size(
        Math.round(target.width()).coerceIn(1, PREVIEW_MAX_SIDE * 2),
        Math.round(target.height()).coerceIn(1, PREVIEW_MAX_SIDE * 2),
    )

    private fun sendFramedPreview(source: Bitmap, target: android.graphics.RectF, frame: android.util.Size) {
        val bitmap = Bitmap.createBitmap(frame.width, frame.height, Bitmap.Config.ARGB_8888)
        val canvas = android.graphics.Canvas(bitmap)
        canvas.drawColor(android.graphics.Color.BLACK)
        canvas.drawBitmap(source, null, target, previewPaint)
        sendBitmapPreview(bitmap)
        bitmap.recycle()
    }

    private fun sendUprightPreview(screen: Bitmap, frame: android.util.Size, rotation: Float) {
        if (rotation % 360f == 0f) {
            sendBitmapPreview(screen)
            return
        }
        val bitmap = Bitmap.createBitmap(frame.width, frame.height, Bitmap.Config.ARGB_8888)
        val canvas = android.graphics.Canvas(bitmap)
        canvas.translate(frame.width / 2f, frame.height / 2f)
        canvas.rotate(-rotation)
        canvas.drawBitmap(screen, -screen.width / 2f, -screen.height / 2f, previewPaint)
        sendBitmapPreview(bitmap)
        bitmap.recycle()
    }

    @androidx.annotation.RequiresApi(26)
    private fun copyScreenPreview(visibleView: View, frame: android.util.Size) {
        val container = binding.contentContainer
        val bounds = android.graphics.Rect()
        if (!container.getGlobalVisibleRect(bounds) || bounds.isEmpty) return
        val rotation = container.rotation
        val quarterTurn = Math.round(rotation / 90f) % 2 != 0
        val screen = Bitmap.createBitmap(
            if (quarterTurn) frame.height else frame.width,
            if (quarterTurn) frame.width else frame.height,
            Bitmap.Config.ARGB_8888,
        )
        try {
            android.view.PixelCopy.request(window, bounds, screen, { result ->
                if (result == android.view.PixelCopy.SUCCESS && !isDestroyed && currentVisibleView === visibleView) {
                    sendUprightPreview(screen, frame, rotation)
                }
                screen.recycle()
            }, mainHandler)
        } catch (e: IllegalArgumentException) {
            screen.recycle()
        }
    }

    private fun drawViewPreview(view: View, frame: android.util.Size) {
        val target = previewRectOf(view, frame) ?: return
        if (view.width <= 0 || view.height <= 0) return
        val bitmap = Bitmap.createBitmap(frame.width, frame.height, Bitmap.Config.ARGB_8888)
        try {
            val canvas = android.graphics.Canvas(bitmap)
            canvas.drawColor(android.graphics.Color.BLACK)
            canvas.translate(target.left, target.top)
            canvas.scale(target.width() / view.width, target.height() / view.height)
            view.draw(canvas)
            sendBitmapPreview(bitmap)
        } catch (e: Exception) {
        } finally {
            bitmap.recycle()
        }
    }

    private fun copyTexturePreview(textureView: TextureView, frame: android.util.Size) {
        if (!textureView.isAvailable) return
        val target = previewRectOf(textureView, frame) ?: return
        val size = previewCopySize(target)
        val copy = try { textureView.getBitmap(size.width, size.height) } catch (e: Exception) { null } ?: return
        sendFramedPreview(copy, target, frame)
        copy.recycle()
    }

    @androidx.annotation.RequiresApi(24)
    private fun copySurfacePreview(surfaceView: android.view.SurfaceView, frame: android.util.Size) {
        if (!surfaceView.holder.surface.isValid) return
        val target = previewRectOf(surfaceView, frame) ?: return
        val size = previewCopySize(target)
        val copy = Bitmap.createBitmap(size.width, size.height, Bitmap.Config.ARGB_8888)
        try {
            android.view.PixelCopy.request(surfaceView, copy, { result ->
                if (result == android.view.PixelCopy.SUCCESS && !isDestroyed && currentVisibleView === binding.videoView) {
                    sendFramedPreview(copy, target, frame)
                }
                copy.recycle()
            }, mainHandler)
        } catch (e: IllegalArgumentException) {
            copy.recycle()
        }
    }

    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    private fun captureVideoPreview(frame: android.util.Size) {
        when (val surface = binding.videoView.videoSurfaceView) {
            is TextureView -> copyTexturePreview(surface, frame)
            is android.view.SurfaceView ->
                if (android.os.Build.VERSION.SDK_INT >= 24) copySurfacePreview(surface, frame)
                else sendPreview(JSONObject().put("none", true))
            else -> sendPreview(JSONObject().put("none", true))
        }
    }

    private fun capturePreview() {
        if (socketManager?.isAuthenticated != true) return
        val visibleView = currentVisibleView ?: return
        when {
            visibleView === binding.idleText ->
                sendPreview(JSONObject().put("idle", true).put("message", binding.idleText.text.toString()))
            visibleView === binding.webView -> {
                val host = binding.webView.url?.let { url -> try { Uri.parse(url).host } catch (e: Exception) { null } }
                if (!host.isNullOrEmpty()) sendPreview(JSONObject().put("site", host))
            }
            visibleView === binding.imageView -> {
                val frame = previewFrameSize() ?: return
                if (binding.imageView.drawable == null) return
                if (android.os.Build.VERSION.SDK_INT >= 26) copyScreenPreview(visibleView, frame)
                else drawViewPreview(visibleView, frame)
            }
            visibleView === binding.videoView -> captureVideoPreview(previewFrameSize() ?: return)
        }
    }

    private fun computePlaying(): Boolean {
        if (binding.videoView.visibility != View.VISIBLE) return true
        val player = exoPlayer ?: return true
        val position = player.currentPosition
        if (lastVideoPositionMs == null) {
            lastVideoPositionMs = position
            return true
        }
        val stalled = !player.isPlaying || position == lastVideoPositionMs
        lastVideoPositionMs = position
        return !stalled
    }

    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        binding = ActivityPlayerBinding.inflate(layoutInflater)
        setContentView(binding.root)
        applyImmersiveMode()

        prefs = Prefs(this)
        val deviceId = prefs.deviceId
        val token = prefs.deviceToken
        val serverUrl = prefs.serverUrl
        if (deviceId == null || token == null || serverUrl == null) {
            startActivity(Intent(this, PairingActivity::class.java))
            finish()
            return
        }

        contentCache = ContentCache(this)
        statusDot = View(this).apply { alpha = 0.65f }
        val dotSize = (8 * resources.displayMetrics.density).toInt()
        addContentView(statusDot, FrameLayout.LayoutParams(dotSize, dotSize, android.view.Gravity.BOTTOM or android.view.Gravity.END).apply {
            setMargins(0, 0, dotSize * 2, dotSize * 2)
        })
        mainHandler.post(statusRunnable)
        telemetryReporter = TelemetryReporter(this)

        binding.webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = true
            userAgentString = userAgentString
                .replaceFirst(Regex("\\([^)]*\\)"), "(X11; Linux x86_64)")
                .replace(" Version/4.0", "")
                .replace(" Mobile", "")
        }
        binding.webView.webViewClient = websiteClient
        binding.webView.isVerticalScrollBarEnabled = false
        binding.webView.isHorizontalScrollBarEnabled = false
        binding.webView.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop) applyWebsiteViewport()
        }

        val renderers = androidx.media3.exoplayer.DefaultRenderersFactory(this)
            .setEnableDecoderFallback(true)
        val loadControl = androidx.media3.exoplayer.DefaultLoadControl.Builder()
            .setBufferDurationsMs(2000, 5000, 250, 500)
            .setTargetBufferBytes(8 * 1024 * 1024)
            .setPrioritizeTimeOverSizeThresholds(false)
            .build()
        exoPlayer = ExoPlayer.Builder(this, renderers)
            .setLoadControl(loadControl)
            .build().also { player ->
                binding.videoView.player = player
                player.addListener(object : Player.Listener {
                    override fun onPlaybackStateChanged(state: Int) {
                        if (state == Player.STATE_ENDED) {
                            clearVideoWatchdog()
                            advance()
                        } else if (state == Player.STATE_READY) {
                            reveal(binding.videoView)
                            val duration = player.duration
                            if (duration != C.TIME_UNSET && duration > 0) {
                                scheduleVideoWatchdog(duration + VIDEO_STALL_GRACE_MS)
                            }
                        }
                    }

                    override fun onPlayerError(error: PlaybackException) {
                        clearVideoWatchdog()
                        scheduleAdvance(3000)
                    }
                })
            }

        prefs.schedulePlanJson?.let { json ->
            try {
                applySchedulePlan(SchedulePlan.fromResponse(json, serverUrl))
            } catch (e: Exception) {
            }
        }
        mainHandler.removeCallbacks(scheduleEvalRunnable)
        mainHandler.post(scheduleEvalRunnable)
        mainHandler.removeCallbacks(scheduleRefetchRunnable)
        mainHandler.postDelayed(scheduleRefetchRunnable, SCHEDULE_REFETCH_INTERVAL_MS)
        mainHandler.removeCallbacks(foregroundCheckRunnable)
        mainHandler.postDelayed(foregroundCheckRunnable, FOREGROUND_CHECK_INTERVAL_MS)

        socketManager = SocketManager(serverUrl).also {
            it.listener = this
            it.connectAuthenticated(deviceId, token)
        }
    }

    private fun applyImmersiveMode() {
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            )
    }

    override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
        val ok = event.keyCode in setOf(android.view.KeyEvent.KEYCODE_DPAD_CENTER, android.view.KeyEvent.KEYCODE_ENTER, android.view.KeyEvent.KEYCODE_NUMPAD_ENTER)
        if (ok) {
            if (event.action == android.view.KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                mainHandler.postDelayed(openSettingsRunnable, 1200)
            } else if (event.action == android.view.KeyEvent.ACTION_UP) {
                mainHandler.removeCallbacks(openSettingsRunnable)
            }
            return true
        }
        if (event.action == android.view.KeyEvent.ACTION_DOWN && event.repeatCount == 0 && event.number in '0'..'9') {
            val now = android.os.SystemClock.elapsedRealtime()
            if (now - lastDigitAt > 4000) remoteDigits = ""
            lastDigitAt = now
            remoteDigits = (remoteDigits + event.number).takeLast(4)
            if (remoteDigits == "7839") {
                remoteDigits = ""
                openServerSettings()
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    private fun openServerSettings() {
        val intent = Intent(this, PairingActivity::class.java)
            .putExtra("edit_server", true)
            .putExtra("server_address", prefs.serverUrl.orEmpty())
        startActivity(intent)
        finish()
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() { openServerSettings() }

    override fun onPairingCode(code: String) { }

    override fun onPaired(deviceId: String, token: String) { }

    override fun onPairExpired() { }

    override fun onAuthenticated() {
        fetchSchedulePlan()
        mainHandler.removeCallbacks(heartbeatRunnable)
        mainHandler.post(heartbeatRunnable)
        lastPreviewPayload = null
        mainHandler.removeCallbacks(previewRunnable)
        mainHandler.post(previewRunnable)
    }

    override fun onAuthError() {
        prefs.clearCredentials()
        startActivity(Intent(this, PairingActivity::class.java))
        finish()
    }

    override fun onPlaylistUpdate() {
        fetchSchedulePlan()
    }

    override fun onCommand(type: String, payload: JSONObject) {
        when (type) {
            "refresh" -> {
                socketManager?.sendCommandAck(type, JSONObject().put("ok", true))
                mainHandler.post { recreate() }
            }
            "clear_cache" -> {
                contentCache.clearAll()
                socketManager?.sendCommandAck(type, JSONObject().put("ok", true))
                sendHeartbeat()
            }
            "delete_download" -> {
                val url = payload.optString("url")
                val allowed = assignedItems().any { it.url == url }
                if (allowed) contentCache.deleteDownloaded(url)
                socketManager?.sendCommandAck(type, JSONObject().put("ok", allowed))
                sendHeartbeat()
            }
            "resume_downloads" -> {
                contentCache.resumeDownloads()
                contentCache.prefetch(assignedItems())
                socketManager?.sendCommandAck(type, JSONObject().put("ok", true))
            }
            else -> {
                socketManager?.sendCommandAck(type, JSONObject().put("ok", false).put("error", "Unknown command: $type"))
            }
        }
    }

    override fun onConnectError(message: String?) { }

    private fun fetchSchedulePlan() {
        val serverUrl = prefs.serverUrl ?: return
        val token = prefs.deviceToken ?: return
        val request = Request.Builder()
            .url("$serverUrl/api/devices/me/schedule-plan")
            .addHeader("Authorization", "Device $token")
            .build()

        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
            }

            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) return
                    val body = it.body?.string() ?: return
                    val parsed = try { SchedulePlan.fromResponse(body, serverUrl) } catch (e: Exception) { null } ?: return
                    mainHandler.post {
                        if (isDestroyed) return@post
                        prefs.schedulePlanJson = body
                        if (schedulePlan != parsed) applySchedulePlan(parsed)
                    }
                }
            }
        })
    }

    private fun applySchedulePlan(plan: SchedulePlan) {
        schedulePlan = plan
        applyRotation(plan.rotation)
        applyAutoscale(plan.autoscale)
        contentCache.setDesiredItems(assignedItems())
        contentCache.prefetch(assignedItems())

        val (scheduleId, resolved) = plan.resolveNow()
        activeScheduleId = scheduleId
        playlist = resolved
        currentIndex = 0
        playCurrent()
    }

    private fun reevaluateScheduleIfChanged() {
        val plan = schedulePlan ?: return
        val (scheduleId, resolved) = plan.resolveNow()
        if (scheduleId == activeScheduleId) return
        activeScheduleId = scheduleId
        playlist = resolved
        currentIndex = 0
        playCurrent()
    }

    private fun applyRotation(degrees: Int) {
        if (appliedRotation == degrees) return
        appliedRotation = degrees

        val container = binding.contentContainer
        val metrics = resources.displayMetrics
        val screenWidth = metrics.widthPixels
        val screenHeight = metrics.heightPixels

        val params = container.layoutParams as FrameLayout.LayoutParams
        if (degrees == 90 || degrees == 270) {
            params.width = screenHeight
            params.height = screenWidth
        } else {
            params.width = screenWidth
            params.height = screenHeight
        }
        container.layoutParams = params
        container.pivotX = params.width / 2f
        container.pivotY = params.height / 2f
        container.rotation = degrees.toFloat()
    }

    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    private fun applyAutoscale(autoscale: Boolean) {
        binding.imageView.scaleType = if (autoscale) ImageView.ScaleType.CENTER_CROP else ImageView.ScaleType.FIT_CENTER
        binding.videoView.resizeMode = if (autoscale) AspectRatioFrameLayout.RESIZE_MODE_ZOOM else AspectRatioFrameLayout.RESIZE_MODE_FIT
    }

    private fun playCurrent() {
        clearAdvanceTimer()
        val items = playlist?.items
        if (items.isNullOrEmpty()) {
            clearWebsiteReload()
            pendingWebsiteKey = null
            lastItem = null
            schedulePreloadWebsite()
            binding.idleText.text = if (schedulePlan?.useSchedule == true) "No scheduled automation is set up for this period" else "Waiting for content"
            reveal(binding.idleText)
            sendHeartbeat()
            return
        }
        clearVideoWatchdog()
        val playableIndex = items.indices.firstOrNull { offset ->
            val candidate = items[(currentIndex + offset) % items.size]
            candidate.type in setOf("image", "video") && contentCache.cachedFileOrNull(candidate.url) != null ||
                candidate.type == "website" &&
                (socketManager?.isAuthenticated == true || websiteReady && shownWebsiteKey == websiteKey(candidate))
        }
        if (playableIndex == null) {
            clearWebsiteReload()
            pendingWebsiteKey = null
            if (currentVisibleView == null) reveal(binding.idleText)
            scheduleAdvance(3000)
            return
        }
        currentIndex = (currentIndex + playableIndex) % items.size
        val item = items[currentIndex]
        if (item.type == "website" && currentVisibleView === binding.webView && shownWebsiteKey == websiteKey(item)) {
            lastItem = item
            if ((item.reloadSeconds ?: 0) != scheduledReloadSeconds) scheduleWebsiteReload(item)
            scheduleAdvance((item.durationSeconds ?: 30) * 1000L)
            sendHeartbeat()
            return
        }
        clearWebsiteReload()
        pendingWebsiteKey = null
        lastItem = item
        lastVideoPositionMs = null
        when (item.type) {
            "video" -> prepareVideo(item)
            "image" -> prepareImage(item)
            "website" -> prepareWebsite(item)
            else -> { advance(); return }
        }
        if (item.type != "website") schedulePreloadWebsite()
        sendHeartbeat()
    }

    private fun advance() {
        currentIndex += 1
        playCurrent()
    }

    private fun reveal(newView: View) {
        schedulePreviewCapture(if (newView === binding.idleText) 0L else PREVIEW_AFTER_CHANGE_MS)
        val previous = currentVisibleView
        if (previous === newView) return
        newView.visibility = View.VISIBLE
        listOf(binding.videoView, binding.imageView, binding.webView, binding.idleText).forEach { v ->
            if (v !== newView) v.visibility = View.INVISIBLE
        }
        if (previous === binding.videoView) exoPlayer?.pause()
        currentVisibleView = newView
    }

    private fun prepareVideo(item: PlaylistItem) {
        val file = contentCache.cachedFileOrNull(item.url) ?: run { scheduleAdvance(1000); return }
        val uri = Uri.fromFile(file)
        scheduleVideoWatchdog(FALLBACK_VIDEO_WATCHDOG_MS)
        val player = exoPlayer ?: return
        if (player.currentMediaItem?.localConfiguration?.uri == uri && player.playbackState != Player.STATE_IDLE) {
            player.volume = if (item.muted) 0f else 1f
            player.seekTo(0)
            player.playWhenReady = true
            reveal(binding.videoView)
            val duration = player.duration
            if (duration != C.TIME_UNSET && duration > 0) scheduleVideoWatchdog(duration + VIDEO_STALL_GRACE_MS)
        } else {
            player.setMediaItem(MediaItem.fromUri(uri))
            player.volume = if (item.muted) 0f else 1f
            player.prepare()
            player.playWhenReady = true
        }
    }

    private fun scheduleVideoWatchdog(delayMs: Long) {
        clearVideoWatchdog()
        val runnable = Runnable { advance() }
        videoWatchdogRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun clearVideoWatchdog() {
        videoWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
        videoWatchdogRunnable = null
    }

    private fun prepareImage(item: PlaylistItem) {
        val source = contentCache.cachedFileOrNull(item.url) ?: run { scheduleAdvance(1000); return }
        binding.imageView.load(source, imageLoader) {
            val container = binding.contentContainer.layoutParams
            size(container.width.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels,
                container.height.takeIf { it > 0 } ?: resources.displayMetrics.heightPixels)
            precision(coil.size.Precision.EXACT)
            scale(if (binding.imageView.scaleType == ImageView.ScaleType.CENTER_CROP) coil.size.Scale.FILL else coil.size.Scale.FIT)
            allowRgb565(false)
            crossfade(200)
            listener(
                onSuccess = { _, _ ->
                    reveal(binding.imageView)
                    scheduleAdvance((item.durationSeconds ?: 10) * 1000L)
                },
                onError = { _, _ ->
                    scheduleAdvance(3000)
                },
            )
        }
    }

    private val websiteClient = object : android.webkit.WebViewClient() {
        override fun onPageCommitVisible(view: android.webkit.WebView?, url: String?) {
            applyWebsiteViewport()
        }

        override fun onReceivedError(
            view: android.webkit.WebView?,
            request: android.webkit.WebResourceRequest?,
            error: android.webkit.WebResourceError?,
        ) {
            if (request?.isForMainFrame == true) shownWebsiteKey = null
        }

        override fun onPageFinished(view: android.webkit.WebView?, url: String?) {
            if (url == BLANK_PAGE) return
            applyWebsiteViewport()
            websiteReady = shownWebsiteKey != null
            revealPendingWebsite()
        }

        @androidx.annotation.RequiresApi(26)
        override fun onRenderProcessGone(
            view: android.webkit.WebView?,
            detail: android.webkit.RenderProcessGoneDetail?,
        ): Boolean {
            if (!isDestroyed && !isFinishing) recreate()
            return true
        }
    }

    private fun prepareWebsite(item: PlaylistItem) {
        val key = websiteKey(item)
        if (shownWebsiteKey != key) loadWebsite(item)
        scheduleWebsiteReload(item)
        scheduleAdvance((item.durationSeconds ?: 30) * 1000L)
        if (websiteReady) {
            reveal(binding.webView)
            return
        }
        pendingWebsiteKey = key
        mainHandler.postDelayed({ if (pendingWebsiteKey == key) revealPendingWebsite() }, 4000)
    }

    private fun revealPendingWebsite() {
        if (pendingWebsiteKey == null) return
        pendingWebsiteKey = null
        reveal(binding.webView)
    }

    private fun loadWebsite(item: PlaylistItem) {
        shownWebsiteKey = websiteKey(item)
        websiteReady = false
        websiteLoadedAt = android.os.SystemClock.elapsedRealtime()
        openWebsite(item.url)
    }

    private val preloadWebsiteRunnable = object : Runnable {
        override fun run() {
            val items = playlist?.items.orEmpty()
            if (lastItem?.type == "website") return
            if (currentVisibleView === binding.webView) {
                mainHandler.postDelayed(this, PRELOAD_DELAY_MS)
                return
            }
            val next = (1..items.size).map { items[(currentIndex + it) % items.size] }.firstOrNull { it.type == "website" }
            if (next == null) {
                if (shownWebsiteKey == null) return
                shownWebsiteKey = null
                websiteReady = false
                binding.webView.loadUrl(BLANK_PAGE)
                return
            }
            if (socketManager?.isAuthenticated != true) return
            val age = android.os.SystemClock.elapsedRealtime() - websiteLoadedAt
            val maxAge = next.reloadSeconds?.let { it * 1000L } ?: WEBSITE_MAX_AGE_MS
            if (shownWebsiteKey != websiteKey(next) || age >= maxAge) loadWebsite(next)
        }
    }

    private fun schedulePreloadWebsite() {
        mainHandler.removeCallbacks(preloadWebsiteRunnable)
        mainHandler.postDelayed(preloadWebsiteRunnable, PRELOAD_DELAY_MS)
    }

    private fun openWebsite(url: String) {
        val current = binding.webView.url
        when {
            current == url -> binding.webView.reload()
            current != null && current.substringBefore('#') == url.substringBefore('#') ->
                binding.webView.evaluateJavascript("location.replace(${JSONObject.quote(url)});location.reload()", null)
            else -> binding.webView.loadUrl(url)
        }
    }

    private fun applyWebsiteViewport() {
        val density = resources.displayMetrics.density
        val width = binding.webView.width / density
        val height = binding.webView.height / density
        if (width <= 0f || height <= 0f) return
        val portrait = height > width
        val scale = minOf(
            width / (if (portrait) WEBSITE_SHORT_SIDE else WEBSITE_LONG_SIDE),
            height / (if (portrait) WEBSITE_LONG_SIDE else WEBSITE_SHORT_SIDE),
        )
        val pageWidth = Math.round(width / scale)
        val content = "width=$pageWidth, initial-scale=$scale, minimum-scale=$scale, maximum-scale=$scale"
        binding.webView.evaluateJavascript(
            "(function(){var m=document.querySelectorAll('meta[name=viewport]');" +
                "if(!m.length){m=[document.createElement('meta')];m[0].name='viewport';(document.head||document.documentElement).appendChild(m[0]);}" +
                "for(var i=0;i<m.length;i++)m[i].content='$content';})()",
            null,
        )
    }

    private fun websiteKey(item: PlaylistItem) = "${item.contentId}|${item.url}"

    private fun scheduleWebsiteReload(item: PlaylistItem) {
        clearWebsiteReload()
        val seconds = item.reloadSeconds ?: 0
        scheduledReloadSeconds = seconds
        if (seconds <= 0) return
        val key = websiteKey(item)
        val runnable = object : Runnable {
            override fun run() {
                if (shownWebsiteKey != key) return
                if (currentVisibleView === binding.webView && socketManager?.isAuthenticated == true) {
                    websiteLoadedAt = android.os.SystemClock.elapsedRealtime()
                    binding.webView.reload()
                }
                mainHandler.postDelayed(this, seconds * 1000L)
            }
        }
        websiteReloadRunnable = runnable
        mainHandler.postDelayed(runnable, seconds * 1000L)
    }

    private fun clearWebsiteReload() {
        websiteReloadRunnable?.let { mainHandler.removeCallbacks(it) }
        websiteReloadRunnable = null
        scheduledReloadSeconds = 0
    }

    private fun scheduleAdvance(delayMs: Long) {
        val runnable = Runnable { advance() }
        advanceRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun clearAdvanceTimer() {
        advanceRunnable?.let { mainHandler.removeCallbacks(it) }
        advanceRunnable = null
    }

    override fun onResume() {
        super.onResume()
        isForeground = true
        binding.webView.onResume()
        maybeEnableKioskLock()
    }

    override fun onPause() {
        super.onPause()
        isForeground = false
        binding.webView.onPause()
    }

    override fun onDestroy() {
        super.onDestroy()
        clearAdvanceTimer()
        clearVideoWatchdog()
        clearWebsiteReload()
        mainHandler.removeCallbacks(preloadWebsiteRunnable)
        mainHandler.removeCallbacks(heartbeatRunnable)
        mainHandler.removeCallbacks(previewRunnable)
        mainHandler.removeCallbacks(scheduleEvalRunnable)
        mainHandler.removeCallbacks(scheduleRefetchRunnable)
        mainHandler.removeCallbacks(foregroundCheckRunnable)
        mainHandler.removeCallbacks(statusRunnable)
        mainHandler.removeCallbacks(openSettingsRunnable)
        if (::contentCache.isInitialized) contentCache.close()
        httpClient.dispatcher.cancelAll()
        socketManager?.disconnect()
        exoPlayer?.release()
    }

    companion object {
        private const val HEARTBEAT_INTERVAL_MS = 5000L
        private const val WEBSITE_LONG_SIDE = 1920f
        private const val WEBSITE_SHORT_SIDE = 1080f
        private const val WEBSITE_MAX_AGE_MS = 5 * 60 * 1000L
        private const val PRELOAD_DELAY_MS = 1500L
        private const val BLANK_PAGE = "about:blank"
        private const val PREVIEW_INTERVAL_MS = 15000L
        private const val PREVIEW_AFTER_CHANGE_MS = 1000L
        private const val PREVIEW_MAX_SIDE = 320
        private const val VIDEO_STALL_GRACE_MS = 15000L
        private const val FALLBACK_VIDEO_WATCHDOG_MS = 10 * 60 * 1000L
        private const val SCHEDULE_EVAL_INTERVAL_MS = 15000L
        private const val SCHEDULE_REFETCH_INTERVAL_MS = 120000L
        private const val FOREGROUND_CHECK_INTERVAL_MS = 5000L
    }
}
