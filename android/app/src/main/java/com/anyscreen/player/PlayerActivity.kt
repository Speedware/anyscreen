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
    private lateinit var remoteCommandHandler: RemoteCommandHandler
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
    private var videoWatchdogRunnable: Runnable? = null
    private var appliedRotation: Int? = null
    private var lastVideoPositionMs: Long? = null
    private var currentVisibleView: View? = null
    private var schedulePlan: SchedulePlan? = null
    private var activeScheduleId: String? = null
    private var remoteDigits = ""
    private var lastDigitAt = 0L
    private var settingsDialog: androidx.appcompat.app.AlertDialog? = null
    private lateinit var statusDot: View
    private var statusTick = 0
    private val openSettingsRunnable = Runnable { showServerSettings() }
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
            mainHandler.postDelayed(this, SCHEDULE_EVAL_INTERVAL_MS)
        }
    }

    private fun sendHeartbeat() {
        val telemetry = telemetryReporter.collect()
        val cacheSummary = contentCache.cacheSummary(assignedItems())
        cacheSummary.keys().forEach { key -> telemetry.put(key, cacheSummary.get(key)) }
        socketManager?.sendHeartbeat(lastItem?.name, lastItem?.type, computePlaying(), telemetry)
    }

    private fun sendBitmapPreview(bitmap: Bitmap) {
        val stream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, 50, stream)
        val base64 = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
        socketManager?.sendPreview("data:image/jpeg;base64,$base64")
    }

    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    private fun capturePreview() {
        if (socketManager?.isAuthenticated != true || settingsDialog?.isShowing == true) return
        val item = lastItem ?: return
        when (item.type) {
            "image" -> {
                val imageView = binding.imageView
                if (imageView.drawable == null || imageView.width == 0 || imageView.height == 0) return
                try {
                    val bitmap = Bitmap.createBitmap(320, 180, Bitmap.Config.ARGB_8888)
                    val canvas = android.graphics.Canvas(bitmap)
                    canvas.scale(320f / imageView.width, 180f / imageView.height)
                    imageView.draw(canvas)
                    sendBitmapPreview(bitmap)
                } catch (e: Exception) {
                }
            }
            "video" -> {
                val surface = binding.videoView.videoSurfaceView
                if (surface is android.view.SurfaceView && android.os.Build.VERSION.SDK_INT >= 24) {
                    if (!surface.holder.surface.isValid) return
                    val bitmap = Bitmap.createBitmap(320, 180, Bitmap.Config.ARGB_8888)
                    try {
                        android.view.PixelCopy.request(surface, bitmap, { result ->
                            if (result == android.view.PixelCopy.SUCCESS && !isDestroyed) sendBitmapPreview(bitmap)
                            bitmap.recycle()
                        }, mainHandler)
                    } catch (e: IllegalArgumentException) {
                        bitmap.recycle()
                    }
                    return
                }
                val textureView = surface as? TextureView ?: return
                if (!textureView.isAvailable) return
                try {
                    val bitmap = textureView.getBitmap(320, 180) ?: return
                    sendBitmapPreview(bitmap)
                } catch (e: Exception) {
                }
            }
            "website" -> {
                val domain = try { Uri.parse(item.url).host ?: item.url } catch (e: Exception) { item.url }
                socketManager?.sendPreviewSite(domain)
            }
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
        remoteCommandHandler = RemoteCommandHandler(this)

        binding.webView.settings.javaScriptEnabled = true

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
                        val duration = player.duration
                        if (duration != C.TIME_UNSET && duration > 0) {
                            scheduleVideoWatchdog(duration + VIDEO_STALL_GRACE_MS)
                        }
                    }
                }

                override fun onRenderedFirstFrame() {
                    reveal(binding.videoView)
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
        if (settingsDialog?.isShowing == true) return super.dispatchKeyEvent(event)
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
                showServerSettings()
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    private fun showServerSettings() {
        if (settingsDialog?.isShowing == true) return
        val input = android.widget.EditText(this).apply {
            setText(prefs.serverUrl.orEmpty().removePrefix("https://").removePrefix("http://"))
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
        }
        val useHttps = android.widget.CheckBox(this).apply {
            text = "Secure connection (HTTPS)"
            isChecked = prefs.serverUrl?.startsWith("https://") != false
        }
        val fields = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            val padding = (24 * resources.displayMetrics.density).toInt()
            setPadding(padding, 0, padding, 0)
            addView(input)
            addView(useHttps)
        }
        settingsDialog = androidx.appcompat.app.AlertDialog.Builder(this)
            .setTitle("Server address")
            .setView(fields)
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Change server") { _, _ ->
                val intent = Intent(this, PairingActivity::class.java)
                    .putExtra("edit_server", true)
                    .putExtra("server_address", input.text.toString().trim().let {
                        if (it.startsWith("http://", true) || it.startsWith("https://", true)) it
                        else "${if (useHttps.isChecked) "https" else "http"}://$it"
                    })
                startActivity(intent)
                finish()
            }.show()
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() { showServerSettings() }

    override fun onPairingCode(code: String) { }

    override fun onPaired(deviceId: String, token: String) { }

    override fun onPairExpired() { }

    override fun onAuthenticated() {
        fetchSchedulePlan()
        mainHandler.removeCallbacks(heartbeatRunnable)
        mainHandler.post(heartbeatRunnable)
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
                val result = remoteCommandHandler.handle(type, payload)
                socketManager?.sendCommandAck(type, result)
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
            lastItem = null
            reveal(binding.idleText)
            sendHeartbeat()
            return
        }
        clearVideoWatchdog()
        val playableIndex = items.indices.firstOrNull { offset ->
            val candidate = items[(currentIndex + offset) % items.size]
            candidate.type in setOf("image", "video") && contentCache.cachedFileOrNull(candidate.url) != null ||
                candidate.type == "website" && socketManager?.isAuthenticated == true
        }
        if (playableIndex == null) {
            if (currentVisibleView == null) reveal(binding.idleText)
            scheduleAdvance(3000)
            return
        }
        currentIndex = (currentIndex + playableIndex) % items.size
        val item = items[currentIndex]
        lastItem = item
        lastVideoPositionMs = null
        when (item.type) {
            "video" -> prepareVideo(item)
            "image" -> prepareImage(item)
            "website" -> prepareWebsite(item)
            else -> { advance(); return }
        }
        sendHeartbeat()
    }

    private fun advance() {
        currentIndex += 1
        playCurrent()
    }

    private fun reveal(newView: View) {
        val previous = currentVisibleView
        if (previous === newView) return
        newView.visibility = View.VISIBLE
        listOf(binding.videoView, binding.imageView, binding.webView, binding.idleText).forEach { v ->
            if (v !== newView) v.visibility = View.INVISIBLE
        }
        if (previous === binding.videoView) exoPlayer?.pause()
        if (previous === binding.webView) binding.webView.loadUrl("about:blank")
        currentVisibleView = newView
    }

    private fun prepareVideo(item: PlaylistItem) {
        val file = contentCache.cachedFileOrNull(item.url) ?: run { scheduleAdvance(1000); return }
        if (binding.videoView.visibility == View.GONE) binding.videoView.visibility = View.INVISIBLE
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

    private fun prepareWebsite(item: PlaylistItem) {
        var revealed = false
        binding.webView.webViewClient = object : android.webkit.WebViewClient() {
            override fun onPageFinished(view: android.webkit.WebView?, url: String?) {
                if (revealed) return
                revealed = true
                reveal(binding.webView)
            }
        }
        binding.webView.loadUrl(item.url)
        scheduleAdvance((item.durationSeconds ?: 30) * 1000L)
        mainHandler.postDelayed({
            if (!revealed) {
                revealed = true
                reveal(binding.webView)
            }
        }, 4000)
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
        binding.webView.onResume()
    }

    override fun onPause() {
        super.onPause()
        binding.webView.onPause()
    }

    override fun onDestroy() {
        super.onDestroy()
        clearAdvanceTimer()
        clearVideoWatchdog()
        mainHandler.removeCallbacks(heartbeatRunnable)
        mainHandler.removeCallbacks(previewRunnable)
        mainHandler.removeCallbacks(scheduleEvalRunnable)
        mainHandler.removeCallbacks(statusRunnable)
        mainHandler.removeCallbacks(openSettingsRunnable)
        settingsDialog?.dismiss()
        if (::contentCache.isInitialized) contentCache.close()
        httpClient.dispatcher.cancelAll()
        socketManager?.disconnect()
        exoPlayer?.release()
    }

    companion object {
        private const val HEARTBEAT_INTERVAL_MS = 5000L
        private const val PREVIEW_INTERVAL_MS = 15000L
        private const val VIDEO_STALL_GRACE_MS = 15000L
        private const val FALLBACK_VIDEO_WATCHDOG_MS = 10 * 60 * 1000L
        private const val SCHEDULE_EVAL_INTERVAL_MS = 15000L
    }
}
