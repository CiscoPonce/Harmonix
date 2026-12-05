import 'package:flutter_test/flutter_test.dart';
import 'package:harmonix_mobile/services/card_sync.dart';

void main() {
  test('uses 45s interval and expected catch-up/next paths', () {
    expect(cardRefreshInterval, const Duration(seconds: 45));
    expect(catchUpPath(), '/daily-word');
    expect(nextPath(), '/daily-word/next');
  });

  test('treats matching card_id as the same card', () {
    expect(
      sameCard(
        {'card_id': 12, 'word': {'text': 'culpa'}},
        {'card_id': 12, 'word': {'text': 'culpa'}},
      ),
      isTrue,
    );
  });

  test('treats different card_id as a new card even for same word text', () {
    expect(
      sameCard(
        {'card_id': 12, 'word': {'text': 'culpa'}},
        {'card_id': 13, 'word': {'text': 'culpa'}},
      ),
      isFalse,
    );
  });

  test('falls back to case-insensitive word text when card_id is missing', () {
    expect(
      sameCard(
        {'word': {'text': 'Sueño'}},
        {'card_id': 99, 'word': {'text': ' sueño '}},
      ),
      isTrue,
    );
    expect(
      sameCard(
        {'word': {'text': 'Sueño'}},
        {'word': {'text': 'Libertad'}},
      ),
      isFalse,
    );
  });

  test('ignores blank incoming words', () {
    expect(
      sameCard(
        {'card_id': 12, 'word': {'text': 'culpa'}},
        {'card_id': 13, 'word': {'text': '  '}},
      ),
      isTrue,
    );
  });
}
