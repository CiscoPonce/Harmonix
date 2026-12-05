import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CARD_REFRESH_INTERVAL_MS,
  catchUpPath,
  nextPath,
  sameCard,
} from './cardSync.ts';

describe('cardSync', () => {
  it('defines 45s refresh interval and GET/POST endpoints', () => {
    assert.equal(CARD_REFRESH_INTERVAL_MS, 45_000);
    assert.equal(catchUpPath(), '/daily-word');
    assert.equal(nextPath(), '/daily-word/next');
  });

  it('considers identical card_id as the same card', () => {
    assert.equal(
      sameCard(
        { card_id: 42, word: { text: 'culpa' } },
        { card_id: 42, word: { text: 'culpa' } },
      ),
      true,
    );
  });

  it('replaces when card_id differs even if word text matches', () => {
    assert.equal(
      sameCard(
        { card_id: 42, word: { text: 'culpa' } },
        { card_id: 43, word: { text: 'culpa' } },
      ),
      false,
    );
  });

  it('falls back to case-insensitive word comparison when card_id is missing', () => {
    assert.equal(
      sameCard(
        { word: { text: 'Sueño' } },
        { card_id: 99, word: { text: ' sueño ' } },
      ),
      true,
    );
    assert.equal(
      sameCard(
        { word: { text: 'Sueño' } },
        { word: { text: 'Libertad' } },
      ),
      false,
    );
  });

  it('ignores blank incoming words', () => {
    assert.equal(
      sameCard(
        { card_id: 42, word: { text: 'culpa' } },
        { card_id: 43, word: { text: '   ' } },
      ),
      true,
    );
  });
});
