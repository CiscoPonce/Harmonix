package uk.co.peeporunclub.harmonix.wear

internal object CardSync {
    const val REFRESH_INTERVAL_MS = 45_000L

    fun sameCard(current: WordCard?, incoming: WordCard): Boolean {
        val incomingWord = incoming.word.trim().lowercase()
        if (incomingWord.isEmpty()) return true
        if (current == null) return false

        val currentId = current.cardId
        val incomingId = incoming.cardId
        if (currentId != null && incomingId != null) {
            return currentId == incomingId
        }

        val currentWord = current.word.trim().lowercase()
        if (currentWord.isEmpty()) return false
        return currentWord == incomingWord
    }
}
