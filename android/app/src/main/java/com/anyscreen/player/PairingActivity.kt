package com.anyscreen.player

import android.animation.ArgbEvaluator
import android.animation.ValueAnimator
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.animation.AccelerateDecelerateInterpolator
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.anyscreen.player.databinding.ActivityPairingBinding

class PairingActivity : AppCompatActivity(), SocketManager.Listener {

    private lateinit var binding: ActivityPairingBinding
    private lateinit var prefs: Prefs
    private var socketManager: SocketManager? = null
    private val animationHandler = Handler(Looper.getMainLooper())
    private val digitBoxes = mutableListOf<FrameLayout>()
    private val borderAnimators = mutableMapOf<FrameLayout, ValueAnimator>()
    private var animationsVisible = false
    private var sweepIndex = 0
    private var sweepLit = false
    private val sweepRunnable = object : Runnable {
        override fun run() {
            if (digitBoxes.isEmpty()) return
            val all = sweepIndex == digitBoxes.size
            val boxes = if (all) digitBoxes else listOf(digitBoxes[sweepIndex])
            sweepLit = !sweepLit
            boxes.forEach { animateBorder(it, sweepLit) }
            val delay = if (sweepLit) {
                if (all) 700L else 500L
            } else {
                sweepIndex = if (all) 0 else sweepIndex + 1
                if (all) 320L else 220L
            }
            animationHandler.postDelayed(this, delay)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityPairingBinding.inflate(layoutInflater)
        setContentView(binding.root)
        prefs = Prefs(this)

        binding.changeServerLink.setOnClickListener {
            socketManager?.disconnect()
            prefs.serverUrl = null
            prefs.clearCredentials()
            showServerSetup()
        }
        binding.serverUrlSubmit.setOnClickListener { submitServerUrl() }

        if (intent.getBooleanExtra("edit_server", false)) {
            binding.serverUrlInput.setText(intent.getStringExtra("server_address") ?: prefs.serverUrl.orEmpty())
            showServerSetup()
            return
        }

        if (prefs.isPaired && prefs.serverUrl != null) {
            goToPlayer()
            return
        }

        if (prefs.serverUrl == null) {
            showServerSetup()
        } else {
            beginPairing()
        }
    }

    private fun showServerSetup() {
        stopCodeAnimations()
        binding.serverSetupGroup.visibility = android.view.View.VISIBLE
        binding.pairingGroup.visibility = android.view.View.GONE
        val address = binding.serverUrlInput.text.toString().ifBlank { prefs.serverUrl.orEmpty() }
        binding.serverUseHttps.isChecked = !address.startsWith("http://", ignoreCase = true)
        binding.serverUrlInput.setText(address.removePrefix("https://").removePrefix("http://").trimEnd('/').removeSuffix("/player"))
        binding.statusText.text = ""
    }

    private fun submitServerUrl() {
        var url = binding.serverUrlInput.text.toString().trim()
        if (url.isEmpty()) return
        if (!url.startsWith("http://", ignoreCase = true) && !url.startsWith("https://", ignoreCase = true)) {
            url = "${if (binding.serverUseHttps.isChecked) "https" else "http"}://$url"
        }
        val parsed = android.net.Uri.parse(url)
        if (parsed.host.isNullOrBlank() || parsed.userInfo != null || parsed.query != null || parsed.fragment != null) {
            binding.statusText.text = "Enter a server IP address or domain"
            return
        }
        url = url.trimEnd('/').removeSuffix("/player")
        if (prefs.serverUrl != url) {
            prefs.clearCredentials()
            prefs.schedulePlanJson = null
            ContentCache(this).also { it.clearAll(); it.resumeDownloads(); it.close() }
        }
        prefs.serverUrl = url
        if (prefs.isPaired) {
            goToPlayer()
            return
        }
        binding.serverSetupGroup.visibility = android.view.View.GONE
        beginPairing()
    }

    private fun beginPairing() {
        val serverUrl = prefs.serverUrl ?: return
        binding.statusText.text = "Connecting to $serverUrl ..."
        socketManager?.disconnect()
        socketManager = SocketManager(serverUrl).also {
            it.listener = this
            it.connectForPairing()
        }
    }

    private fun goToPlayer() {
        stopCodeAnimations()
        startActivity(Intent(this, PlayerActivity::class.java))
        finish()
    }

    override fun onPairingCode(code: String) {
        binding.pairingGroup.visibility = android.view.View.VISIBLE
        renderCodeDigits(code)
        binding.statusText.text = "Waiting for pairing..."
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun renderCodeDigits(code: String) {
        stopCodeAnimations()
        val container = binding.pairingCodeContainer
        container.removeAllViews()
        digitBoxes.clear()
        for (digit in code) {
            val box = FrameLayout(this).apply {
                background = ContextCompat.getDrawable(this@PairingActivity, R.drawable.pairing_digit_box)?.mutate()
            }
            val value = TextView(this).apply {
                text = digit.toString()
                textSize = 40f
                setTextColor(ContextCompat.getColor(this@PairingActivity, R.color.accent))
                setTypeface(typeface, Typeface.BOLD)
                gravity = Gravity.CENTER
            }
            box.addView(value, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            val params = LinearLayout.LayoutParams(dp(64), dp(84))
            params.marginEnd = dp(10)
            container.addView(box, params)
            digitBoxes.add(box)
        }
        if (animationsVisible) startCodeAnimations()
    }

    private fun animateBorder(box: FrameLayout, lit: Boolean) {
        borderAnimators.remove(box)?.cancel()
        val accent = ContextCompat.getColor(this, R.color.accent)
        val highlight = Color.rgb(234, 241, 255)
        val start = (box.tag as? Int) ?: accent
        val end = if (lit) highlight else accent
        val animator = ValueAnimator.ofObject(ArgbEvaluator(), start, end).apply {
            duration = 350
            interpolator = AccelerateDecelerateInterpolator()
            addUpdateListener {
                val color = it.animatedValue as Int
                box.tag = color
                (box.background as GradientDrawable).setStroke(dp(2), color)
            }
        }
        borderAnimators[box] = animator
        animator.start()
    }

    private fun startCodeAnimations() {
        stopCodeAnimations()
        digitBoxes.forEachIndexed { index, box ->
            box.getChildAt(0).apply {
                alpha = 0f
                scaleX = 0.5f
                scaleY = 0.5f
                animate().alpha(1f).scaleX(1f).scaleY(1f)
                    .setStartDelay(index * 60L).setDuration(400)
                    .setInterpolator(DecelerateInterpolator()).start()
            }
        }
        sweepIndex = 0
        sweepLit = false
        animationHandler.post(sweepRunnable)
    }

    private fun stopCodeAnimations() {
        animationHandler.removeCallbacks(sweepRunnable)
        borderAnimators.values.forEach { it.cancel() }
        borderAnimators.clear()
        val accent = ContextCompat.getColor(this, R.color.accent)
        digitBoxes.forEach { box ->
            box.tag = accent
            (box.background as GradientDrawable).setStroke(dp(2), accent)
            box.getChildAt(0).apply {
                animate().cancel()
                alpha = 1f
                scaleX = 1f
                scaleY = 1f
            }
        }
    }

    override fun onStart() {
        super.onStart()
        animationsVisible = true
        if (binding.pairingGroup.visibility == View.VISIBLE) startCodeAnimations()
    }

    override fun onStop() {
        animationsVisible = false
        stopCodeAnimations()
        super.onStop()
    }

    override fun onPaired(deviceId: String, token: String) {
        prefs.storeCredentials(deviceId, token)
        socketManager?.disconnect()
        goToPlayer()
    }

    override fun onPairExpired() {
        stopCodeAnimations()
        binding.statusText.text = "Pairing code expired — getting a new one..."
        beginPairing()
    }

    override fun onAuthenticated() {
        goToPlayer()
    }

    override fun onAuthError() {
        prefs.clearCredentials()
        binding.statusText.text = "Pairing expired or was revoked — restarting pairing."
        beginPairing()
    }

    override fun onPlaylistUpdate() { }

    override fun onCommand(type: String, payload: org.json.JSONObject) { }

    override fun onConnectError(message: String?) {
        binding.statusText.text = "Cannot reach server${if (message != null) ": $message" else ""}. Retrying..."
    }

    override fun onDestroy() {
        stopCodeAnimations()
        super.onDestroy()
        socketManager?.disconnect()
    }
}
