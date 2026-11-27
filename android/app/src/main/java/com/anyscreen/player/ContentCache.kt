package com.anyscreen.player

import android.content.Context
import android.util.Log
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors

class ContentCache(context: Context) {
    private val client = OkHttpClient()
    private val executor = Executors.newSingleThreadExecutor()
    private val lock = Any()
    private val preferences = context.getSharedPreferences("content_downloads", Context.MODE_PRIVATE)
    private val dir = File(context.filesDir, "content_cache").apply { mkdirs() }
    private val inFlight = mutableMapOf<String, Long>()
    private var desiredItems = emptyList<PlaylistItem>()
    private var assignedUrls = preferences.getStringSet("assigned_urls", emptySet())!!.toSet()
    private val blockedUrls = preferences.getStringSet("blocked_urls", emptySet())!!.toMutableSet()
    private var paused = preferences.getBoolean("paused", false)
    private var generation = 0L
    private var activeCall: Call? = null
    private var closed = false

    val isDownloading: Boolean
        get() = synchronized(lock) { inFlight.isNotEmpty() }

    private fun keyFor(url: String): String {
        val hash = java.security.MessageDigest.getInstance("SHA-256")
            .digest(url.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
        val ext = url.substringAfterLast('.', "").take(5).filter { it.isLetterOrDigit() }
        return if (ext.isNotEmpty()) "$hash.$ext" else hash.toString()
    }

    fun cachedFileOrNull(url: String): File? = synchronized(lock) {
        File(dir, keyFor(url)).takeIf { it.isFile && it.length() > 0 }
    }

    fun setDesiredItems(items: List<PlaylistItem>) {
        synchronized(lock) {
            if (closed) return
            val filtered = items.filter { (it.type == "video" || it.type == "image") &&
                (it.url.startsWith("http://") || it.url.startsWith("https://")) }.distinctBy { it.url }
            val urls = filtered.map { it.url }.toSet()
            if (urls != assignedUrls) {
                cancelPending()
                assignedUrls = urls
                blockedUrls.clear()
                preferences.edit().putStringSet("assigned_urls", urls)
                    .putStringSet("blocked_urls", blockedUrls.toSet()).apply()
            }
            desiredItems = filtered
            val names = urls.flatMap { listOf(keyFor(it), "${keyFor(it)}.part", "${keyFor(it)}.validator") }.toSet()
            dir.listFiles()?.filter { it.name !in names }?.forEach { it.delete() }
            prefetch(filtered)
        }
    }

    fun prefetch(items: List<PlaylistItem>) {
        synchronized(lock) {
            if (closed || paused) return
            for (item in items) {
                if (item.type != "video" && item.type != "image") continue
                if (!item.url.startsWith("http://") && !item.url.startsWith("https://")) continue
                if (desiredItems.isNotEmpty() && item.url !in assignedUrls) continue
                if (item.url in blockedUrls || cachedFileOrNull(item.url) != null || item.url in inFlight) continue
                val version = generation
                inFlight[item.url] = version
                executor.submit {
                    try {
                        download(item.url, version)
                    } catch (e: Exception) {
                        Log.w("ContentCache", "Download interrupted: ${e.javaClass.simpleName}")
                    } finally {
                        synchronized(lock) {
                            if (inFlight[item.url] == version) inFlight.remove(item.url)
                        }
                    }
                }
            }
        }
    }

    private fun cancelPending() {
        generation++
        activeCall?.cancel()
        activeCall = null
        inFlight.clear()
    }

    fun clearAll() {
        synchronized(lock) {
            cancelPending()
            paused = true
            preferences.edit().putBoolean("paused", true).apply()
            dir.listFiles()?.forEach { it.delete() }
        }
    }

    fun deleteDownloaded(url: String) {
        synchronized(lock) {
            cancelPending()
            blockedUrls.add(url)
            preferences.edit().putStringSet("blocked_urls", blockedUrls.toSet()).apply()
            listOf(keyFor(url), "${keyFor(url)}.part", "${keyFor(url)}.validator")
                .forEach { File(dir, it).delete() }
            prefetch(desiredItems)
        }
    }

    fun resumeDownloads() {
        synchronized(lock) {
            paused = false
            blockedUrls.clear()
            preferences.edit().putBoolean("paused", false).putStringSet("blocked_urls", emptySet()).apply()
            prefetch(desiredItems)
        }
    }

    fun cacheSummary(items: List<PlaylistItem>): JSONObject = synchronized(lock) {
        val cachedItems = JSONArray()
        for (item in (desiredItems + items).distinctBy { it.url }) {
            val file = cachedFileOrNull(item.url) ?: continue
            cachedItems.put(JSONObject().put("name", item.name).put("type", item.type)
                .put("url", item.url).put("sizeBytes", file.length()))
        }
        JSONObject().put("cachedItems", cachedItems)
            .put("cachedBytesTotal", dir.listFiles()?.filter {
                it.isFile && !it.name.endsWith(".part") && !it.name.endsWith(".validator")
            }?.sumOf { it.length() } ?: 0L)
            .put("downloading", isDownloading)
            .put("downloadsPaused", paused)
    }

    private fun checkActive(version: Long) {
        if (closed || generation != version) throw IOException("Download cancelled")
    }

    private fun download(url: String, version: Long) {
        val target = File(dir, keyFor(url))
        val temp = File(dir, "${keyFor(url)}.part")
        val validatorFile = File(dir, "${keyFor(url)}.validator")
        val offset: Long
        val request: Request
        val call: Call
        synchronized(lock) {
            checkActive(version)
            if (!validatorFile.isFile) temp.delete()
            offset = temp.length()
            val builder = Request.Builder().url(url).header("Accept-Encoding", "identity")
            if (offset > 0) {
                builder.header("Range", "bytes=$offset-")
                if (validatorFile.isFile) builder.header("If-Range", validatorFile.readText())
            }
            request = builder.build()
            call = client.newCall(request)
            activeCall = call
        }
        try {
            call.execute().use { response ->
                if (response.code == 416) {
                    synchronized(lock) {
                        checkActive(version)
                        temp.delete()
                        validatorFile.delete()
                    }
                    return
                }
                if (response.code != 200 && response.code != 206) return
                val body = response.body ?: return
                val append = response.code == 206
                val expectedTotal: Long
                val expectedBody: Long
                if (append) {
                    val range = Regex("bytes (\\d+)-(\\d+)/(\\d+)")
                        .matchEntire(response.header("Content-Range") ?: "") ?: return
                    val start = range.groupValues[1].toLongOrNull() ?: return
                    val end = range.groupValues[2].toLongOrNull() ?: return
                    expectedTotal = range.groupValues[3].toLongOrNull() ?: return
                    if (start != offset || end < start || end != expectedTotal - 1) return
                    expectedBody = end - start + 1
                    if (body.contentLength() >= 0 && body.contentLength() != expectedBody) return
                } else {
                    expectedBody = body.contentLength()
                    expectedTotal = expectedBody
                }
                val output = synchronized(lock) {
                    checkActive(version)
                    val validator = response.header("ETag")?.takeUnless { it.startsWith("W/") }
                        ?: response.header("Last-Modified")
                    if (validator != null) validatorFile.writeText(validator) else validatorFile.delete()
                    java.io.FileOutputStream(temp, append)
                }
                output.use { out ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(64 * 1024)
                        var copied = 0L
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            synchronized(lock) {
                                checkActive(version)
                                out.write(buffer, 0, count)
                            }
                            copied += count
                        }
                        if (expectedBody >= 0 && copied != expectedBody) throw IOException("Incomplete response")
                    }
                    out.fd.sync()
                }
                synchronized(lock) {
                    checkActive(version)
                    if (temp.length() == 0L || (expectedTotal >= 0 && temp.length() != expectedTotal)) {
                        throw IOException("Incomplete file")
                    }
                    if (!temp.renameTo(target)) throw IOException("Cannot finish download")
                    validatorFile.delete()
                }
            }
        } finally {
            synchronized(lock) {
                if (activeCall === call) activeCall = null
            }
        }
    }

    fun close() {
        synchronized(lock) {
            closed = true
            cancelPending()
            executor.shutdownNow()
            client.connectionPool.evictAll()
        }
    }
}
