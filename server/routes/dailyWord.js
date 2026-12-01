const express = require("express");
const router = express.Router();
const db = require("../db");
const auth = require("../auth");
const dailyWordService = require("../services/dailyWordService");
const { dailyWordLimiter } = require("../middleware/security");
const ttsService = require("../services/ttsService");
const { recordEvent } = require("../services/usageEvents");

function loadUser(userId) {
  return db.prepare(
    "SELECT id, email, cefr_level, native_language, target_language, genre, difficulty, voice_gender FROM users WHERE id = ?"
  ).get(userId);
}

function bearerToken(req) {
  const header = req.headers?.authorization || req.headers?.Authorization || "";
  const match = /^Bearer\s+(\S+)/i.exec(String(header).trim());
  return match ? match[1] : "";
}

/**
 * Guests get no account (female preview). A bearer token, or req.user from
 * optional auth, selects the saved voice_gender. The `voice` query is only a
 * client cache key and must not override the account.
 */
function resolvePronounceUser(req) {
  if (req.user?.id) {
    return { user: loadUser(req.user.id) || null };
  }
  const token = bearerToken(req);
  if (!token) return { user: null };
  try {
    const payload = auth.verifyAccessToken(token);
    if (!payload?.id) return { user: null };
    return { user: loadUser(payload.id) || null };
  } catch {
    return { unauthorized: true };
  }
}

async function handleDailyWord(req, res, force) {
  const started = Date.now();
  console.log(`${req.method} /api/daily-word${force ? "/new" : ""} - user: ${req.user.id}, force=${force}`);
  try {
    const user = loadUser(req.user.id);
    if (!user) return res.sendStatus(404);

    const payload = await dailyWordService.generateDailyWord(user, { force });
    console.log(`${req.method} /api/daily-word${force ? "/new" : ""} - success in ${Date.now() - started}ms: ${payload.word.text}${payload.from_queue ? " (queue)" : ""}`);
    res.json({ ...payload, queue: dailyWordService.queueStatusForClient(user.id) });
    ttsService.preCachePronunciation(payload.word.text, user.target_language, user.voice_gender || 'female').catch(() => {});
  } catch (err) {
    console.error(`${req.method} /api/daily-word${force ? "/new" : ""} - failed in ${Date.now() - started}ms:`, err.code || err.message);
    const reason = err.code || err.message;
    res.status(reason === "cooldown_active" ? 429 : 503).json({
      error: "daily_word_unavailable",
      reason,
      retryAfterSec: err.retryAfterSec || null,
      queue: dailyWordService.queueStatusForClient(req.user.id),
    });
  }
}

router.get("/saved/:id", (req, res) => {
  const entry = dailyWordService.getDailyWordEntryById(req.user.id, req.params.id);
  if (!entry) {
    return res.status(404).json({ error: "not_found" });
  }
  res.json({ entry });
});

router.get("/recent", (req, res) => {
  const days = req.query.days || 7;
  const recent = dailyWordService.getRecentDailyWords(req.user.id, days);
  res.json({ recent });
});

router.get("/queue-status", (req, res) => {
  res.json(dailyWordService.queueStatusForClient(req.user.id));
});

router.post("/next", dailyWordLimiter, async (req, res) => {
  const started = Date.now();
  console.log(`POST /api/daily-word/next - user: ${req.user.id}`);
  try {
    const user = loadUser(req.user.id);
    if (!user) return res.sendStatus(404);

    const payload = await dailyWordService.generateNextDailyWord(user);

    console.log(`POST /api/daily-word/next - success in ${Date.now() - started}ms: ${payload.word.text}${payload.from_queue ? " (queue)" : ""}`);
    res.json({ ...payload, queue: dailyWordService.queueStatusForClient(user.id) });
    ttsService.preCachePronunciation(payload.word.text, user.target_language, user.voice_gender || 'female').catch(() => {});
  } catch (err) {
    console.error(`POST /api/daily-word/next - failed in ${Date.now() - started}ms:`, err.code || err.message);
    const reason = err.code || err.message;
    res.status(reason === "cooldown_active" ? 429 : 503).json({
      error: "daily_word_unavailable",
      reason,
      retryAfterSec: err.retryAfterSec || null,
      queue: dailyWordService.queueStatusForClient(req.user.id),
    });
  }
});

router.post("/from-track", dailyWordLimiter, async (req, res) => {
  const started = Date.now();
  const trackId = req.body?.trackId || req.body?.track_id || req.query.trackId;
  console.log(`POST /api/daily-word/from-track - user: ${req.user.id} track=${trackId}`);
  let user = null;
  try {
    user = loadUser(req.user.id);
    if (!user) return res.sendStatus(404);
    const payload = await dailyWordService.generateDailyWordFromTrack(user, trackId);
    console.log(`POST /api/daily-word/from-track - success in ${Date.now() - started}ms: ${payload.word.text}`);
    res.json({ ...payload, queue: dailyWordService.queueStatusForClient(user.id), from_search: true });
    ttsService.preCachePronunciation(payload.word.text, user.target_language, user.voice_gender || 'female').catch(() => {});
  } catch (err) {
    console.error(`POST /api/daily-word/from-track - failed in ${Date.now() - started}ms:`, err.code || err.message);
    const reason = err.code || err.message;
    res.status(reason === "track_required" ? 400 : 503).json({
      error: "daily_word_unavailable",
      reason,
      detected_language: err.detectedLanguage || null,
      target_language: user?.target_language || null,
      queue: dailyWordService.queueStatusForClient(req.user.id),
    });
  }
});

router.get("/", dailyWordLimiter, (req, res) => handleDailyWord(req, res, false));
router.post("/new", dailyWordLimiter, (req, res) => handleDailyWord(req, res, true));

router.get("/pronounce", async (req, res) => {
  const { word, lang } = req.query;
  if (!word || !word.trim() || word.length > 100) {
    return res.status(400).json({ error: "word required" });
  }

  const resolved = resolvePronounceUser(req);
  if (resolved.unauthorized) {
    return res.sendStatus(401);
  }
  const user = resolved.user;
  const langCode = (lang && ttsService.SUPPORTED_LANGUAGES.includes(lang.toString().trim()))
    ? lang.toString().trim()
    : (user?.target_language || "es");
  if (!ttsService.SUPPORTED_LANGUAGES.includes(langCode)) {
    return res.status(404).json({ error: "unsupported_language" });
  }

  try {
    const audioBuffer = await ttsService.getPronunciationForWord(
      word.trim(),
      langCode,
      user?.voice_gender || 'female'
    );
    const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", buf.length.toString());
    // The clip depends on the account's voice_gender, which is not in the URL.
    res.setHeader("Cache-Control", "private, no-store");
    if (user?.id) recordEvent('word_heard', { userId: user.id, req });
    res.send(buf);
  } catch (err) {
    console.error("GET /api/daily-word/pronounce error:", err.stack || err.message);
    if (err.code === "unsupported_language") {
      return res.status(404).json({ error: "unsupported_language" });
    }
    res.status(500).json({ error: "pronunciation_failed" });
  }
});

module.exports = router;
