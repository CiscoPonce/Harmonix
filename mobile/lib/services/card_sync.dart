const Duration cardRefreshInterval = Duration(seconds: 45);

String catchUpPath() => '/daily-word';

String nextPath() => '/daily-word/next';

/// Shared catch-up comparison rule across phone, watch, and web:
/// - blank incoming word never replaces what is on screen
/// - matching card_id means the same card
/// - differing card_id means replace
/// - missing card_id falls back to case-insensitive trimmed word comparison
bool sameCard(
  Map<String, dynamic>? current,
  Map<String, dynamic>? incoming,
) {
  final incomingWordMap = incoming?['word'];
  final incomingWord = incomingWordMap is Map
      ? (incomingWordMap['text']?.toString() ?? '').trim().toLowerCase()
      : '';
  if (incomingWord.isEmpty) return true;
  if (current == null) return false;

  final currentId = current['card_id']?.toString().trim() ?? '';
  final incomingId = incoming?['card_id']?.toString().trim() ?? '';
  if (currentId.isNotEmpty && incomingId.isNotEmpty) {
    return currentId == incomingId;
  }

  final currentWordMap = current['word'];
  final currentWord = currentWordMap is Map
      ? (currentWordMap['text']?.toString() ?? '').trim().toLowerCase()
      : '';
  if (currentWord.isEmpty) return false;
  return currentWord == incomingWord;
}
