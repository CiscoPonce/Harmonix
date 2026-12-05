package uk.co.peeporunclub.harmonix.wear

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class WordCard(
    val word: String,
    val translation: String,
    val lyric: String,
    val song: String,
    val artist: String,
    val previewUrl: String,
    val seekMs: Int,
    val cardId: Long? = null,
)

class HarmonixApi(private val store: SessionStore) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(40, TimeUnit.SECONDS)
        .callTimeout(90, TimeUnit.SECONDS)
        .build()
    private val jsonType = "application/json".toMediaType()

    fun login(email: String, password: String) {
        val body = JSONObject()
            .put("email", email.trim())
            .put("password", password)
            .toString()
            .toRequestBody(jsonType)
        val response = http.newCall(
            Request.Builder().url("$BASE/auth/login").post(body).build()
        ).execute()
        response.use {
            if (!it.isSuccessful) throw ApiException("Sign-in failed")
            val json = JSONObject(it.body?.string().orEmpty())
            store.accessToken = json.getString("accessToken")
            store.refreshToken = json.optString("refreshToken")
            store.language = json.optJSONObject("user")?.optString("target_language").orEmpty()
                .ifBlank { "es" }
        }
    }

    fun loadCurrent(): WordCard = loadWord(next = false)

    fun loadWord(next: Boolean, allowRefresh: Boolean = true): WordCard {
        val path = if (next) "/daily-word/next" else "/daily-word"
        val request = authed(path, if (next) "POST" else "GET")
        val response = http.newCall(request).execute()
        response.use {
            if (it.code == 401 || it.code == 403) {
                if (allowRefresh && refresh()) return loadWord(next, allowRefresh = false)
                store.clear()
                throw ApiException("Sign in again")
            }
            if (!it.isSuccessful) {
                val reason = runCatching {
                    JSONObject(it.body?.string().orEmpty()).optString("reason")
                }.getOrDefault("")
                throw ApiException(if (reason == "cooldown_active") "One moment" else "No word yet")
            }
            return parseCard(JSONObject(it.body?.string().orEmpty()))
        }
    }

    fun pronounce(word: String, allowRefresh: Boolean = true): ByteArray {
        val lang = store.language.ifBlank { "es" }
        val path = "/daily-word/pronounce?word=${encode(word)}&lang=${encode(lang)}&voice=female"
        val response = http.newCall(authed(path, "GET")).execute()
        response.use {
            if (it.code == 401 || it.code == 403) {
                if (allowRefresh && refresh()) return pronounce(word, allowRefresh = false)
                store.clear()
                throw ApiException("Sign in again")
            }
            if (!it.isSuccessful) throw ApiException("No pronunciation")
            return it.body?.bytes() ?: throw ApiException("No pronunciation")
        }
    }

    private fun refresh(): Boolean {
        val token = store.refreshToken ?: return false
        val body = JSONObject().put("refreshToken", token).toString().toRequestBody(jsonType)
        val response = http.newCall(
            Request.Builder().url("$BASE/auth/refresh").post(body).build()
        ).execute()
        response.use {
            if (!it.isSuccessful) return false
            val json = JSONObject(it.body?.string().orEmpty())
            store.accessToken = json.optString("accessToken").ifBlank { return false }
            val next = json.optString("refreshToken")
            if (next.isNotBlank()) store.refreshToken = next
            return true
        }
    }

    private fun authed(path: String, method: String): Request {
        val token = store.accessToken ?: throw ApiException("Sign in again")
        val builder = Request.Builder()
            .url(BASE + path)
            .header("Authorization", "Bearer $token")
        return if (method == "POST") {
            builder.post("{}".toRequestBody(jsonType)).build()
        } else {
            builder.get().build()
        }
    }

    private fun encode(value: String): String =
        java.net.URLEncoder.encode(value, "UTF-8")

    companion object {
        const val BASE = "https://harmonix.peeporunclub.co.uk/api"

        fun absolutePreview(raw: String): String {
            val trimmed = raw.trim()
            val origin = BASE.removeSuffix("/api")
            return when {
                trimmed.startsWith("https://") || trimmed.startsWith("http://") -> trimmed
                trimmed.startsWith("/") -> origin + trimmed
                else -> trimmed
            }
        }

        fun parseCard(json: JSONObject): WordCard {
            val word = json.getJSONObject("word")
            val song = json.optJSONObject("song") ?: JSONObject()
            val lyric = json.optJSONObject("lyric") ?: JSONObject()
            val audio = json.optJSONObject("audio") ?: JSONObject()
            val artistRaw = song.opt("artist")
            val artist = when (artistRaw) {
                is JSONObject -> artistRaw.optString("name")
                else -> artistRaw?.toString().orEmpty().removeSurrounding("\"")
            }
            val timestampMs = lyric.optLong("timestamp_ms", 0L)
            val offsetSec = audio.optDouble("preview_offset", 0.0)
            val relativeSec = timestampMs / 1000.0 - offsetSec
            val seek = if (relativeSec in 0.25..29.0) {
                ((relativeSec - 1.25).coerceAtLeast(0.0) * 1000).toInt()
            } else {
                0
            }
            val cardId = if (json.has("card_id") && !json.isNull("card_id")) {
                json.optLong("card_id").takeIf { it > 0L }
            } else {
                null
            }
            return WordCard(
                word = word.optString("text"),
                translation = word.optString("translation"),
                lyric = lyric.optString("snippet"),
                song = song.optString("title"),
                artist = artist,
                previewUrl = audio.optString("preview_url"),
                seekMs = seek,
                cardId = cardId,
            )
        }
    }
}

class ApiException(message: String) : Exception(message)
