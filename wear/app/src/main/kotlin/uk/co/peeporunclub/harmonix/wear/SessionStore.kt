package uk.co.peeporunclub.harmonix.wear

import android.content.Context
import org.json.JSONObject

class SessionStore(context: Context) {
    private val prefs = context.getSharedPreferences("harmonix-wear", Context.MODE_PRIVATE)

    var accessToken: String?
        get() = prefs.getString("access", null)
        set(value) = prefs.edit().putString("access", value).apply()

    var refreshToken: String?
        get() = prefs.getString("refresh", null)
        set(value) = prefs.edit().putString("refresh", value).apply()

    var language: String
        get() = prefs.getString("lang", "es") ?: "es"
        set(value) = prefs.edit().putString("lang", value).apply()

    fun cachedCard(): WordCard? {
        val raw = prefs.getString("card", null) ?: return null
        val json = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        val word = json.optString("word")
        if (word.isBlank()) return null
        val cardId = if (json.has("card_id") && !json.isNull("card_id")) {
            json.optLong("card_id").takeIf { it > 0L }
        } else {
            null
        }
        return WordCard(
            word = word,
            translation = json.optString("translation"),
            lyric = json.optString("lyric"),
            song = json.optString("song"),
            artist = json.optString("artist"),
            previewUrl = "",
            seekMs = 0,
            cardId = cardId,
        )
    }

    fun saveCard(card: WordCard) {
        val json = JSONObject()
            .put("word", card.word)
            .put("translation", card.translation)
            .put("lyric", card.lyric)
            .put("song", card.song)
            .put("artist", card.artist)
        if (card.cardId != null) {
            json.put("card_id", card.cardId)
        }
        prefs.edit().putString("card", json.toString()).apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
    }
}
