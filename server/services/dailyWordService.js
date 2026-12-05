const db = require("../db");
const aiService = require("./aiService");
const validation = require("./validationService");
const alignment = require("../utils/alignment");
const { languageNameFromCode, wordMatchesTargetLanguage, lyricsMatchTargetLanguage, sniffLyricLanguage, normalizeLangCode, getLyricStopwords } = require("../constants/languages");
const { isLyricProperName, isLyricLightVerb } = require("../constants/lyricProperNames");
const {
  effectiveCefr,
  difficultyMatchScore,
  cefrWithinBand,
  normalizeDifficulty,
} = require("../constants/difficulty");
const wordQueue = require("./wordQueueService");
const glossCache = require("./glossCacheService");
const ipaLookup = require("./ipaLookupService");
const deezer = require("./deezerService");
const lrcLib = require("./lrcLibService");
const spotifyProfileService = require("./spotifyProfileService");
const { recordEvent } = require("./usageEvents");
const reviewEnrollment = require("./reviewEnrollment");

const FORCE_COOLDOWN_MS = process.env.FORCE_COOLDOWN_MS
  ? parseInt(process.env.FORCE_COOLDOWN_MS, 10)
  : 0; // Unlimited refresh by default; set FORCE_COOLDOWN_MS to throttle if needed.
const BATCH_AI_ATTEMPTS = 3;
const REFILL_BATCH_ROUNDS = 5;
const REFILL_ROUND_MAX_MS = 90000;
const QUEUE_BATCH_SIZE = 5;
const USER_DELIVER_STOP_AFTER = 1;
/** Preview-window words to try before falling back to a song-wide pick. */
const PREVIEW_PICK_ATTEMPTS = 3;

const batchGenerationInProgress = new Set();
const batchGenerationWaiters = new Map();
const refillAbortControllers = new Map();
/** Bumped when language/genre preferences change so in-flight batches cannot deliver stale style. */
const preferenceEpochByUser = new Map();

function abortRefill(userId) {
  const controller = refillAbortControllers.get(userId);
  if (controller) controller.abort();
}

function bumpPreferenceEpoch(userId) {
  preferenceEpochByUser.set(userId, (preferenceEpochByUser.get(userId) || 0) + 1);
}

function currentPreferenceEpoch(userId) {
  return preferenceEpochByUser.get(userId) || 0;
}

function shuffleInPlace(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function plainFromLyricsData(lyricsData) {
  if (lyricsData.plainLyrics) return lyricsData.plainLyrics;
  return validation.parseLrc(lyricsData.syncedLyrics).map((p) => p.text).join('\n');
}

/** Up to `count` distinct heuristic picks from one block of lyric text. */
function pickWordsFromText(text, difficulty, avoidWords, langCode, options, count) {
  const picks = [];
  const avoid = new Set(avoidWords);
  for (let i = 0; i < count; i += 1) {
    const pick = pickWordFromLyricsHeuristic(text, difficulty, avoid, langCode, options);
    if (!pick) break;
    avoid.add(pick.word.toLowerCase());
    picks.push(pick);
  }
  return picks;
}

function glossLangPair(langCode) {
  const code = normalizeLangCode(langCode);
  if (code === "en") return ["en", "es"];
  if (code === "es") return ["es", "en"];
  return null;
}

/** Dictionary sense we can actually teach — not a name transliteration. */
function teachableGloss(word, langCode, line) {
  if (isLyricProperName(word)) return null;
  const pair = glossLangPair(langCode);
  if (!pair) return null;
  const gloss = aiService.commonGlossLookup(word, pair[0], pair[1], line);
  if (!gloss) return null;
  if (isLyricProperName(gloss)) return null;
  const lemma = String(word || "").toLowerCase();
  const folded = String(gloss).toLowerCase().replace(/[¡!¿?]/g, "").trim();
  if (folded === lemma) return null;
  return gloss;
}

function isLineInitialToken(token, line) {
  const tokens = String(line || "").match(/[\p{L}áéíóúñüÁÉÍÓÚÑÜàâäçéèêëîïôùûüãõßàèéìòù]+/gu) || [];
  return tokens[0] === token;
}

/**
 * Sounds, not words: "oh", "yeah", "Ooowww", "whoa".
 * A real word can repeat a letter twice ("book", "see") — three or more in a
 * row, collapsing to a vowel-ish stub, is someone holding a note.
 */
function isVocalization(token) {
  const lower = String(token || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!lower) return false;
  if (/^(oh+|ah+|uh+|mm+|hmm+|hey+|yeah+|yea+|ooh+|woo+|whoa+|woah+|ow+|wow+|na+|la+|da+|ha+|ho+|yay+|yo+)$/i.test(lower)) {
    return true;
  }
  if (/(.)\1{2,}/.test(lower)) {
    const collapsed = lower.replace(/(.)\1+/g, "$1");
    if (collapsed.length <= 3 && /^[owahmnyeu]+$/.test(collapsed)) return true;
  }
  return false;
}

/** Chorus chants like "(Highs, highs, highs, highs)" are not teachable vocabulary. */
function isLyricChantFiller(token, line) {
  const lower = String(token || "").toLowerCase();
  const raw = String(line || "").trim();
  if (!lower || !raw) return false;
  const tokens = raw.match(/[\p{L}áéíóúñüÁÉÍÓÚÑÜàâäçéèêëîïôùûüãõßàèéìòù]+/gu) || [];
  if (!tokens.length) return true;
  const same = tokens.filter((t) => t.toLowerCase() === lower).length;
  if (same >= 3) return true;
  if (/^[(\[].*[)\]]$/.test(raw) && tokens.every((t) => t.toLowerCase() === lower)) {
    return true;
  }
  return false;
}

/** "Iron Maiden" is the band, not the noun doncella. */
function isBandNameToken(token, line) {
  const lower = String(token || "").toLowerCase();
  const lyric = String(line || "").toLowerCase();
  return (lower === "maiden" || lower === "maidens") && /\biron maidens?\b/.test(lyric);
}

function artistName(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") return String(value.name || value.artist_name || "");
  return "";
}

/** "Sean Paul" is a featured name. The lowercase Spanish verb "sean" stays teachable. */
function isCapitalizedBesideKnownName(token, line) {
  const raw = String(token || "");
  if (!/^\p{Lu}/u.test(raw)) return false;
  const tokens = String(line || "").match(/[\p{L}áéíóúñüÁÉÍÓÚÑÜàâäçéèêëîïôùûüãõßàèéìòù]+/gu) || [];
  const idx = tokens.findIndex((t) => t.toLowerCase() === raw.toLowerCase());
  if (idx < 0) return false;
  return [tokens[idx - 1], tokens[idx + 1]].some((neighbor) => isLyricProperName(neighbor));
}

function pickWordFromLyricsHeuristic(plainLyrics, difficulty, avoidWords = new Set(), langCode = "es", options = {}) {
  const diff = normalizeDifficulty(difficulty);
  const minLen = diff === 'easy' ? 3 : diff === 'hard' ? 7 : 4;
  const maxLen = diff === 'easy' ? 7 : diff === 'hard' ? 24 : 12;
  const targetLen = diff === 'easy' ? 4 : diff === 'hard' ? 9 : 6;
  const stopwords = getLyricStopwords(langCode);
  const canCheckGloss = Boolean(glossLangPair(langCode));
  const songTitle = String(options.songTitle || '');
  const artist = artistName(options.artist);
  const tokenizeName = (value) => new Set(
    (String(value).match(/[\p{L}áéíóúñüÁÉÍÓÚÑÜàâäçéèêëîïôùûüãõßàèéìòù]+/gu) || [])
      .map((t) => t.toLowerCase())
      .filter((t) => t.length >= 3 && !stopwords.has(t))
  );
  const titleTokens = tokenizeName(songTitle);
  const artistTokens = tokenizeName(artist);

  const lines = String(plainLyrics || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const freq = new Map();
  for (const line of lines) {
    const tokens = line.match(/[\p{L}áéíóúñüÁÉÍÓÚÑÜàâäçéèêëîïôùûüãõßàèéìòù]+/gu) || [];
    for (const token of tokens) {
      const lower = token.toLowerCase();
      freq.set(lower, (freq.get(lower) || 0) + 1);
    }
  }

  const candidates = [];
  for (const line of lines) {
    const tokens = line.match(/[\p{L}áéíóúñüÁÉÍÓÚÑÜàâäçéèêëîïôùûüãõßàèéìòù]+/gu) || [];
    for (const token of tokens) {
      const lower = token.toLowerCase();
      if (lower.length < minLen || lower.length > maxLen) continue;
      if (stopwords.has(lower)) continue;
      if (avoidWords.has(lower)) continue;
      if (!wordMatchesTargetLanguage(token, langCode)) continue;
      // Reject pure lyric filler / onomatopoeia
      if (/^(la|na|da|pa|ra|ta|bam|bum|pum|dun|tum)+$/i.test(lower)) continue;
      if (isVocalization(lower)) continue;
      if (isLyricChantFiller(token, line)) continue;
      if (isBandNameToken(token, line)) continue;
      if (isCapitalizedBesideKnownName(token, line)) continue;
      // Clipped lyric slang ("Holdin'") and artist names are not vocabulary.
      if (new RegExp(`(?:^|[^\\p{L}])${lower}'`, "iu").test(line)) continue;
      if (artistTokens.has(lower)) continue;
      if (isLyricProperName(lower)) continue;

      const gloss = teachableGloss(token, langCode, line);
      // Title-only names (Jude) and mid-line capitals without a dictionary sense.
      if (canCheckGloss && titleTokens.has(lower) && !gloss) continue;
      const capitalized = /^\p{Lu}/u.test(token);
      if (canCheckGloss && capitalized && !isLineInitialToken(token, line) && !gloss) continue;

      let score = 0;
      // Prefer hook words that are real vocabulary (corazón, waves) — not names.
      if (titleTokens.has(lower) && (!canCheckGloss || gloss)) score += 40;
      if (gloss) score += 8;
      if (isLyricLightVerb(lower)) score -= 16;
      const count = freq.get(lower) || 1;
      if (count >= 4) score += 18;
      else if (count >= 2) score += 10;

      // Prefer language-marked tokens (Portuguese ãõç, Spanish ñ, etc.)
      if (langCode === 'pt' && /[ãõç]/i.test(token)) score += 8;
      else if (langCode === 'es' && /[ñ]/i.test(token)) score += 8;
      else if (langCode === 'de' && /[äöüß]/i.test(token)) score += 8;
      else if (langCode === 'de' && /(ung|heit|keit|lich|schaft)$/i.test(token)) score += 4;
      else if (/[àâäçéèêëîïôùûüÿœæãõñáíóúüßàèìòù]/i.test(token)) score += 3;

      // Prefer content-length near difficulty target
      score -= Math.abs(token.length - targetLen);

      candidates.push({ word: token, line, score, count });
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || b.count - a.count);
  return candidates[0];
}

function todayDate(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function shiftUtcDate(isoDate, days) {
  const [year, month, day] = String(isoDate).split("-").map((n) => parseInt(n, 10));
  const cursor = new Date(Date.UTC(year, (month || 1) - 1, day || 1));
  cursor.setUTCDate(cursor.getUTCDate() + days);
  return cursor.toISOString().slice(0, 10);
}

function formatTimestamp(ms) {
  const totalSec = Math.floor(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function previewOffset(duration, provider = "deezer") {
  if (provider === "itunes" || String(provider).startsWith("itunes")) {
    // Apple Search previews are typically the opening ~30s.
    return 0;
  }
  if (duration > 60) return 30;
  if (duration > 30) return duration - 30;
  return 0;
}

/** Preview clip maps to [offset, offset+30) in the full track. */
function previewWindow(duration, provider = "deezer") {
  const offset = previewOffset(duration, provider);
  return { offset, end: offset + 30, length: 30 };
}

function isTimestampInPreview(timestampMs, duration, provider = "deezer") {
  const { offset, end } = previewWindow(duration, provider);
  const t = Number(timestampMs) / 1000;
  // Leave margin so a word-centered ~1s lead-in still fits.
  return t >= offset + 1.0 && t <= end - 1.5;
}

/** Opening ~30s — matches iTunes previews and Deezer short-track previews (Coolify often falls back to iTunes). */
function isTimestampInOpeningPreview(timestampMs) {
  const t = Number(timestampMs) / 1000;
  return t >= 1.0 && t <= 28.5;
}

function parseLyricLines(lrc) {
  if (!lrc) return [];
  return lrc
    .split("\n")
    .map((line) => {
      const stripped = line.replace(/^\s*\[\d{1,2}:\d{1,2}(?:\.\d+)?\]\s*/, "").trim();
      return stripped ? { text: stripped } : null;
    })
    .filter(Boolean);
}

function findWordOccurrence(word, syncedLyrics, plainLyrics = null, options = {}) {
  const parsed = validation.parseLrc(syncedLyrics);
  if (!parsed.length) return null;

  const syncLines = parsed.map((p) => ({ text: p.text }));
  let occurrences = alignment.mapVocabToLyrics([{ id: "daily", word }], syncLines);

  if (!occurrences.length && plainLyrics) {
    const plainLines = plainLyrics
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((text) => ({ text }));
    const plainOcc = alignment.mapVocabToLyrics([{ id: "daily", word }], plainLines);
    if (plainOcc.length) {
      const idx = Math.min(plainOcc[0].line_index, parsed.length - 1);
      const onSyncLine = alignment.mapVocabToLyrics([{ id: "daily", word }], [syncLines[idx]].filter((l) => l.text));
      if (onSyncLine.length) {
        occurrences = [{ ...onSyncLine[0], line_index: idx }];
      } else {
        occurrences = [{ line_index: idx, char_start: plainOcc[0].char_start, char_end: plainOcc[0].char_end }];
      }
    }
  }

  if (!occurrences.length) return null;

  const duration = typeof options.duration === "number" ? options.duration : null;
  const provider = options.provider || "deezer";
  let chosen = occurrences[0];
  if (duration != null) {
    // Prefer hits inside the *actual* preview provider window (Deezer mid-track vs iTunes opening).
    // Do not prefer opening lines when the streamed clip is Deezer's 30–60s cut — that desyncs Hear-it.
    const inProvider = occurrences.find((hit) => {
      const line = parsed[hit.line_index];
      return line && isTimestampInPreview(line.time, duration, provider);
    });
    if (inProvider) {
      chosen = inProvider;
    }
  }

  const line = parsed[chosen.line_index];
  if (!line) return null;

  const in_preview =
    duration != null ? isTimestampInPreview(line.time, duration, provider) : null;
  const nextLine = parsed[chosen.line_index + 1];
  // Real sung-line length from next LRC stamp (fallback ~4s).
  const line_end_ms =
    nextLine && Number.isFinite(nextLine.time) && nextLine.time > line.time
      ? nextLine.time
      : line.time + 4000;

  return {
    snippet: line.text,
    timestamp: formatTimestamp(line.time),
    timestamp_ms: line.time,
    line_end_ms,
    line_index: chosen.line_index,
    char_start: chosen.char_start,
    char_end: chosen.char_end,
    in_preview,
  };
}

async function fetchLyrics(artist, title, duration, fetchImpl = fetch, trackId = null) {
  if (trackId) {
    const snapshot = db.prepare(
      "SELECT synced_lyrics, plain_lyrics FROM song_lyrics_snapshot WHERE song_id = ?"
    ).get(String(trackId));
    if (snapshot?.synced_lyrics) {
      return { syncedLyrics: snapshot.synced_lyrics, plainLyrics: snapshot.plain_lyrics || null };
    }
    const cached = validation.getCachedSong(String(trackId));
    if (cached?.lyrics?.syncedLyrics) {
      return cached.lyrics;
    }
  }
  return lrcLib.fetchLyricsForTrack(artist, title, duration, fetchImpl);
}

async function searchDeezerTrack(artist, title, fetchImpl = fetch) {
  const track = await deezer.searchTrack(artist, title, fetchImpl);
  if (!track) {
    console.warn(`deezer_not_found: no match for artist="${artist}" title="${title}"`);
  }
  return track;
}

function buildPayload(date, suggestion, track, lyricsData, occurrence, langCode = "es") {
  const duration = track.duration;
  const provider = track.provider === "itunes" || deezer.isItunesTrackId?.(track.id)
    ? "itunes"
    : "deezer";
  const offset = previewOffset(duration, provider);
  const inPreview =
    typeof occurrence.in_preview === "boolean"
      ? occurrence.in_preview
      : isTimestampInPreview(occurrence.timestamp_ms, duration, provider);
  return {
    date,
    cached: false,
    language_code: normalizeLangCode(langCode),
    word: {
      text: suggestion.target_word,
      translation: suggestion.translation,
      part_of_speech: suggestion.part_of_speech || null,
      pronunciation: suggestion.pronunciation || null,
      difficulty: suggestion.difficulty || "medium",
      cefr_level: suggestion.cefr_level || null,
      gloss_v: suggestion.gloss_v || null,
      line_translation: suggestion.line_translation || null,
    },
    lyric: {
      ...occurrence,
      in_preview: inPreview,
      line_translation: suggestion.line_translation || occurrence.line_translation || null,
    },
    song: {
      id: String(track.id),
      title: track.title,
      artist: track.artist.name,
      genre: suggestion.genre || null,
      cover: deezer.coverFromDeezerTrack(track),
    },
    preferred_genre: suggestion.genre || null,
    audio: {
      preview_url: deezer.previewProxyPath(String(track.id), track.artist?.name, track.title),
      duration_seconds: duration,
      preview_offset: offset,
      preview_end: offset + 30,
      preview_provider: provider,
    },
  };
}

function persistPayloadSideEffects(payload, track, lyricsData, syncCheck) {
  const provider =
    track.provider === "itunes" || deezer.isItunesTrackId?.(track.id) ? "itunes" : "deezer";
  validation.cacheSongData(String(track.id), lyricsData, {
    id: track.id,
    title: track.title,
    artist: track.artist.name,
    preview: track.preview,
    duration: track.duration,
    cover: deezer.coverFromDeezerTrack(track),
    provider,
    preview_offset: previewOffset(track.duration, provider),
  });
  validation.recordValidation(String(track.id), track.artist.name, track.title, track.duration, syncCheck);

  db.prepare(`
    INSERT INTO song_lyrics_snapshot (song_id, synced_lyrics, plain_lyrics)
    VALUES (?, ?, ?)
    ON CONFLICT(song_id) DO UPDATE SET
      synced_lyrics = excluded.synced_lyrics,
      plain_lyrics = excluded.plain_lyrics,
      fetched_at = CURRENT_TIMESTAMP
  `).run(String(track.id), lyricsData.syncedLyrics, lyricsData.plainLyrics || null);
}

async function tryValidateSongCandidate(suggestion, user, date, avoidWords, fetchImpl = fetch, seenSongIds = new Set(), {
  allowSongReuse = false,
  allowOutsidePreview = false,
  knownTrack = null,
} = {}) {
  const label = `${suggestion.artist} - ${suggestion.song_title}`;
  const langCode = normalizeLangCode(user.target_language || "es");
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const track = knownTrack || await searchDeezerTrack(suggestion.artist, suggestion.song_title, fetchImpl);
      if (!track) {
        lastError = "deezer_not_found";
        if (attempt === 0 && !knownTrack) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        console.warn(`daily word reject: deezer_not_found ${label}`);
        return { error: lastError };
      }

      if (!allowSongReuse && seenSongIds.has(String(track.id))) {
        console.warn(`daily word reject: song_already_used ${label}`);
        return { error: "song_already_used" };
      }

      const lyricsData = await fetchLyrics(track.artist.name, track.title, track.duration, fetchImpl, track.id);
      if (!lyricsData?.syncedLyrics) {
        lastError = "lyrics_not_found";
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        console.warn(`daily word reject: lyrics_not_found ${label}`);
        return rejectUnteachable(suggestion, lastError);
      }

      const syncCheck = validation.validateSongSync({ duration: track.duration }, lyricsData.syncedLyrics);
      if (!syncCheck.valid) {
        console.warn(`daily word reject: lyrics_validation_failed ${label} (${syncCheck.issues.join(", ")})`);
        return rejectUnteachable(suggestion, "lyrics_validation_failed");
      }

      const plain = plainFromLyricsData(lyricsData);
      if (!lyricsMatchTargetLanguage(plain, langCode)) {
        const detectedLanguage = sniffLyricLanguage(plain);
        console.warn(`daily word reject: lyrics_wrong_language ${label} (want ${langCode}, saw ${detectedLanguage || "unknown"})`);
        // Another supported language is still teachable for that learner.
        // Remember only songs that are not one of the six teaching languages.
        if (detectedLanguage && detectedLanguage !== langCode) {
          return { error: "lyrics_wrong_language", detectedLanguage };
        }
        return { ...rejectUnteachable(suggestion, "lyrics_wrong_language"), detectedLanguage };
      }

      const duration = track.duration;
      const provider =
        track.provider === "itunes" || deezer.isItunesTrackId?.(track.id) ? "itunes" : "deezer";
      const { offset: previewStart, end: previewEnd } = previewWindow(duration, provider);
      const parsedLines = validation.parseLrc(lyricsData.syncedLyrics);
      const pickOpts = {
        songTitle: suggestion.song_title || track.title || "",
        artist: artistName(suggestion.artist || track.artist),
      };

      // Prefer a word whose lyric line sits inside the 30s preview cut —
      // and that is meaningful in the song (title/hook), not filler.
      let picked = null;
      let occurrence = null;
      const candidates = [];
      const firstPick = pickWordFromLyricsHeuristic(
        plain,
        user.difficulty || "medium",
        avoidWords,
        langCode,
        pickOpts
      );
      if (firstPick) candidates.push(firstPick);

      const previewPlain = parsedLines
        .filter((line) => isTimestampInPreview(line.time, duration, provider))
        .map((line) => line.text)
        .join("\n");
      if (previewPlain.trim()) {
        // Try a few preview-window words before we accept a song-wide pick that
        // "Hear it" cannot play from the 30s clip.
        const previewPicks = pickWordsFromText(
          previewPlain,
          user.difficulty || "medium",
          avoidWords,
          langCode,
          pickOpts,
          PREVIEW_PICK_ATTEMPTS
        );
        const seen = new Set(previewPicks.map((p) => p.word.toLowerCase()));
        const rest = candidates.filter((c) => !seen.has(c.word.toLowerCase()));
        candidates.length = 0;
        candidates.push(...previewPicks, ...rest); // prefer preview-window words
      }

      for (const candidate of candidates) {
        if (!wordMatchesTargetLanguage(candidate.word, langCode)) continue;
        const occ = findWordOccurrence(candidate.word, lyricsData.syncedLyrics, plain, {
          duration,
          provider,
        });
        if (!occ) continue;
        picked = candidate;
        occurrence = occ;
        if (occ.in_preview) break;
      }

      if (!picked || !occurrence) {
        console.warn(`daily word reject: no_suitable_word ${label}`);
        return rejectUnteachable(suggestion, "no_suitable_word");
      }

      if (!occurrence.in_preview && !allowOutsidePreview) {
        console.warn(
          `daily word reject: lyric outside preview window ${label} ` +
            `(t=${occurrence.timestamp} window=${formatTimestamp(previewStart * 1000)}-${formatTimestamp(previewEnd * 1000)})`
        );
        return rejectUnteachable(suggestion, "lyric_outside_preview");
      }

      return {
        picked,
        suggestion,
        track,
        lyricsData,
        syncCheck,
        genre: suggestion.genre || null,
        occurrence,
      };
    } catch (err) {
      if (err.code === "ai_rate_limit") throw err;
      lastError = err.code || err.message || "generation_failed";
      if (attempt === 0 && (err.code === "deezer_timeout" || err.code === "lrclib_timeout")) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      console.warn(`daily word reject: ${lastError} ${label}`);
      return { error: lastError };
    }
  }

  console.warn(`daily word reject: ${lastError || "generation_failed"} ${label}`);
  return { error: lastError || "generation_failed" };
}

/** @deprecated word-first path — kept for tests */
async function tryValidateSuggestion(suggestion, date, fetchImpl = fetch) {
  const label = `"${suggestion.target_word}" / ${suggestion.artist} - ${suggestion.song_title}`;
  try {
    const track = await searchDeezerTrack(suggestion.artist, suggestion.song_title, fetchImpl);
    if (!track) return { error: "deezer_not_found" };

    const lyricsData = await fetchLyrics(track.artist.name, track.title, track.duration, fetchImpl);
    if (!lyricsData?.syncedLyrics) return { error: "lyrics_not_found" };

    const syncCheck = validation.validateSongSync({ duration: track.duration }, lyricsData.syncedLyrics);
    if (!syncCheck.valid) return { error: "lyrics_validation_failed" };

    const occurrence = findWordOccurrence(
      suggestion.target_word,
      lyricsData.syncedLyrics,
      lyricsData.plainLyrics || null,
      { duration: track.duration }
    );
    if (!occurrence) return { error: "word_not_in_lyrics" };

    const payload = buildPayload(date, suggestion, track, lyricsData, occurrence);
    return { payload, track, lyricsData, syncCheck, genre: suggestion.genre || null };
  } catch (err) {
    if (err.code === "ai_rate_limit") throw err;
    console.warn(`daily word reject: ${err.code || err.message} ${label}`);
    return { error: err.code || err.message || "generation_failed" };
  }
}

function genreBoostScore(genre, userGenre) {
  if (!userGenre || userGenre === "any") return 0;
  if (!genre) return -1;
  const g = String(genre).toLowerCase();
  const u = String(userGenre).toLowerCase();
  if (aiService.genresCompatible(g, u)) return 8;
  if (g.includes(u) || u.includes(g)) return 4;
  return -6;
}

function candidateRankScore(suggestion, userGenre, userDifficulty, effectiveLevel) {
  let score = genreBoostScore(suggestion.genre, userGenre);
  score += difficultyMatchScore(suggestion.difficulty, userDifficulty);
  if (suggestion.cefr_level && effectiveLevel) {
    if (cefrWithinBand(suggestion.cefr_level, effectiveLevel, userDifficulty)) score += 2;
    else score -= 1;
  }
  return score;
}

const VALIDATE_CONCURRENCY = process.env.VALIDATE_CONCURRENCY
  ? Math.max(1, parseInt(process.env.VALIDATE_CONCURRENCY, 10) || 3)
  : 4;

async function runValidationPool(candidates, worker, { isStopped = () => false } = {}) {
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < candidates.length) {
      if (isStopped()) return;
      const index = nextIndex;
      nextIndex += 1;
      await worker(candidates[index]);
    }
  }

  const workers = Array.from(
    { length: Math.min(VALIDATE_CONCURRENCY, Math.max(candidates.length, 1)) },
    () => runWorker()
  );
  await Promise.all(workers);
}

async function validateAllCandidates(candidates, date, user, fetchImpl = fetch, options = {}) {
  const stopAfter = options.stopAfter ?? candidates.length;
  const relaxSongReuse = options.relaxSongReuse === true;
  const userGenre = user.genre || "pop";
  const userDifficulty = user.difficulty || "medium";
  const history = getUserDiscoveryHistory(user.id);
  const avoidWords = new Set(history.words);
  const seenSongIds = relaxSongReuse ? new Set() : new Set(history.songIds);
  let lastError = null;

  const seenSongs = relaxSongReuse ? new Set() : new Set(history.songKeys);
  const uniqueCandidates = candidates.filter((suggestion) => {
    const key = `${String(suggestion.artist || "").toLowerCase()}|${String(suggestion.song_title || "").toLowerCase()}`;
    if (seenSongs.has(key)) return false;
    seenSongs.add(key);
    return true;
  });

  const effectiveLevel = user.cefr_level || "B1";
  // Hard genre gate: never fall back to the mixed catalog when the user picked a style.
  const genreFiltered =
    userGenre === "any"
      ? uniqueCandidates
      : uniqueCandidates.filter((s) => aiService.genresCompatible(s.genre, userGenre));
  const ranked = genreFiltered.slice().sort(
    (a, b) =>
      candidateRankScore(b, userGenre, userDifficulty, effectiveLevel) -
      candidateRankScore(a, userGenre, userDifficulty, effectiveLevel)
  );

  const partials = [];
  const usedWords = new Set();
  let resolveEarly = null;
  const earlyDone = new Promise((resolve) => { resolveEarly = resolve; });
  let stopped = false;

  const poolPromise = runValidationPool(ranked, async (suggestion) => {
    const result = await tryValidateSongCandidate(
      suggestion, user, date, avoidWords, fetchImpl, seenSongIds, {
        allowSongReuse: relaxSongReuse,
        allowOutsidePreview: relaxSongReuse,
      }
    );
    if (result.picked) {
      const key = result.picked.word.toLowerCase();
      if (!usedWords.has(key)) {
        usedWords.add(key);
        avoidWords.add(key);
        seenSongIds.add(String(result.track.id));
        partials.push(result);
        // Return the first word as soon as we have `stopAfter`, but keep
        // validating until QUEUE_BATCH_SIZE so Next Word stays instant.
        if (partials.length >= stopAfter && resolveEarly) {
          resolveEarly();
          resolveEarly = null;
        }
        if (partials.length >= QUEUE_BATCH_SIZE) {
          stopped = true;
        }
      }
    } else if (result.error) {
      lastError = result.error;
    }
    return result;
  }, {
    isStopped: () => stopped || (options.deadline != null && Date.now() >= options.deadline),
  });

  if (stopAfter < ranked.length) {
    await Promise.race([earlyDone, poolPromise]);
  } else {
    await poolPromise;
  }

  if (!partials.length) {
    await poolPromise;
    if (options.deadline != null && Date.now() >= options.deadline) {
      lastError = lastError || 'ai_timeout';
    }
    return { valid: [], sideEffects: [], lastError, candidateCount: candidates.length };
  }

  const languageName = languageNameFromCode(user.target_language || "es");
  const nativeLanguageName = languageNameFromCode(user.native_language || "en", "English");
  const glossTarget = partials.slice(0, stopAfter);
  const glosses = await glossWithCompleteness(
    glossTarget.map((p) => ({ word: p.picked.word, line: p.picked.line })),
    languageName,
    nativeLanguageName,
    {
      fast: stopAfter <= USER_DELIVER_STOP_AFTER,
      fromLang: normalizeLangCode(user.target_language || "es"),
      toLang: normalizeLangCode(user.native_language || "en"),
      requirePronunciation: stopAfter > USER_DELIVER_STOP_AFTER,
    }
  );

  const buildResults = (items, glossList) => items.map((p, i) => {
    const gloss = glossList[i] || { translation: null, part_of_speech: null, pronunciation: null };
    const wordSuggestion = {
      target_word: p.picked.word,
      translation: gloss.translation,
      part_of_speech: gloss.part_of_speech,
      pronunciation: gloss.pronunciation,
      line_translation: gloss.line_translation || null,
      gloss_v: gloss.gloss_v || 2,
      difficulty: userDifficulty,
      genre: p.genre,
    };
    const payload = buildPayload(date, wordSuggestion, p.track, p.lyricsData, p.occurrence, user.target_language || "es");
    return {
      payload,
      track: p.track,
      lyricsData: p.lyricsData,
      syncCheck: p.syncCheck,
      suggestion: p.suggestion,
      genre: p.genre,
    };
  });

  const immediateResults = buildResults(glossTarget, glosses);
  immediateResults.sort((a, b) => genreBoostScore(b.genre, userGenre) - genreBoostScore(a.genre, userGenre));

  const finishBackground = async () => {
    await poolPromise;
    const fresh = db.prepare(
      "SELECT genre, target_language FROM users WHERE id = ?"
    ).get(user.id);
    const expectedGenre = fresh?.genre || user.genre || "pop";
    const expectedLang = fresh?.target_language || user.target_language || "es";

    const extraPartials = partials.slice(glossTarget.length);
    if (!extraPartials.length) return { queued: 0 };

    const extraGlosses = await glossWithCompleteness(
      extraPartials.map((p) => ({ word: p.picked.word, line: p.picked.line })),
      languageName,
      nativeLanguageName,
      {
        fast: false,
        fromLang: normalizeLangCode(user.target_language || "es"),
        toLang: normalizeLangCode(user.native_language || "en"),
        requirePronunciation: true,
      }
    );
    const extraResults = buildResults(extraPartials, extraGlosses)
      .filter((effect) => (
        payloadMatchesUserLanguage(effect.payload, expectedLang) &&
        payloadMatchesUserGenre(effect.payload, expectedGenre)
      ));
    for (const effect of extraResults) {
      persistPayloadSideEffects(effect.payload, effect.track, effect.lyricsData, effect.syncCheck);
    }
    const uniquePayloads = filterUniquePayloads(user.id, extraResults.map((r) => r.payload));
    const inserted = wordQueue.enqueuePayloads(user.id, uniquePayloads);
    console.log(`daily word background: queued ${inserted}/${uniquePayloads.length} extra words`);
    scheduleRefill(user, fetchImpl);
    return { queued: inserted };
  };

  return {
    valid: immediateResults.map((r) => r.payload),
    sideEffects: immediateResults,
    lastError,
    candidateCount: candidates.length,
    finishBackground:
      stopAfter < Math.min(QUEUE_BATCH_SIZE, ranked.length) ? finishBackground : null,
  };
}

function ingestDiscoveryPayload(payload, words, songIds, songKeys) {
  if (!payload) return;
  if (payload.word?.text) words.add(String(payload.word.text).toLowerCase());
  if (payload.song?.id) songIds.add(String(payload.song.id));
  if (payload.song?.artist && payload.song?.title) {
    songKeys.add(
      `${String(payload.song.artist).toLowerCase()}|${String(payload.song.title).toLowerCase()}`
    );
  }
}

function getDeliveredDiscoveryHistory(userId) {
  const words = new Set();
  const songIds = new Set();
  const songKeys = new Set();
  db.prepare(`
    SELECT word_json FROM daily_words WHERE user_id = ?
  `).all(userId).forEach((row) => {
    try { ingestDiscoveryPayload(JSON.parse(row.word_json), words, songIds, songKeys); } catch { /* ignore */ }
  });
  return { words, songIds, songKeys };
}

function getUserDiscoveryHistory(userId) {
  const { words, songIds, songKeys } = getDeliveredDiscoveryHistory(userId);
  for (const item of wordQueue.listReadyItems(userId)) {
    ingestDiscoveryPayload(item.payload, words, songIds, songKeys);
  }
  return { words, songIds, songKeys };
}

/** Artists of the learner's most recent words, newest first (for discovery prompts). */
function getRecentArtists(userId, limit = 20) {
  const seen = new Set();
  const out = [];
  const rows = db.prepare(
    `SELECT word_json FROM daily_words WHERE user_id = ? ORDER BY generated_at DESC, id DESC LIMIT 60`
  ).all(userId);
  for (const row of rows) {
    let artist = null;
    try {
      artist = JSON.parse(row.word_json)?.song?.artist;
    } catch {
      continue;
    }
    const name = String(artist || "").trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

function filterUnusedSongCandidates(userId, candidates) {
  const history = getUserDiscoveryHistory(userId);
  return (candidates || []).filter((candidate) => {
    const key = `${String(candidate.artist || "").toLowerCase()}|${String(candidate.song_title || "").toLowerCase()}`;
    return !history.songKeys.has(key);
  });
}

/** True when this user still has unused curated/verified songs for their chosen genre. */
function hasUnusedSongCandidates(userId, langCode, genre) {
  const pool = getFullSongCandidatePool(langCode, genre || "pop");
  return filterUnusedSongCandidates(userId, pool).length > 0;
}

function getCuratedCandidatesForBatch(userId, langCode, genre) {
  const verified = shuffleInPlace([...aiService.getVerifiedSongCandidates(langCode, genre)]);
  const curated = aiService.getCuratedSongCandidates(langCode, genre);
  const freshVerified = filterUnusedSongCandidates(userId, verified);
  const freshCurated = filterUnusedSongCandidates(userId, curated);
  let merged = mergeCandidateLists(freshVerified, freshCurated);

  const profile = spotifyProfileService.getUserMusicProfile(userId);
  if (profile && Array.isArray(profile.top_artists) && profile.top_artists.length > 0) {
    const artistSet = new Set(profile.top_artists.map((a) => String(a).toLowerCase()));
    const spotifyFavs = [];
    const rest = [];
    for (const song of merged) {
      const songArtist = String(song.artist || '').toLowerCase();
      if (artistSet.has(songArtist)) {
        spotifyFavs.push(song);
      } else {
        rest.push(song);
      }
    }
    merged = [...shuffleInPlace(spotifyFavs), ...shuffleInPlace(rest)];
  } else {
    merged = shuffleInPlace(merged);
  }

  return merged;
}

function getFullSongCandidatePool(langCode, genre) {
  const verified = aiService.getVerifiedSongCandidates(langCode, genre);
  const all = aiService.getCuratedSongCandidates(langCode, genre);
  return shuffleInPlace(mergeCandidateLists(verified, all));
}

function filterUniquePayloads(userId, payloads) {
  const history = getUserDiscoveryHistory(userId);
  const seenWords = new Set(history.words);
  const seenSongIds = new Set(history.songIds);
  const seenSongKeys = new Set(history.songKeys);
  const unique = [];

  for (const payload of payloads || []) {
    const word = payload?.word?.text?.toLowerCase();
    if (!word) continue;
    if (seenWords.has(word)) continue;

    const songId = payload?.song?.id != null ? String(payload.song.id) : null;
    const songKey =
      payload?.song?.artist && payload?.song?.title
        ? `${String(payload.song.artist).toLowerCase()}|${String(payload.song.title).toLowerCase()}`
        : null;

    // Never enqueue two words from the same song. Next, refill, and
    // search-from-track extras all go through this filter.
    if (songId && seenSongIds.has(songId)) continue;
    if (songKey && seenSongKeys.has(songKey)) continue;

    seenWords.add(word);
    if (songId) seenSongIds.add(songId);
    if (songKey) seenSongKeys.add(songKey);
    unique.push(payload);
  }

  return unique;
}

function getAvoidWords(userId) {
  return [...getUserDiscoveryHistory(userId).words];
}

function payloadMatchesUserLanguage(payload, langCode) {
  if (!payload?.word?.text) return false;
  const expected = normalizeLangCode(langCode);
  if (payload.language_code && payload.language_code !== expected) return false;
  return wordMatchesTargetLanguage(payload.word.text, expected);
}

function payloadMatchesUserGenre(payload, userGenre) {
  const u = aiService.normalizeGenre(userGenre || "pop");
  if (u === "any") return true;
  // Honest widen after on-style exhaustion — accept only while user still has that style.
  if (payload?.style_relaxed === true) {
    const from = payload.style_relaxed_from || payload.requested_genre;
    if (!from) return true;
    return aiService.normalizeGenre(from) === u;
  }
  const stamped = payload?.preferred_genre || payload?.song?.genre;
  return aiService.genresCompatible(stamped, u);
}

function getCachedDailyWord(userId, date, langCode = "es", userGenre = "any") {
  const row = db.prepare(
    `SELECT word_json FROM daily_words
     WHERE user_id = ? AND date = ?
     ORDER BY generated_at DESC, id DESC
     LIMIT 1`
  ).get(userId, date);
  if (!row) return null;
  try {
    const payload = JSON.parse(row.word_json);
    if (!payloadMatchesUserLanguage(payload, langCode)) return null;
    if (!payloadMatchesUserGenre(payload, userGenre)) return null;
    return { ...payload, cached: true };
  } catch {
    return null;
  }
}

function stripResponseStamp(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const { card_id: _cardId, generated_at: _generatedAt, ...rest } = payload;
  return rest;
}

function stampCurrentCard(userId, payload, date = payload?.date || todayDate()) {
  if (!userId || !payload?.word?.text || !date) return payload;
  const needle = String(payload.word.text).toLowerCase().trim();
  if (!needle) return payload;
  const rows = db.prepare(`
    SELECT id, word_json, generated_at
    FROM daily_words
    WHERE user_id = ? AND date = ?
    ORDER BY generated_at DESC, id DESC
    LIMIT 50
  `).all(userId, date);
  for (const row of rows) {
    try {
      const stored = JSON.parse(row.word_json);
      if (String(stored?.word?.text || "").toLowerCase().trim() === needle) {
        return { ...payload, card_id: row.id, generated_at: row.generated_at };
      }
    } catch {
      /* ignore malformed row */
    }
  }
  return payload;
}

function saveDailyWord(userId, date, payload) {
  db.prepare(`
    INSERT INTO daily_words (user_id, date, word_json, generated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).run(userId, date, JSON.stringify(stripResponseStamp(payload)));
}

function updateStudyStats(userId) {
  try {
    const streak = computeDailyWordStreak(userId);
    const today = todayDate();
    db.prepare(`
      INSERT INTO user_stats (user_id, streak_days, total_xp, last_study_date)
      VALUES (?, ?, 10, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        streak_days = excluded.streak_days,
        last_study_date = excluded.last_study_date,
        total_xp = user_stats.total_xp + 10
    `).run(userId, streak, today);
  } catch (err) {
    console.warn(`[daily-word] study stats failed for ${userId}: ${err && err.message}`);
  }
}

function deliverPayload(userId, payload, { fromQueue = false } = {}) {
  const date = todayDate();
  const delivered = { ...payload, date, cached: false, from_queue: fromQueue };
  saveDailyWord(userId, date, delivered);
  reviewEnrollment.enrollDailyWord(userId, delivered);
  updateStudyStats(userId);
  recordEvent('word_delivered', {
    userId,
    props: { from_queue: fromQueue, lang: String(payload.language_code || '') },
  });
  return delivered;
}

function summarizeDailyWordPayload(payload, meta = {}) {
  if (!payload?.word?.text) return null;
  const song = payload.song
    ? {
        id: payload.song.id,
        title: payload.song.title,
        artist: payload.song.artist,
        cover:
          payload.song.cover ||
          payload.song.cover_medium ||
          payload.song.album?.cover_medium ||
          payload.song.album?.cover ||
          null,
      }
    : null;
  const audio = song?.id
    ? {
        preview_url: deezer.previewProxyPath(
          String(song.id),
          song.artist,
          song.title
        ),
        duration_seconds: payload.audio?.duration_seconds ?? null,
        preview_offset: payload.audio?.preview_offset ?? 30,
        preview_provider: payload.audio?.preview_provider ?? null,
      }
    : null;
  return {
    id: meta.id ?? null,
    date: payload.date,
    discovered_at: meta.generated_at ?? null,
    word: {
      text: payload.word.text,
      translation: payload.word.translation || null,
      pronunciation: payload.word.pronunciation || null,
      part_of_speech: payload.word.part_of_speech || null,
    },
    // Top-level aliases so clients always get title + phrase even if they
    // only read flat fields.
    title: song?.title || null,
    phrase: (payload.lyric?.snippet || "").trim() || null,
    lyric: payload.lyric
      ? {
          snippet: payload.lyric.snippet || "",
          timestamp: payload.lyric.timestamp || "",
          timestamp_ms: payload.lyric.timestamp_ms ?? null,
          line_end_ms: payload.lyric.line_end_ms ?? null,
          char_start: payload.lyric.char_start ?? 0,
          char_end: payload.lyric.char_end ?? 0,
          in_preview: payload.lyric.in_preview ?? null,
        }
      : null,
    song,
    audio,
  };
}

function uniqueRecentSummaries(items) {
  const seen = new Set();
  const out = [];
  for (const item of items || []) {
    const key = String(item?.word?.text || "").toLowerCase().trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** Enrichment overwrites the existing card instead of inserting a second shelf row. */
function updateOrInsertDailyWord(userId, date, payload) {
  const needle = String(payload?.word?.text || "").toLowerCase().trim();
  if (needle) {
    const rows = db.prepare(
      `SELECT id, word_json FROM daily_words WHERE user_id = ? ORDER BY generated_at DESC, id DESC LIMIT 80`
    ).all(userId);
    for (const row of rows) {
      try {
        const existing = JSON.parse(row.word_json);
        if (String(existing?.word?.text || "").toLowerCase().trim() === needle) {
          db.prepare("UPDATE daily_words SET word_json = ? WHERE id = ?").run(
            JSON.stringify(stripResponseStamp(payload)),
            row.id
          );
          return;
        }
      } catch {
        /* next row */
      }
    }
  }
  saveDailyWord(userId, date, payload);
}

function getRecentDailyWords(userId, days = 7) {
  const dayWindow = Math.max(1, Math.min(parseInt(days, 10) || 7, 30));
  const maxEntries = 50;
  const rows = db.prepare(`
    SELECT id, date, word_json, generated_at
    FROM daily_words
    WHERE user_id = ?
      AND date >= date('now', ?)
    ORDER BY generated_at DESC
    LIMIT ?
  `).all(userId, `-${dayWindow - 1} days`, maxEntries);

  const summarized = rows
    .map((row) => {
      try {
        return summarizeDailyWordPayload(JSON.parse(row.word_json), {
          id: row.id,
          generated_at: row.generated_at,
        });
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return uniqueRecentSummaries(summarized);
}

function getDailyWordEntryById(userId, entryId) {
  const id = parseInt(entryId, 10);
  if (!Number.isFinite(id) || id <= 0) return null;
  const row = db.prepare(`
    SELECT id, word_json, generated_at
    FROM daily_words
    WHERE user_id = ? AND id = ?
  `).get(userId, id);
  if (!row) return null;
  try {
    return summarizeDailyWordPayload(JSON.parse(row.word_json), {
      id: row.id,
      generated_at: row.generated_at,
    });
  } catch {
    return null;
  }
}

function computeDailyWordStreak(userId, now = new Date()) {
  const dates = db.prepare(`
    SELECT DISTINCT date FROM daily_words WHERE user_id = ? ORDER BY date DESC
  `).all(userId).map((row) => row.date);

  if (!dates.length) return 0;

  const dateSet = new Set(dates);
  let cursor = todayDate(now);
  if (!dateSet.has(cursor)) {
    cursor = shiftUtcDate(cursor, -1);
  }

  let streak = 0;
  while (dateSet.has(cursor)) {
    streak += 1;
    cursor = shiftUtcDate(cursor, -1);
  }

  return streak;
}

function getDailyWordStats(userId) {
  const today = todayDate();
  const totalWords = db.prepare(
    "SELECT COUNT(*) as count FROM daily_words WHERE user_id = ?"
  ).get(userId).count;
  const todayWords = db.prepare(
    "SELECT COUNT(*) as count FROM daily_words WHERE user_id = ? AND date = ?"
  ).get(userId, today).count;

  return {
    streak_days: computeDailyWordStreak(userId),
    total_words: totalWords,
    // Soft progress target only — users may request unlimited new words.
    daily_goal: 10,
    today_words: todayWords,
    today_goal_met: todayWords >= 1,
  };
}

function assertForceCooldown(userId) {
  const row = db.prepare(
    "SELECT generated_at FROM daily_words WHERE user_id = ? ORDER BY generated_at DESC LIMIT 1"
  ).get(userId);
  if (!row?.generated_at) return;
  const elapsed = Date.now() - new Date(row.generated_at + "Z").getTime();
  if (elapsed < FORCE_COOLDOWN_MS) {
    const waitSec = Math.ceil((FORCE_COOLDOWN_MS - elapsed) / 1000);
    const err = new Error("cooldown_active");
    err.code = "cooldown_active";
    err.retryAfterSec = waitSec;
    throw err;
  }
}

const CHART_ATTEMPT_LIMIT = 36;

const UNTEACHABLE_REASONS = new Set([
  "lyric_outside_preview",
  "lyrics_not_found",
  "no_suitable_word",
  "lyrics_validation_failed",
  "lyrics_wrong_language",
]);

function songPickKey(artist, title) {
  return `${String(artist || "").trim().toLowerCase()}|${String(title || "").trim().toLowerCase()}`;
}

function rememberUnteachableSong(artist, title, reason) {
  if (!UNTEACHABLE_REASONS.has(reason)) return;
  const key = songPickKey(artist, title);
  if (!key || key === "|") return;
  db.prepare(`
    INSERT INTO song_pick_rejects (song_key, reason, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(song_key) DO UPDATE SET
      reason = excluded.reason,
      updated_at = CURRENT_TIMESTAMP
  `).run(key, reason);
}

function rejectUnteachable(suggestion, reason) {
  rememberUnteachableSong(suggestion?.artist, suggestion?.song_title, reason);
  return { error: reason };
}

function rejectedSongKeys() {
  return new Set(db.prepare("SELECT song_key FROM song_pick_rejects").all().map((row) => row.song_key));
}

/** Current iTunes charts for this language and style, skipping songs already taught or impossible to teach. */
async function fetchChartCandidates(user, fetchImpl = fetch) {
  const langCode = normalizeLangCode(user.target_language || "es");
  const genre = user.genre || "pop";
  try {
    const chart = await deezer.fetchItunesChartSongs(langCode, genre, fetchImpl);
    const rejected = rejectedSongKeys();
    const unused = (candidates) => filterUnusedSongCandidates(user.id, candidates)
      .filter((candidate) => !rejected.has(songPickKey(candidate.artist, candidate.song_title)));
    let pool = unused(chart);
    let source = "charts";
    if (!pool.length) {
      const albums = await deezer.fetchItunesAlbumTracks(langCode, genre, fetchImpl);
      pool = unused(albums);
      source = "albums";
      if (albums.length) {
        console.log(
          `daily word: song charts for ${langCode}/${genre} are used up — ${pool.length} tracks left on genre albums`
        );
      }
    }
    const fresh = pool.slice(0, CHART_ATTEMPT_LIMIT);
    if (fresh.length && source === "charts") {
      console.log(
        `daily word: ${fresh.length} unused chart songs for ${langCode}/${genre} (${chart.length} on the charts)`
      );
    }
    return fresh;
  } catch (err) {
    console.warn(`daily word: chart lookup failed (${err.message || err})`);
    return [];
  }
}

async function fetchAiCandidates(user, fetchImpl = fetch) {
  const langCode = normalizeLangCode(user.target_language || "es");
  const genre = user.genre || "pop";
  const languageName = languageNameFromCode(langCode);
  const difficulty = user.difficulty || "medium";
  const history = getUserDiscoveryHistory(user.id);
  const avoidSongs = [...history.songKeys];
  const avoidArtists = getRecentArtists(user.id);

  const profile = spotifyProfileService.getUserMusicProfile(user.id);
  const spotifyTopArtists = profile?.top_artists || [];

  try {
    const aiResult = await aiService.generateDailyWordSongs({
      languageName,
      languageCode: langCode,
      genre,
      difficulty,
      avoidSongs,
      avoidArtists,
      spotifyTopArtists,
    });
    const list = Array.isArray(aiResult) ? aiResult : [aiResult];
    // Hard filter: never feed already-used songs into validation while unused remain.
    return filterUnusedSongCandidates(user.id, list);
  } catch (err) {
    if (err.code === "ai_rate_limit") throw err;
    const chart = await fetchChartCandidates(user, fetchImpl);
    const curated = getCuratedCandidatesForBatch(user.id, langCode, genre);
    const merged = mergeCandidateLists(chart, curated).slice(0, 8);
    console.warn(
      `daily word: AI song pick failed (${err.code || err.message}), using ${chart.length} chart songs and ${curated.length} curated hits`
    );
    return merged;
  }
}

function mergeCandidateLists(primary, secondary) {
  const seen = new Set();
  const merged = [];
  for (const item of [...primary, ...secondary]) {
    const key = `${String(item.artist || "").toLowerCase()}|${String(item.song_title || "").toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

async function generateValidatedBatch(user, fetchImpl = fetch, options = {}) {
  const date = todayDate();
  const langCode = normalizeLangCode(user.target_language || "es");
  const genre = user.genre || "pop";
  const stopAfter = options.stopAfter ?? QUEUE_BATCH_SIZE;

  const runOnce = async (relaxSongReuse) => {
    let merged = [];

    if (relaxSongReuse) {
      const userWaiting = stopAfter <= USER_DELIVER_STOP_AFTER;
      merged = getFullSongCandidatePool(langCode, genre).slice(0, userWaiting ? 6 : 16);
      console.log(`daily word batch: retrying ${merged.length} candidates allowing new words from known songs`);
    } else {
      const userWaiting = stopAfter <= USER_DELIVER_STOP_AFTER;
      const curated = getCuratedCandidatesForBatch(user.id, langCode, genre).slice(
        0,
        userWaiting ? 12 : 15
      );

      if (userWaiting && curated.length) {
        const curatedResult = await validateAllCandidates(curated, date, user, fetchImpl, {
          ...options,
          tryCuratedFirst: false,
          stopAfter,
          relaxSongReuse,
        });
        if (curatedResult.valid.length) {
          return curatedResult;
        }
      }

      // Famous-list misses and model timeouts were leaving Next with nothing.
      // The live chart is the next pool, and it does not wait on the model.
      if (userWaiting) {
        const chart = await fetchChartCandidates(user, fetchImpl);
        if (chart.length) {
          const chartResult = await validateAllCandidates(chart, date, user, fetchImpl, {
            ...options,
            tryCuratedFirst: false,
            stopAfter,
            relaxSongReuse,
          });
          if (chartResult.valid.length) return chartResult;
        }
      }

      const aiPromise = fetchAiCandidates(user, fetchImpl).catch((err) => {
        if (err.code === "ai_rate_limit") throw err;
        console.warn(`daily word: AI song pick failed (${err.code || err.message})`);
        return [];
      });

      let candidates = [];
      try {
        candidates = await aiPromise;
      } catch (err) {
        if (err.code === "ai_rate_limit") throw err;
        if (!curated.length) {
          return { valid: [], sideEffects: [], lastError: err.code || err.message || "generation_failed" };
        }
      }

      // User-facing cold path: curated already failed above — validate AI picks next.
      // Background refill still prefers curated-first for throughput.
      const chart = userWaiting ? [] : await fetchChartCandidates(user, fetchImpl);
      merged = userWaiting
        ? mergeCandidateLists(candidates, [])
        : mergeCandidateLists(mergeCandidateLists(chart, curated), candidates);
      if (userWaiting && !merged.length && curated.length) {
        merged = curated;
      }
    }

    if (!merged.length) {
      return { valid: [], sideEffects: [], lastError: "invalid_ai_daily_word_response" };
    }

    return validateAllCandidates(merged, date, user, fetchImpl, {
      ...options,
      tryCuratedFirst: false,
      stopAfter,
      relaxSongReuse,
    });
  };

  // Strict unused pass first. When the caller already opted into reuse
  // (empty catalog, or unused titles all mapped to known Deezer ids), skip
  // AI song-pick — live Next was waiting 12–50s on dead unused rounds.
  if (options.allowSongReuse === true) {
    console.log(
      `daily word batch: reusing known songs for ${langCode}/${genre} without unused AI pass`
    );
    const reused = await runOnce(true);
    return { ...reused, songReused: reused.valid.length > 0 };
  }

  const result = await runOnce(false);
  if (result.valid.length) return result;

  console.warn(
    `daily word batch: no valid new songs this round for ${langCode}/${genre} (${result.lastError}) — not reusing songs`
  );
  return result;
}

async function persistBatchSideEffects(sideEffects) {
  for (const effect of sideEffects) {
    persistPayloadSideEffects(effect.payload, effect.track, effect.lyricsData, effect.syncCheck);
  }
}

async function deliverFromBatch(user, batch, fetchImpl, { fromQueue = false, preferenceEpoch = null } = {}) {
  const fresh = db.prepare(
    "SELECT genre, target_language FROM users WHERE id = ?"
  ).get(user.id);
  const expectedGenre = fresh?.genre || user.genre || "pop";
  const expectedLang = fresh?.target_language || user.target_language || "es";
  if (
    preferenceEpoch != null &&
    preferenceEpoch !== currentPreferenceEpoch(user.id)
  ) {
    const err = new Error("daily_word_stale_preferences");
    err.code = "stale_preferences";
    throw err;
  }

  // batch.valid is an array of payloads (see validateAllCandidates).
  const matching = (batch.valid || []).filter((payload) => (
    payloadMatchesUserLanguage(payload, expectedLang) &&
    payloadMatchesUserGenre(payload, expectedGenre)
  ));
  if (!matching.length) {
    const err = new Error("daily_word_stale_preferences");
    err.code = "stale_preferences";
    throw err;
  }

  await persistBatchSideEffects(
    (batch.sideEffects || []).filter((effect) =>
      matching.some((payload) => payload === effect.payload)
    )
  );
  const [first, ...rest] = matching;
  if (rest.length) {
    const uniqueRest = filterUniquePayloads(user.id, rest);
    const inserted = wordQueue.enqueuePayloads(user.id, uniqueRest);
    if (uniqueRest.length < rest.length) {
      console.log(`daily word batch: skipped ${rest.length - uniqueRest.length} duplicate queued words`);
    }
    console.log(`daily word batch: delivered 1, queued ${inserted}/${uniqueRest.length} (${matching.length}/${batch.candidateCount} validated)`);
  } else {
    console.log(`daily word batch: delivered 1 (${matching.length}/${batch.candidateCount} validated)`);
  }
  const delivered = deliverPayload(user.id, first, { fromQueue });
  // One song, one word: the queue is stocked with other unused songs by
  // finishBackground / refill. Never enqueue another word from a seen track.
  if (batch.finishBackground) {
    setImmediate(() => {
      batch.finishBackground().catch((err) => {
        console.warn(`daily word background failed for ${user.id}:`, err.message || err);
      }).finally(() => scheduleRefill(user, fetchImpl));
    });
  } else {
    scheduleRefill(user, fetchImpl);
  }
  return delivered;
}

function withUserBatchLock(userId, fn) {
  abortRefill(userId);
  const epoch = currentPreferenceEpoch(userId);
  const current = batchGenerationWaiters.get(userId);
  if (current && current.epoch === epoch) return current.promise;

  const start = () => {
    const again = batchGenerationWaiters.get(userId);
    if (again && again.epoch === epoch) return again.promise;
    const promise = (async () => {
      batchGenerationInProgress.add(userId);
      try {
        return await fn();
      } finally {
        batchGenerationInProgress.delete(userId);
        const slot = batchGenerationWaiters.get(userId);
        if (slot && slot.promise === promise) batchGenerationWaiters.delete(userId);
      }
    })();
    batchGenerationWaiters.set(userId, { epoch, promise });
    return promise;
  };

  if (!current) return start();
  return current.promise.then(start, start);
}

function markStyleRelaxed(batch, fromGenre) {
  const from = aiService.normalizeGenre(fromGenre || "pop");
  if (from === "any") return batch;
  const valid = (batch.valid || []).map((payload) => ({
    ...payload,
    style_relaxed: true,
    style_relaxed_from: from,
    requested_genre: from,
  }));
  const sideEffects = (batch.sideEffects || []).map((effect) => ({
    ...effect,
    payload: effect.payload
      ? {
          ...effect.payload,
          style_relaxed: true,
          style_relaxed_from: from,
          requested_genre: from,
        }
      : effect.payload,
  }));
  return { ...batch, valid, sideEffects };
}

async function generateAndDeliverBatch(user, fetchImpl = fetch, { maxAttempts = 2, maxMs = 75000 } = {}) {
  return withUserBatchLock(user.id, async () => {
    const started = Date.now();
    const deadline = started + maxMs;
    let lastError = "unknown";
    let onStyleError = null;
    const preferenceEpoch = currentPreferenceEpoch(user.id);
    const requestedGenre = aiService.normalizeGenre(user.genre || "pop");

    for (let attempt = 0; attempt < maxAttempts && Date.now() < deadline; attempt++) {
      if (preferenceEpoch !== currentPreferenceEpoch(user.id)) {
        const err = new Error("daily_word_stale_preferences");
        err.code = "stale_preferences";
        throw err;
      }
      const batch = await generateValidatedBatch(user, fetchImpl, {
        stopAfter: USER_DELIVER_STOP_AFTER,
        deadline,
      });
      if (batch.valid.length) {
        console.log(`daily word batch: first valid in ${Date.now() - started}ms (attempt ${attempt + 1})`);
        return deliverFromBatch(user, batch, fetchImpl, { preferenceEpoch });
      }
      lastError = batch.lastError || "unknown";
      console.warn(
        `daily word batch attempt ${attempt + 1}/${maxAttempts}: 0/${batch.candidateCount || 5} passed (${lastError})`
      );
      if (lastError === "song_already_used" || lastError === "ai_timeout") {
        onStyleError = lastError;
        break;
      }
    }

    // On-style pool failed — one honest widen to mixed catalog (UI shows style_relaxed).
    // Never reuse a song the learner already saw.
    if (requestedGenre !== "any" && Date.now() < deadline) {
      if (preferenceEpoch !== currentPreferenceEpoch(user.id)) {
        const err = new Error("daily_word_stale_preferences");
        err.code = "stale_preferences";
        throw err;
      }
      console.log(
        `daily word batch: on-style exhausted for ${requestedGenre} — widening to any (honest match)`
      );
      const widenedUser = { ...user, genre: "any" };
      const wideBatch = await generateValidatedBatch(widenedUser, fetchImpl, {
        stopAfter: USER_DELIVER_STOP_AFTER,
        deadline,
      });
      if (wideBatch.valid.length) {
        const marked = markStyleRelaxed(wideBatch, requestedGenre);
        return deliverFromBatch(user, marked, fetchImpl, { preferenceEpoch });
      }
      lastError = wideBatch.lastError || lastError;
    }

    // The unused catalog is gone and a new-song pick did not land. Tell the
    // learner to change style or search, instead of a generic AI failure.
    if (onStyleError === "song_already_used") {
      lastError = "song_already_used";
    }

    const err = new Error("daily_word_generation_failed");
    err.code = lastError;
    throw err;
  });
}

function markSongRepeated(batch) {
  const stamp = (payload) => (payload ? { ...payload, song_repeated: true } : payload);
  return {
    ...batch,
    valid: (batch.valid || []).map(stamp),
    sideEffects: (batch.sideEffects || []).map((effect) => ({ ...effect, payload: stamp(effect.payload) })),
  };
}

async function refillQueue(user, fetchImpl = fetch) {
  if (batchGenerationInProgress.has(user.id)) return;

  const abort = new AbortController();
  refillAbortControllers.set(user.id, abort);

  try {
    let emptyRounds = 0;
    while (
      !abort.signal.aborted &&
      !batchGenerationInProgress.has(user.id) &&
      wordQueue.countReady(user.id) < wordQueue.QUEUE_MAX &&
      emptyRounds < REFILL_BATCH_ROUNDS
    ) {
      const needed = wordQueue.QUEUE_MAX - wordQueue.countReady(user.id);
      const batch = await generateValidatedBatch(user, fetchImpl, {
        stopAfter: needed,
        deadline: Date.now() + REFILL_ROUND_MAX_MS,
      });
      if (abort.signal.aborted || batchGenerationInProgress.has(user.id)) break;

      if (!batch.valid.length) {
        emptyRounds += 1;
        console.warn(
          `queue refill round ${emptyRounds}/${REFILL_BATCH_ROUNDS}: 0/${batch.candidateCount || 5} valid (${batch.lastError})`
        );
        if (batch.lastError === "song_already_used") break;
        if (
          emptyRounds >= 2
          && (batch.lastError === "ai_timeout" || batch.lastError === "invalid_ai_daily_word_response")
        ) {
          break;
        }
        continue;
      }

      emptyRounds = 0;
      await persistBatchSideEffects(batch.sideEffects);
      const uniqueValid = filterUniquePayloads(user.id, batch.valid);
      const inserted = wordQueue.enqueuePayloads(user.id, uniqueValid);
      const ready = wordQueue.countReady(user.id);
      console.log(`queue refill: +${inserted} (${uniqueValid.length}/${batch.valid.length} validated) ready=${ready}/${wordQueue.QUEUE_MAX}`);
      if (batch.finishBackground) {
        await batch.finishBackground();
      }
      if (!inserted) break;
    }

    if (
      wordQueue.countReady(user.id) === 0 &&
      emptyRounds >= REFILL_BATCH_ROUNDS &&
      !batchGenerationInProgress.has(user.id)
    ) {
      const err = new Error("queue_refill_failed");
      err.code = "generation_failed";
      throw err;
    }
  } finally {
    refillAbortControllers.delete(user.id);
  }
}

function scheduleRefill(user, fetchImpl = fetch) {
  if (process.env.NODE_ENV === "test") return;
  setImmediate(async () => {
    if (wordQueue.countReady(user.id) >= wordQueue.QUEUE_MAX) return;
    try {
      await refillQueue(user, fetchImpl);
    } catch (err) {
      console.warn(`queue refill failed for ${user.id}:`, err.message || err);
    }
    backfillQueueMetadata(user).catch((err) => {
      console.warn(`queue metadata backfill failed for ${user.id}:`, err.message || err);
    });
  });
}

function purgeQueueWrongLanguage(userId, langCode) {
  const expected = normalizeLangCode(langCode);
  for (const item of wordQueue.listReadyItems(userId)) {
    if (!payloadMatchesUserLanguage(item.payload, expected)) {
      wordQueue.discard(item.id);
    }
  }
}

function purgeQueueWrongGenre(userId, userGenre) {
  const expected = aiService.normalizeGenre(userGenre || "pop");
  if (expected === "any") return;
  for (const item of wordQueue.listReadyItems(userId)) {
    if (!payloadMatchesUserGenre(item.payload, expected)) {
      wordQueue.discard(item.id);
    }
  }
}

function discardRepeatedQueueItems(userId) {
  const history = getDeliveredDiscoveryHistory(userId);
  for (const item of wordQueue.listReadyItems(userId)) {
    const payload = item.payload || {};
    const word = String(payload.word?.text || "").toLowerCase();
    const songId = payload.song?.id != null ? String(payload.song.id) : null;
    const songKey =
      payload.song?.artist && payload.song?.title
        ? `${String(payload.song.artist).toLowerCase()}|${String(payload.song.title).toLowerCase()}`
        : null;
    const repeatedWord = word && history.words.has(word);
    const repeatedSong =
      (songId && history.songIds.has(songId)) || (songKey && history.songKeys.has(songKey));
    if (repeatedWord || repeatedSong) wordQueue.discard(item.id);
  }
}

/**
 * FIFO, except never serve a song the learner already saw (including the
 * last delivered card). If every queued item is a repeat, return null so
 * Next generates a new unused song instead of looping the same track.
 */
function pickNextQueueItem(userId, lastSongId) {
  const items = wordQueue.listReadyItems(userId);
  if (!items.length) return null;
  const history = getDeliveredDiscoveryHistory(userId);
  const unused = items.filter((item) => {
    const word = String(item.payload?.word?.text || "").toLowerCase();
    if (word && history.words.has(word)) return false;
    const id = item.payload?.song?.id != null ? String(item.payload.song.id) : null;
    const key =
      item.payload?.song?.artist && item.payload?.song?.title
        ? `${String(item.payload.song.artist).toLowerCase()}|${String(item.payload.song.title).toLowerCase()}`
        : null;
    if (lastSongId && id === lastSongId) return false;
    if (id && history.songIds.has(id)) return false;
    if (key && history.songKeys.has(key)) return false;
    return true;
  });
  if (!unused.length) return null;
  return unused.find((item) => cardPresentationReady(item.payload?.word)) || unused[0];
}

function previewFromQueuePayload(payload) {
  if (!payload?.word?.text) return null;
  const rawArtist = payload.song?.artist;
  const artistName =
    typeof rawArtist === "object" && rawArtist !== null
      ? rawArtist.name || null
      : rawArtist || null;
  return {
    word: String(payload.word.text).trim(),
    song_title: payload.song?.title ? String(payload.song.title).trim() : null,
    song_artist: artistName ? String(artistName).trim() : null,
  };
}

/**
 * Same card Next will open. The oldest queue row can be a gloss the card
 * skips; advertising that row makes the reminder name a word that is never saved.
 */
function queueStatusForClient(userId) {
  const status = wordQueue.getQueueStatus(userId);
  const last = getLastDeliveredPayload(userId);
  const lastSongId = last?.song?.id != null ? String(last.song.id) : null;
  const item = pickNextQueueItem(userId, lastSongId);
  status.next_preview = previewFromQueuePayload(item?.payload);
  return status;
}

async function consumeNextDailyWord(user, fetchImpl = fetch) {
  const langCode = normalizeLangCode(user.target_language || "es");
  const userGenre = user.genre || "pop";
  purgeQueueWrongLanguage(user.id, langCode);
  purgeQueueWrongGenre(user.id, userGenre);
  discardRepeatedQueueItems(user.id);
  const maxSkips = wordQueue.QUEUE_MAX + 5;
  const lastSongId = (() => {
    const last = getLastDeliveredPayload(user.id);
    return last?.song?.id != null ? String(last.song.id) : null;
  })();

  for (let i = 0; i < maxSkips; i++) {
    const item = pickNextQueueItem(user.id, lastSongId);
    if (!item) return null;

    if (!payloadMatchesUserLanguage(item.payload, langCode)) {
      console.warn(`daily word skip: wrong language for "${item.payload.word?.text}" (want ${langCode})`);
      wordQueue.discard(item.id);
      continue;
    }

    if (!payloadMatchesUserGenre(item.payload, userGenre)) {
      console.warn(
        `daily word skip: wrong genre for "${item.payload.song?.title}" (want ${userGenre}, got ${item.payload.song?.genre || item.payload.preferred_genre || "untagged"})`
      );
      wordQueue.discard(item.id);
      continue;
    }

    const queued = item.payload;
    const history = getDeliveredDiscoveryHistory(user.id);
    const word = String(queued.word?.text || "").toLowerCase();
    if (word && history.words.has(word)) {
      console.warn(`daily word skip: duplicate queued word "${queued.word?.text}"`);
      wordQueue.discard(item.id);
      continue;
    }

    const songId = queued.song?.id != null ? String(queued.song.id) : null;
    const songKey =
      queued.song?.artist && queued.song?.title
        ? `${String(queued.song.artist).toLowerCase()}|${String(queued.song.title).toLowerCase()}`
        : null;
    if (
      (songId && history.songIds.has(songId)) ||
      (songKey && history.songKeys.has(songKey))
    ) {
      console.warn(
        `daily word skip: duplicate queued song "${queued.song?.artist} — ${queued.song?.title}"`
      );
      wordQueue.discard(item.id);
      continue;
    }

    wordQueue.consumeById(item.id);
    const delivered = deliverPayload(user.id, queued, { fromQueue: true });
    scheduleRefill(user, fetchImpl);
    return delivered;
  }

  return null;
}

async function generateNextDailyWord(user, fetchImpl = fetch) {
  const instant = await consumeNextDailyWord(user, fetchImpl);
  if (instant) return enrichIfNeeded(instant, user);
  return enrichIfNeeded(await generateAndDeliverBatch(user, fetchImpl), user);
}

function hydratePayloadAudio(payload) {
  if (!payload?.song?.id) return payload;
  if (!payload.audio) payload.audio = {};
  const provider =
    payload.audio.preview_provider
    || (deezer.isItunesTrackId?.(payload.song.id) ? "itunes" : "deezer");
  payload.audio.preview_provider = provider;
  payload.audio.preview_offset = previewOffset(
    payload.audio.duration_seconds || 0,
    provider
  );
  payload.audio.preview_end = payload.audio.preview_offset + 30;
  payload.audio.preview_url = deezer.previewProxyPath(
    String(payload.song.id),
    payload.song.artist,
    payload.song.title
  );
  return payload;
}

function translationNeedsFix(word) {
  if (!word?.text) return false;
  const translation = String(word.translation || "").trim();
  return !translation || translation.toLowerCase() === word.text.toLowerCase();
}

/** Blocking path only — missing gloss or obvious idiom calque. */
function glossNeedsQualityCheck(word) {
  if (!word?.text) return false;
  if (translationNeedsFix(word)) return true;
  return aiService.translationLooksSuspicious(word.text, word.translation);
}

function wordMetaNeedsEnrichment(word) {
  return glossNeedsQualityCheck(word);
}

function shouldBackgroundPolish(word) {
  return Boolean(word?.text)
    && (Number(word.gloss_v || 0) < 2 || !cardPresentationReady(word))
    && !wordMetaNeedsEnrichment(word);
}

/** Translation is usable and IPA is present — safe to show on web and Android. */
function cardPresentationReady(word) {
  if (!word?.text || glossNeedsQualityCheck(word)) return false;
  return Boolean(String(word.pronunciation || "").trim());
}

async function dictionaryOnlyGlosses(items, fromLang, toLang) {
  return Promise.all(items.map(async (item) => {
    const fb = fromLang && toLang
      ? await aiService.dictionaryGlossFallback(item.word, fromLang, toLang, fetch, item.line)
      : null;
    return {
      translation: fb || null,
      part_of_speech: null,
      pronunciation: null,
      gloss_v: fb ? 2 : 1,
    };
  }));
}

async function glossWithCompleteness(items, languageName, nativeLanguageName, {
  fast = false,
  fromLang = null,
  toLang = null,
  requirePronunciation = false,
} = {}) {
  if (!items?.length) return [];

  const seeded = items.map((item) => {
    const cached = fromLang && toLang
      ? cachedGlossFor(item.word, fromLang, toLang, item.line)
      : null;
    const table = fromLang && toLang
      ? aiService.commonGlossLookupDetailed(item.word, fromLang, toLang, item.line)
      : null;
    const tableOk = table?.translation
      && !aiService.translationLooksSuspicious(item.word, table.translation, item.line);
    const translation = tableOk ? table.translation : cached?.translation || null;
    const trusted = tableOk
      ? aiService.isTrustedGlossSource(table.source)
      : Boolean(cached?.trusted);
    return {
      translation,
      part_of_speech: cached?.part_of_speech || null,
      pronunciation: cached?.pronunciation
        || ipaLookup.lookupOfflineIpa(item.word, fromLang)
        || null,
      gloss_v: translation && trusted ? 2 : 1,
    };
  });
  const cacheComplete = seeded.every((g) => (
    g.translation && (!requirePronunciation || g.pronunciation)
  ));
  if (cacheComplete) return seeded;

  let glosses;
  try {
    glosses = await aiService.glossDailyWords(items, languageName, {
      fast,
      nativeLanguageName,
      refine: false,
      fromLang,
      toLang,
      requirePronunciation,
    });
  } catch (err) {
    console.warn(`daily word gloss failed (${err.status || err.code || err.message}) — dictionary fallback`);
    return seeded.every((g) => g.translation)
      ? seeded
      : dictionaryOnlyGlosses(items, fromLang, toLang);
  }

  const needsRefine = items.some((item, i) => (
    translationNeedsFix({ text: item.word, translation: glosses[i]?.translation })
    || aiService.translationLooksSuspicious(item.word, glosses[i]?.translation, item.line)
  ));
  if (needsRefine) {
    try {
      glosses = await aiService.refineGlosses(
        items,
        glosses,
        languageName,
        nativeLanguageName,
        { fast }
      );
    } catch (err) {
      console.warn(`daily word refine failed (${err.status || err.code || err.message}) — keep current glosses`);
    }
    // After refine, still rescue with dictionary if needed.
    if (fromLang && toLang) {
      glosses = await Promise.all(glosses.map(async (g, i) => {
        const item = items[i];
        if (g?.translation
          && !aiService.translationLooksSuspicious(item.word, g.translation, item.line)) {
          return g;
        }
        const fb = await aiService.dictionaryGlossFallback(
          item.word,
          fromLang,
          toLang,
          fetch,
          item.line
        );
        if (!fb) return { ...(g || {}), translation: null };
        return aiService.sanitizeGloss(item.word, {
          translation: fb,
          part_of_speech: g?.part_of_speech,
          pronunciation: g?.pronunciation,
        }, item.line);
      }));
    }
  }

  // Never escalate to the slow (60s NIM) path on user-facing requests — background
  // polish fills gaps after we return. Slow escalate previously caused 20–30s Next Word.
  return glosses.map((g, i) => {
    const seed = seeded[i] || {};
    const merged = {
      ...g,
      pronunciation: g?.pronunciation || seed.pronunciation || null,
      part_of_speech: g?.part_of_speech || seed.part_of_speech || null,
      translation: g?.translation || seed.translation || null,
    };
    const healthy = Boolean(merged.translation)
      && !aiService.translationLooksSuspicious(items[i].word, merged.translation, items[i].line);
    if (healthy) {
      rememberAcceptedGloss(items[i].word, fromLang, toLang, merged.translation, "ai", {
        pronunciation: merged.pronunciation,
        part_of_speech: merged.part_of_speech,
      });
    }
    return { ...merged, gloss_v: healthy ? 2 : 1 };
  });
}

/** Persist a gloss every provider agreed on so it survives the next 429 storm. */
function rememberAcceptedGloss(word, fromLang, toLang, translation, source, extra = {}) {
  if (!fromLang || !toLang || !translation) return;
  try {
    aiService.rememberGloss(word, fromLang, toLang, translation, source, extra);
  } catch (err) {
    console.warn(`gloss cache write failed: ${err.message || err}`);
  }
}

/**
 * Cache sources whose glosses may ship without another AI check. Legacy
 * "table" / "backfill" rows predate provenance and may hold stem-derived
 * noun/verb mix-ups, so they are served but re-polished.
 */
const TRUSTED_CACHE_SOURCES = new Set(["ai", "curated", "dictionary"]);

function cachedGlossFor(text, fromLang, toLang, line) {
  try {
    const hit = glossCache.getGlossWithSource(text, fromLang, toLang);
    if (hit?.translation && !aiService.translationLooksSuspicious(text, hit.translation, line)) {
      return {
        translation: hit.translation,
        trusted: TRUSTED_CACHE_SOURCES.has(String(hit.source || "")),
        pronunciation: hit.pronunciation || null,
        part_of_speech: hit.part_of_speech || null,
      };
    }
  } catch (err) {
    console.warn(`gloss cache read failed: ${err.message || err}`);
  }
  return null;
}

/** Instant — attach cached IPA/POS without calling the models. */
function attachCachedWordMeta(payload, user) {
  const text = payload?.word?.text;
  if (!text || !user) return payload;
  const fromLang = normalizeLangCode(user.target_language || "es");
  const toLang = normalizeLangCode(user.native_language || "en");
  const cached = cachedGlossFor(text, fromLang, toLang, payload?.lyric?.snippet);
  const word = { ...payload.word };
  let changed = false;
  if (cached) {
    if (translationNeedsFix(word) && cached.translation) {
      word.translation = cached.translation;
      word.gloss_v = Math.max(Number(word.gloss_v || 0), cached.trusted ? 2 : 1);
      changed = true;
    }
    if (!String(word.pronunciation || "").trim() && cached.pronunciation) {
      word.pronunciation = cached.pronunciation;
      changed = true;
    }
    if (!String(word.part_of_speech || "").trim() && cached.part_of_speech) {
      word.part_of_speech = cached.part_of_speech;
      changed = true;
    }
  }
  if (!String(word.pronunciation || "").trim()) {
    const offline = ipaLookup.lookupOfflineIpa(text, fromLang);
    if (offline) {
      word.pronunciation = offline;
      changed = true;
    }
  }
  return changed ? { ...payload, word } : payload;
}

function applyCuratedGloss(payload, user) {
  const text = payload?.word?.text;
  if (!text || !user) return payload;
  const fromLang = normalizeLangCode(user.target_language || "es");
  const toLang = normalizeLangCode(user.native_language || "en");
  const line = payload?.lyric?.snippet;
  const current = String(payload.word.translation || "").trim();
  const hit = aiService.commonGlossLookupDetailed(text, fromLang, toLang, line);
  const tableHit = hit?.translation || null;
  if (tableHit && !aiService.translationLooksSuspicious(text, tableHit, line)) {
    if (aiService.isTrustedGlossSource(hit.source)) {
      // Curated / lyric-sense entries override whatever we had.
      rememberAcceptedGloss(text, fromLang, toLang, tableHit, "curated");
      if (current && current.toLowerCase() === tableHit.toLowerCase()) {
        const bumped = Number(payload.word.gloss_v || 0) >= 2
          ? payload
          : { ...payload, word: { ...payload.word, gloss_v: 2 } };
        return attachCachedWordMeta(bumped, user);
      }
      return attachCachedWordMeta({
        ...payload,
        word: { ...payload.word, translation: tableHit, gloss_v: 2 },
      }, user);
    }
    // Bulk-dictionary / stem hits are provisional: only fill a blank, never
    // replace an existing gloss, and leave gloss_v < 2 so polish re-checks it.
    if (translationNeedsFix(payload.word)) {
      return attachCachedWordMeta({
        ...payload,
        word: { ...payload.word, translation: tableHit, gloss_v: 1 },
      }, user);
    }
    return attachCachedWordMeta(payload, user);
  }
  // No table hit: a thin word can still be rescued synchronously from the
  // persistent cache (glosses other users already received).
  const cached = cachedGlossFor(text, fromLang, toLang, line);
  if (!cached) return payload;
  return attachCachedWordMeta({
    ...payload,
    word: {
      ...payload.word,
      translation: payload.word.translation || cached.translation,
      gloss_v: wordMetaNeedsEnrichment(payload.word) && cached.trusted
        ? 2
        : (payload.word.gloss_v || (cached.trusted ? 2 : 1)),
    },
  }, user);
}

async function enrichPayloadWordMeta(payload, user) {
  const text = payload?.word?.text;
  const line = payload?.lyric?.snippet;
  if (!text) return payload;

  const curated = applyCuratedGloss(payload, user);
  if (curated.word.translation !== payload.word.translation) return curated;
  if (!wordMetaNeedsEnrichment(payload.word)) return attachCachedWordMeta(payload, user);

  const fromLang = normalizeLangCode(user.target_language || "es");
  const toLang = normalizeLangCode(user.native_language || "en");
  const started = Date.now();

  try {
    // Request path: table + dictionary only. Muse timeouts were adding 6–14s
    // to every Next word even when the queue already had the payload.
    const hit = aiService.commonGlossLookupDetailed(text, fromLang, toLang, line);
    const tableHit = hit?.translation || null;
    if (tableHit && !aiService.translationLooksSuspicious(text, tableHit, line)) {
      const trusted = aiService.isTrustedGlossSource(hit.source);
      if (trusted) rememberAcceptedGloss(text, fromLang, toLang, tableHit, "curated");
      console.log(`daily word enrich gloss: ${text} in ${Date.now() - started}ms (${hit.source})`);
      return attachCachedWordMeta({
        ...payload,
        word: { ...payload.word, translation: tableHit, gloss_v: trusted ? 2 : 1 },
      }, user);
    }
    const fb = await aiService.dictionaryGlossFallback(text, fromLang, toLang, fetch, line);
    if (fb && !aiService.translationLooksSuspicious(text, fb, line)) {
      rememberAcceptedGloss(text, fromLang, toLang, fb, "dictionary");
      console.log(`daily word enrich gloss: ${text} in ${Date.now() - started}ms (dictionary)`);
      return attachCachedWordMeta({
        ...payload,
        word: { ...payload.word, translation: fb, gloss_v: 2 },
      }, user);
    }
    return attachCachedWordMeta(payload, user);
  } catch (err) {
    console.warn(`daily word enrich gloss failed in ${Date.now() - started}ms: ${err.message || err}`);
    return payload;
  }
}

function scheduleBackgroundGlossPolish(user, payload) {
  if (process.env.NODE_ENV === "test" || !user?.id || !payload?.word?.text) return;
  setImmediate(() => {
    (async () => {
      try {
        const text = payload.word.text;
        const line = payload.lyric?.snippet || null;
        const translation = payload.word.translation;
        // Verified complete cards (meaning + IPA) need no further AI call.
        // Missing phonetics still go to the model — table hits used to skip
        // this path and leave Android/web without IPA.
        if (
          translation
          && Number(payload.word.gloss_v || 0) >= 2
          && cardPresentationReady(payload.word)
          && !translationNeedsFix(payload.word)
          && !aiService.translationLooksSuspicious(text, translation, line)
        ) {
          return;
        }

        const languageName = languageNameFromCode(user.target_language || "es");
        const nativeLanguageName = languageNameFromCode(user.native_language || "en", "English");
        const item = [{ word: text, line }];
        if (!item[0].line) return;
        const glosses = await aiService.glossDailyWords(item, languageName, {
          fast: true,
          nativeLanguageName,
          refine: true,
          fromLang: normalizeLangCode(user.target_language || "es"),
          toLang: normalizeLangCode(user.native_language || "en"),
        });
        const gloss = glosses[0];
        if (!gloss?.translation) return;
        if (aiService.translationLooksSuspicious(text, gloss.translation, line)) return;
        const enriched = {
          ...payload,
          word: {
            ...payload.word,
            translation: gloss.translation,
            part_of_speech: gloss.part_of_speech ?? payload.word.part_of_speech,
            pronunciation: gloss.pronunciation ?? payload.word.pronunciation,
            gloss_v: 2,
          },
        };
        updateOrInsertDailyWord(user.id, enriched.date || todayDate(), enriched);
        rememberAcceptedGloss(
          text,
          normalizeLangCode(user.target_language || "es"),
          normalizeLangCode(user.native_language || "en"),
          gloss.translation,
          "ai",
          {
            pronunciation: gloss.pronunciation,
            part_of_speech: gloss.part_of_speech,
          }
        );
        console.log(`daily word background gloss polish: ${text}`);
      } catch (err) {
        console.warn(`background gloss polish failed: ${err.message || err}`);
      }
    })();
  });
}

async function polishQueuedPayload(payload, user) {
  let enriched = attachCachedWordMeta(applyCuratedGloss(payload, user), user);
  if (cardPresentationReady(enriched.word)) return enriched;
  const text = enriched.word?.text;
  const line = enriched.lyric?.snippet || null;
  if (!text || !line) return enriched;
  try {
    const languageName = languageNameFromCode(user.target_language || "es");
    const nativeLanguageName = languageNameFromCode(user.native_language || "en", "English");
    const glosses = await aiService.glossDailyWords(
      [{ word: text, line }],
      languageName,
      {
        fast: true,
        nativeLanguageName,
        refine: true,
        requirePronunciation: true,
        fromLang: normalizeLangCode(user.target_language || "es"),
        toLang: normalizeLangCode(user.native_language || "en"),
      }
    );
    const gloss = glosses[0];
    if (!gloss?.translation) return enriched;
    if (aiService.translationLooksSuspicious(text, gloss.translation, line)) return enriched;
    enriched = {
      ...enriched,
      word: {
        ...enriched.word,
        translation: gloss.translation,
        part_of_speech: gloss.part_of_speech ?? enriched.word.part_of_speech,
        pronunciation: gloss.pronunciation ?? enriched.word.pronunciation,
        gloss_v: 2,
      },
    };
    rememberAcceptedGloss(
      text,
      normalizeLangCode(user.target_language || "es"),
      normalizeLangCode(user.native_language || "en"),
      gloss.translation,
      "ai",
      {
        pronunciation: gloss.pronunciation,
        part_of_speech: gloss.part_of_speech,
      }
    );
  } catch (err) {
    console.warn(`queue gloss polish failed: ${err.message || err}`);
  }
  return enriched;
}

async function backfillQueueMetadata(user, { allowInTest = false } = {}) {
  if (process.env.NODE_ENV === "test" && !allowInTest) return { updated: 0 };
  const items = wordQueue.listReadyItems(user.id);
  let updated = 0;
  for (const item of items) {
    const enriched = await polishQueuedPayload(item.payload, user);
    if (JSON.stringify(enriched) !== JSON.stringify(item.payload)) {
      wordQueue.updatePayload(item.id, enriched);
      updated += 1;
    }
  }
  if (updated > 0) {
    console.log(`queue metadata backfill: updated ${updated} queued words for ${user.id}`);
  }
  return { updated };
}

async function enrichIfNeeded(payload, user) {
  const hydrated = attachCachedWordMeta(
    applyCuratedGloss(hydratePayloadAudio(payload), user),
    user
  );
  const stamp = (card) => stampCurrentCard(user?.id, card, card?.date || todayDate());
  if (process.env.NODE_ENV === "test") return stamp(hydrated);

  // Queued / cached words with a usable gloss must return immediately.
  // IPA is attached from cache above so Next stays instant.
  if (!wordMetaNeedsEnrichment(hydrated.word)) {
    if (shouldBackgroundPolish(hydrated.word)) {
      scheduleBackgroundGlossPolish(user, hydrated);
    }
    return stamp(hydrated);
  }

  const enriched = attachCachedWordMeta(await enrichPayloadWordMeta(hydrated, user), user);
  const w = enriched.word || {};
  const prev = hydrated.word || {};
  const changed = w.translation !== prev.translation
    || w.pronunciation !== prev.pronunciation
    || w.part_of_speech !== prev.part_of_speech
    || w.gloss_v !== prev.gloss_v;
  if (changed && user?.id) {
    updateOrInsertDailyWord(user.id, enriched.date || todayDate(), enriched);
  }
  // If still thin after fast enrich, polish in background — do not block the user.
  if (wordMetaNeedsEnrichment(enriched.word) || shouldBackgroundPolish(enriched.word)) {
    scheduleBackgroundGlossPolish(user, enriched);
  }
  return stamp(enriched);
}

/**
 * Queue more words from an already-validated song. Since v1.9.1 this is a
 * last-resort fallback only (see queueSameSongFallback): a new word should
 * normally come with a new song.
 */
async function queueExtraWordsFromValidatedSong(user, {
  firstWord,
  track,
  lyricsData,
  syncCheck,
  genre,
  date,
  fetchImpl = fetch,
  persist = true,
  refill = true,
  maxWords = QUEUE_BATCH_SIZE - 1,
}) {
  const langCode = normalizeLangCode(user.target_language || "es");
  const avoid = new Set(getUserDiscoveryHistory(user.id).words);
  if (firstWord) avoid.add(String(firstWord).toLowerCase());

  const extras = [];
  const plain = plainFromLyricsData(lyricsData);
  const pickOpts = { songTitle: track.title || "", artist: artistName(track.artist) };
  const duration = track.duration;
  const provider =
    track.provider === "itunes" || deezer.isItunesTrackId?.(track.id) ? "itunes" : "deezer";

  // Preview-window lines first so "Hear it" can actually play the lyric from
  // the 30s clip; top up from the rest of the song only if the clip runs dry.
  const previewPlain = validation
    .parseLrc(lyricsData.syncedLyrics)
    .filter((line) => isTimestampInPreview(line.time, duration, provider))
    .map((line) => line.text)
    .join("\n");
  const sources = previewPlain.trim() ? [previewPlain, plain] : [plain];
  for (const source of sources) {
    while (extras.length < maxWords) {
      const picked = pickWordFromLyricsHeuristic(
        source,
        user.difficulty || "medium",
        avoid,
        langCode,
        pickOpts
      );
      if (!picked) break;
      avoid.add(picked.word.toLowerCase());
      const occurrence = findWordOccurrence(picked.word, lyricsData.syncedLyrics, plain, {
        duration,
        provider,
      });
      if (!occurrence) continue;
      extras.push({ picked, occurrence });
    }
  }
  if (!extras.length) {
    if (refill) scheduleRefill(user, fetchImpl);
    return 0;
  }

  const toLang = normalizeLangCode(user.native_language || "en");
  const glosses = extras.map((item) => {
    const hit = aiService.commonGlossLookupDetailed(
      item.picked.word,
      langCode,
      toLang,
      item.picked.line
    );
    const cached = cachedGlossFor(item.picked.word, langCode, toLang, item.picked.line);
    const translation = hit?.translation || cached?.translation || null;
    return {
      translation,
      part_of_speech: cached?.part_of_speech || null,
      pronunciation: cached?.pronunciation || null,
      // Only curated / lyric-sense hits are verified; dict/stem hits are
      // provisional so background polish re-glosses them with the AI.
      gloss_v: translation && (aiService.isTrustedGlossSource(hit?.source) || cached?.trusted) ? 2 : 1,
    };
  });

  const payloads = extras.map((item, i) => {
    const gloss = glosses[i] || {};
    const wordSuggestion = {
      target_word: item.picked.word,
      translation: gloss.translation,
      part_of_speech: gloss.part_of_speech,
      pronunciation: gloss.pronunciation,
      line_translation: gloss.line_translation || null,
      gloss_v: gloss.gloss_v || 2,
      difficulty: user.difficulty || "medium",
      genre,
    };
    const payload = buildPayload(
      date,
      wordSuggestion,
      track,
      lyricsData,
      item.occurrence,
      user.target_language || "es"
    );
    payload.allow_same_song = true;
    // Lets the UI be honest: "another word from this song while we look for a new one".
    payload.same_song_fallback = true;
    if (persist) persistPayloadSideEffects(payload, track, lyricsData, syncCheck);
    return attachCachedWordMeta(payload, user);
  });

  const inserted = wordQueue.enqueuePayloads(user.id, filterUniquePayloads(user.id, payloads));
  if (inserted) {
    console.log(`daily word same-song fallback: queued ${inserted} extra words from ${track.title}`);
  }
  if (refill) scheduleRefill(user, fetchImpl);
  return inserted;
}

/** Most recent delivered daily-word payload for a user (any date). */
function getLastDeliveredPayload(userId) {
  const row = db.prepare(
    `SELECT word_json FROM daily_words
     WHERE user_id = ?
     ORDER BY generated_at DESC, id DESC
     LIMIT 1`
  ).get(userId);
  if (!row) return null;
  try {
    return JSON.parse(row.word_json);
  } catch {
    return null;
  }
}

/**
 * Last resort when the catalog + AI could not produce a single new song:
 * re-open the lyrics of the learner's most recent song and queue a few more
 * words from it, flagged `same_song_fallback` so the card can say so.
 * Returns the number of words queued (0 when nothing usable is cached).
 */
async function queueSameSongFallback(user, fetchImpl = fetch, { maxWords = 2 } = {}) {
  const last = getLastDeliveredPayload(user.id);
  const songId = last?.song?.id != null ? String(last.song.id) : null;
  if (!songId) return 0;
  const langCode = normalizeLangCode(user.target_language || "es");
  if (last.language_code && normalizeLangCode(last.language_code) !== langCode) return 0;

  const cached = validation.getCachedSong(songId);
  const snapshot = db.prepare(
    "SELECT synced_lyrics, plain_lyrics FROM song_lyrics_snapshot WHERE song_id = ?"
  ).get(songId);
  const syncedLyrics = snapshot?.synced_lyrics || cached?.lyrics?.syncedLyrics || null;
  if (!syncedLyrics) return 0;
  const lyricsData = {
    syncedLyrics,
    plainLyrics: snapshot?.plain_lyrics || cached?.lyrics?.plainLyrics || null,
  };
  const t = cached?.track || {};
  const artistName = typeof t.artist === "string" ? t.artist : (t.artist?.name || last.song.artist || "");
  const track = {
    id: songId,
    title: t.title || last.song.title || "",
    artist: { name: artistName },
    preview: t.preview || last.audio?.preview_url || null,
    duration: t.duration || last.audio?.duration_seconds || 0,
    provider: t.provider || last.audio?.preview_provider,
    // coverFromDeezerTrack reads album.cover_medium; song_cache stores a flat cover url.
    album: t.album || (t.cover || last.song?.cover ? { cover_medium: t.cover || last.song.cover } : undefined),
  };
  try {
    return await queueExtraWordsFromValidatedSong(user, {
      firstWord: last.word?.text,
      track,
      lyricsData,
      syncCheck: null,
      genre: last.song?.genre || last.preferred_genre || user.genre,
      date: todayDate(),
      fetchImpl,
      persist: false,
      refill: false,
      maxWords,
    });
  } catch (err) {
    console.warn(`daily word same-song fallback failed: ${err.message || err}`);
    return 0;
  }
}

async function generateDailyWordFromTrack(user, trackId, fetchImpl = fetch) {
  const date = todayDate();
  const id = String(trackId || "").trim();
  if (!id) {
    const err = new Error("track_required");
    err.code = "track_required";
    throw err;
  }

  let track;
  try {
    track = await deezer.fetchTrack(id, fetchImpl);
  } catch (err) {
    const wrapped = new Error(err.code || err.message || "deezer_not_found");
    wrapped.code = err.code || "deezer_not_found";
    throw wrapped;
  }
  if (!track) {
    const err = new Error("deezer_not_found");
    err.code = "deezer_not_found";
    throw err;
  }

  const suggestion = {
    artist: track.artist?.name || "",
    song_title: track.title || "",
    genre: user.genre || "pop",
  };
  const history = getDeliveredDiscoveryHistory(user.id);
  const avoidWords = getUserDiscoveryHistory(user.id).words;
  const songKey = `${String(track.artist?.name || "").toLowerCase()}|${String(track.title || "").toLowerCase()}`;
  if (history.songIds.has(String(track.id)) || (songKey !== "|" && history.songKeys.has(songKey))) {
    const err = new Error("song_already_used");
    err.code = "song_already_used";
    throw err;
  }
  const result = await tryValidateSongCandidate(
    suggestion,
    user,
    date,
    avoidWords,
    fetchImpl,
    new Set(history.songIds),
    { allowSongReuse: false, allowOutsidePreview: true, knownTrack: track }
  );
  if (!result.picked) {
    const err = new Error(result.error || "generation_failed");
    err.code = result.error || "generation_failed";
    if (result.detectedLanguage) err.detectedLanguage = result.detectedLanguage;
    throw err;
  }

  const languageName = languageNameFromCode(user.target_language || "es");
  const nativeLanguageName = languageNameFromCode(user.native_language || "en", "English");
  const glosses = await glossWithCompleteness(
    [{ word: result.picked.word, line: result.picked.line }],
    languageName,
    nativeLanguageName,
    {
      fast: true,
      fromLang: normalizeLangCode(user.target_language || "es"),
      toLang: normalizeLangCode(user.native_language || "en"),
      requirePronunciation: true,
    }
  );
  const gloss = glosses[0] || {};
  const wordSuggestion = {
    target_word: result.picked.word,
    translation: gloss.translation,
    part_of_speech: gloss.part_of_speech,
    pronunciation: gloss.pronunciation,
    line_translation: gloss.line_translation || null,
    gloss_v: gloss.gloss_v || 2,
    difficulty: user.difficulty || "medium",
    genre: result.genre,
  };
  const payload = buildPayload(
    date,
    wordSuggestion,
    result.track,
    result.lyricsData,
    result.occurrence,
    user.target_language || "es"
  );
  persistPayloadSideEffects(payload, result.track, result.lyricsData, result.syncCheck);
  const delivered = deliverPayload(user.id, payload);
  // The learner chose this song for one word; the next card should be a new
  // song, so stock the queue from the catalog instead of the same lyrics.
  scheduleRefill(user, fetchImpl);
  return enrichIfNeeded(delivered, user);
}

async function generateDailyWord(user, { force = false, fetchImpl = fetch } = {}) {
  const date = todayDate();

  if (!force) {
    purgeQueueWrongLanguage(user.id, user.target_language || "es");
    purgeQueueWrongGenre(user.id, user.genre || "pop");
    const cached = getCachedDailyWord(
      user.id,
      date,
      user.target_language || "es",
      user.genre || "pop"
    );
    if (cached) {
      scheduleRefill(user, fetchImpl);
      return enrichIfNeeded(cached, user);
    }
  }

  const instant = await consumeNextDailyWord(user, fetchImpl);
  if (instant) return enrichIfNeeded(instant, user);

  if (force) assertForceCooldown(user.id);

  return enrichIfNeeded(await generateAndDeliverBatch(user, fetchImpl), user);
}

/** Shelf cards that are sounds ("Ooowww") are not vocabulary. */
function dropVocalizationCards(isVocal) {
  if (typeof isVocal !== "function") return { removed: 0 };
  let removed = 0;
  const tables = ["daily_words", "user_word_queue"];
  const tx = db.transaction(() => {
    for (const table of tables) {
      const exists = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
      ).get(table);
      if (!exists) continue;
      const rows = db.prepare(`SELECT id, word_json FROM ${table}`).all();
      const del = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
      for (const row of rows) {
        let text = "";
        let line = "";
        try {
          const payload = JSON.parse(row.word_json);
          text = payload?.word?.text || "";
          line = payload?.lyric?.snippet || "";
        } catch {
          continue;
        }
        if (!isVocal(text, line)) continue;
        del.run(row.id);
        removed += 1;
      }
    }
  });
  tx();
  return { removed };
}

/** Shelf and queue cards whose word is not in the learner's language. */
function dropWrongLanguageCards() {
  let removed = 0;
  const tables = ["daily_words", "user_word_queue"];
  const tx = db.transaction(() => {
    for (const table of tables) {
      const exists = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
      ).get(table);
      if (!exists) continue;
      const rows = db.prepare(`SELECT id, word_json FROM ${table}`).all();
      const del = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
      for (const row of rows) {
        let text = "";
        let lang = "";
        try {
          const payload = JSON.parse(row.word_json);
          text = payload?.word?.text || "";
          lang = payload?.language_code || "";
        } catch {
          continue;
        }
        if (!text || !lang) continue;
        if (wordMatchesTargetLanguage(text, lang)) continue;
        del.run(row.id);
        removed += 1;
      }
    }
  });
  tx();
  return { removed };
}

module.exports = {
  todayDate,
  isVocalization,
  isBandNameToken,
  dropVocalizationCards,
  dropWrongLanguageCards,
  formatTimestamp,
  previewOffset,
  previewWindow,
  isTimestampInPreview,
  findWordOccurrence,
  fetchLyrics,
  searchDeezerTrack,
  buildPayload,
  pickWordFromLyricsHeuristic,
  pickWordsFromText,
  tryValidateSongCandidate,
  tryValidateSuggestion,
  validateAllCandidates,
  getCachedDailyWord,
  saveDailyWord,
  stampCurrentCard,
  stripResponseStamp,
  updateOrInsertDailyWord,
  uniqueRecentSummaries,
  deliverPayload,
  summarizeDailyWordPayload,
  getRecentDailyWords,
  getDailyWordEntryById,
  computeDailyWordStreak,
  getDailyWordStats,
  fetchAiCandidates,
  fetchChartCandidates,
  rememberUnteachableSong,
  songPickKey,
  generateValidatedBatch,
  refillQueue,
  consumeNextDailyWord,
  generateNextDailyWord,
  generateAndDeliverBatch,
  generateDailyWord,
  generateDailyWordFromTrack,
  queueExtraWordsFromValidatedSong,
  queueSameSongFallback,
  pickNextQueueItem,
  queueStatusForClient,
  getRecentArtists,
  hydratePayloadAudio,
  enrichPayloadWordMeta,
  enrichIfNeeded,
  attachCachedWordMeta,
  cardPresentationReady,
  shouldBackgroundPolish,
  polishQueuedPayload,
  translationNeedsFix,
  glossNeedsQualityCheck,
  wordMetaNeedsEnrichment,
  backfillQueueMetadata,
  glossWithCompleteness,
  getUserDiscoveryHistory,
  filterUniquePayloads,
  filterUnusedSongCandidates,
  hasUnusedSongCandidates,
  getFullSongCandidatePool,
  getCuratedCandidatesForBatch,
  purgeQueueWrongLanguage,
  purgeQueueWrongGenre,
  payloadMatchesUserLanguage,
  payloadMatchesUserGenre,
  abortRefill,
  bumpPreferenceEpoch,
  withUserBatchLock,
  VALIDATE_CONCURRENCY,
};
