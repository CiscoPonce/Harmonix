package uk.co.peeporunclub.harmonix.wear

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CardSyncTest {
    private fun card(word: String, cardId: Long? = null) = WordCard(
        word = word,
        translation = "t",
        lyric = "l",
        song = "s",
        artist = "a",
        previewUrl = "",
        seekMs = 0,
        cardId = cardId,
    )

    @Test
    fun `matches same card_id`() {
        assertTrue(CardSync.sameCard(card("culpa", 42), card("culpa", 42)))
    }

    @Test
    fun `replaces when card_id differs`() {
        assertFalse(CardSync.sameCard(card("culpa", 42), card("culpa", 43)))
    }

    @Test
    fun `falls back to case-insensitive word text when card_id missing`() {
        assertTrue(CardSync.sameCard(card("Sueño", null), card(" sueño ", 99)))
        assertFalse(CardSync.sameCard(card("Sueño", null), card("Libertad", null)))
    }

    @Test
    fun `ignores blank incoming word`() {
        assertTrue(CardSync.sameCard(card("culpa", 42), card("   ", 43)))
    }
}
