export const CARD_REFRESH_INTERVAL_MS = 45_000;

export interface CardIdentity {
  card_id?: number | string | null;
  word?: { text?: string | null } | null;
}

export function catchUpPath(): string {
  return '/daily-word';
}

export function nextPath(): string {
  return '/daily-word/next';
}

/**
 * Shared device catch-up rule: same card_id stays put; blank incoming word
 * never overwrites what is on screen; missing card_id falls back to case-
 * insensitive word text comparison.
 */
export function sameCard(
  current: CardIdentity | null | undefined,
  incoming: CardIdentity | null | undefined,
): boolean {
  const incomingWord = String(incoming?.word?.text ?? '').trim().toLowerCase();
  if (!incomingWord) return true;
  if (!current) return false;

  const currentId = current.card_id != null ? String(current.card_id).trim() : '';
  const incomingId = incoming?.card_id != null ? String(incoming.card_id).trim() : '';
  if (currentId && incomingId) {
    return currentId === incomingId;
  }

  const currentWord = String(current.word?.text ?? '').trim().toLowerCase();
  if (!currentWord) return false;
  return currentWord === incomingWord;
}
