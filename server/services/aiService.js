const { OpenAI } = require('openai');
const { difficultyRubric, normalizeDifficulty } = require('../constants/difficulty');
require('dotenv').config();

const openai = new OpenAI({
  apiKey: process.env.NVIDIA_NIM_API_KEY || process.env.NVIDIA_API_KEY || process.env.OPENAI_API_KEY || 'missing-nim-key',
  baseURL: process.env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1',
  timeout: 60000, maxRetries: 0,
});

// Short-timeout NIM client for user-facing gloss / next-word (avoid 20–60s stalls).
const openaiFast = new OpenAI({
  apiKey: process.env.NVIDIA_NIM_API_KEY || process.env.NVIDIA_API_KEY || process.env.OPENAI_API_KEY || 'missing-nim-key',
  baseURL: process.env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1',
  timeout: parseInt(process.env.NIM_FAST_TIMEOUT_MS || '10000', 10),
  maxRetries: 0,
});

const openrouter = process.env.OPENROUTER_API_KEY
  ? new OpenAI({
    apiKey: process.env.OPENROUTER_API_KEY,
    baseURL: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    // Free-tier OR models can hang; fail fast so NIM/other fallbacks stay snappy.
    timeout: parseInt(process.env.OPENROUTER_TIMEOUT_MS || '15000', 10),
    maxRetries: 0,
    defaultHeaders: {
      'HTTP-Referer': process.env.OPENROUTER_REFERER || 'https://harmonix.app',
      'X-Title': process.env.OPENROUTER_APP_NAME || 'Harmonix',
    },
  })
  : null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const modelsEnv = process.env.NVIDIA_NIM_MODELS || process.env.NVIDIA_NIM_MODEL;
const AVAILABLE_MODELS = modelsEnv
  ? modelsEnv.split(',').map(m => m.trim()).filter(Boolean)
  : [
      // 14 Oct 2026: GLM-5.3 and Flash timed out on the live key. Lightning
      // answered a gloss in 305ms, so it is first. GLM stays as a later backup.
      'nvidia/nemotron-3.5-lightning-30b-a3b',
      'z-ai/glm-5.3',
      'z-ai/glm-5.3-flash',
    ];

const OPENROUTER_MODELS = (process.env.OPENROUTER_MODELS
  || 'nvidia/nemotron-3-super-120b-a12b:free')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

const FAST_MODELS = AVAILABLE_MODELS;

const NIM_COOLDOWN_MS = parseInt(process.env.NIM_RATE_LIMIT_COOLDOWN_MS || '300000', 10);
/** 403/410 mean the key or model is dead — retrying every 5 min just stalls Next. */
const NIM_AUTH_COOLDOWN_MS = parseInt(process.env.NIM_AUTH_COOLDOWN_MS || '1800000', 10);
let nimRateLimitedUntil = 0;

function isNimInCooldown() {
  return Date.now() < nimRateLimitedUntil;
}

function markNimRateLimited(reason = 'rate_limit') {
  const ms = (reason === 'auth' || reason === 'gone') ? NIM_AUTH_COOLDOWN_MS : NIM_COOLDOWN_MS;
  nimRateLimitedUntil = Math.max(nimRateLimitedUntil, Date.now() + ms);
  console.warn(`NVIDIA ${reason} — skipping NIM for ${Math.round(ms / 1000)}s`);
}

// OpenRouter :free models share a tiny per-key quota. Once they 429, every
// further call for the next couple of minutes is a guaranteed 429 (observed live:
// 200+ in a row), so open the circuit and let dictionary/table fallbacks answer.
const OPENROUTER_COOLDOWN_MS = parseInt(process.env.OPENROUTER_RATE_LIMIT_COOLDOWN_MS || '120000', 10);
let openrouterRateLimitedUntil = 0;

function isOpenrouterInCooldown() {
  return Date.now() < openrouterRateLimitedUntil;
}

function markOpenrouterRateLimited() {
  if (isOpenrouterInCooldown()) return;
  openrouterRateLimitedUntil = Date.now() + OPENROUTER_COOLDOWN_MS;
  console.warn(`OpenRouter rate-limited — skipping it for ${Math.round(OPENROUTER_COOLDOWN_MS / 1000)}s`);
}

function providerCooldowns() {
  return { nvidia: isNimInCooldown(), openrouter: isOpenrouterInCooldown() };
}

function __setProviderCooldownsForTest({ nvidiaUntil = 0, openrouterUntil = 0 } = {}) {
  nimRateLimitedUntil = nvidiaUntil;
  openrouterRateLimitedUntil = openrouterUntil;
}

function isRateLimitError(err) {
  return err && (err.status === 429 || String(err.message || '').includes('429'));
}

function isNimAuthError(err) {
  return err && (
    err.status === 401
    || err.status === 403
    || /api key expired|unauthorized|403 status code|authorization failed/i.test(String(err.message || ''))
  );
}

function isNimGoneError(err) {
  return err && (
    err.status === 410
    || /end of life|no longer available/i.test(String(err.message || ''))
  );
}

function isNimUnavailableError(err) {
  return isRateLimitError(err) || isNimAuthError(err) || isNimGoneError(err);
}

function isRetryableError(err) {
  return isRateLimitError(err)
    || err?.status === 404
    || err?.status === 410
    || (err?.status >= 500 && err?.status < 600);
}

function buildModelAttempts(primaryModel, { fast = false } = {}) {
  const nimClient = fast ? openaiFast : openai;
  const nimChain = fast
    ? [...new Set([primaryModel, ...FAST_MODELS])]
    : [primaryModel, ...AVAILABLE_MODELS.filter((m) => m !== primaryModel)];

  const attempts = [];
  const skipNim = isNimInCooldown();
  const useOpenrouter = Boolean(openrouter) && !isOpenrouterInCooldown();

  // Fast path follows the NIM list, Lightning first. OpenRouter is next if NIM fails.
  if (fast) {
    if (!skipNim) {
      for (const model of nimChain) {
        attempts.push({ client: nimClient, provider: 'nvidia', model });
      }
    }
    if (useOpenrouter) {
      for (const model of OPENROUTER_MODELS) {
        attempts.push({ client: openrouter, provider: 'openrouter', model });
      }
    }
    // Both providers cooling down → return no attempts so the caller fails in
    // microseconds and the dictionary/table path answers instead of a 429 storm.
    return attempts;
  }

  const nimPrimary = nimChain[0];
  if (nimPrimary && !skipNim) {
    attempts.push({ client: nimClient, provider: 'nvidia', model: nimPrimary });
  }

  if (useOpenrouter) {
    for (const model of OPENROUTER_MODELS) {
      attempts.push({ client: openrouter, provider: 'openrouter', model });
    }
  }

  if (!skipNim) {
    for (const model of nimChain.slice(1)) {
      attempts.push({ client: nimClient, provider: 'nvidia', model });
    }
  } else if (!useOpenrouter) {
    // Background work with everything cooling down: still try the NIM chain
    // (one call each) rather than giving up on the batch entirely.
    for (const model of nimChain.slice(1)) {
      attempts.push({ client: nimClient, provider: 'nvidia', model });
    }
  }

  return attempts;
}

async function tryChatCompletion(params, { fast = false, label = 'ChatCompletion' } = {}) {
  const primaryModel = params.model || (fast ? FAST_MODELS[0] : AVAILABLE_MODELS[0]);
  const attempts = buildModelAttempts(primaryModel, { fast });
  let lastErr = null;

  for (const { client, provider, model } of attempts) {
    if (provider === 'nvidia' && isNimInCooldown()) continue;
    if (provider === 'openrouter' && isOpenrouterInCooldown()) continue;
    try {
      console.log(`Calling ${label} [${provider}] model: ${model}`);
      const payload = { ...params, model };
      if (provider === 'nvidia') {
        // Top-level kwargs (NVIDIA rejects a nested `extra_body` wrapper).
        payload.chat_template_kwargs = {
          enable_thinking: false,
          reasoning_strength: 'low',
          ...(params.chat_template_kwargs || {}),
        };
      }
      const response = await client.chat.completions.create(payload);
      // Muse often returns 200 with empty `content` and JSON in reasoning.
      // Lightning dumps a thinking trace. Treat "no JSON" as a miss, not success.
      if (!messageToJson(response)) {
        lastErr = new Error(`${model} returned no JSON payload`);
        console.warn(`${label} [${provider}] ${model} returned no JSON, trying next`);
        continue;
      }
      return response;
    } catch (err) {
      lastErr = err;
      if (provider === 'nvidia' && isNimUnavailableError(err)) {
        const reason = isNimAuthError(err) ? 'auth' : (isNimGoneError(err) ? 'gone' : 'rate_limit');
        markNimRateLimited(reason);
      } else if (provider === 'openrouter' && (isRateLimitError(err) || err.code === 'ai_timeout')) {
        markOpenrouterRateLimited();
      }
      console.warn(`${label} [${provider}] ${model} failed: ${err.message || err}. Status: ${err.status}`);
      if (isRetryableError(err)) {
        console.warn(`Attempting fallback to next model...`);
        continue;
      }
      console.warn(`Attempting fallback to next model due to error...`);
      continue;
    }
  }

  throw lastErr || new Error('All chat completion models failed');
}

async function createChatCompletion(params, options = {}) {
  return tryChatCompletion(params, {
    fast: Boolean(options.fast),
    label: options.label || 'ChatCompletion',
  });
}

function parseJsonContent(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    // Thinking traces often wrap the payload. Walk `{` from the end so we
    // pick the learner JSON, not a stray brace in the chain-of-thought.
    for (let from = text.length; from > 0; from -= 1) {
      const start = text.lastIndexOf('{', from - 1);
      if (start < 0) break;
      const end = text.lastIndexOf('}');
      if (end <= start) break;
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        from = start;
      }
    }
    return null;
  }
}

function messageToJson(response) {
  const msg = response?.choices?.[0]?.message || {};
  return parseJsonContent(msg.content)
    || parseJsonContent(msg.reasoning_content)
    || parseJsonContent(msg.reasoning);
}

function normalizeSingleDailyWord(content) {
  if (!content || typeof content !== 'object') return null;
  if (content.target_word && content.song_title && content.artist) return content;
  const nested = content.daily_word || content.word || content.result || content.data;
  if (nested && typeof nested === 'object') {
    return {
      target_word: nested.target_word || nested.word || nested.text,
      translation: nested.translation || content.translation,
      part_of_speech: nested.part_of_speech || content.part_of_speech,
      pronunciation: nested.pronunciation || content.pronunciation,
      difficulty: nested.difficulty || content.difficulty,
      cefr_level: nested.cefr_level || content.cefr_level,
      song_title: nested.song_title || nested.title || content.song_title,
      artist: nested.artist || content.artist,
      genre: nested.genre || content.genre,
    };
  }
  return {
    target_word: content.target_word || content.word || content.text,
    translation: content.translation,
    part_of_speech: content.part_of_speech,
    pronunciation: content.pronunciation,
    difficulty: content.difficulty,
    cefr_level: content.cefr_level,
    song_title: content.song_title || content.title,
    artist: content.artist,
    genre: content.genre,
  };
}

function normalizeDailyWord(content) {
  if (!content || typeof content !== 'object') return null;
  if (Array.isArray(content.candidates)) {
    return content.candidates.map(c => normalizeSingleDailyWord(c)).filter(Boolean);
  }
  if (Array.isArray(content)) {
    return content.map(c => normalizeSingleDailyWord(c)).filter(Boolean);
  }
  const single = normalizeSingleDailyWord(content);
  return single ? [single] : null;
}

async function extractVocabulary(lyricsText, targetLanguage, cefrLevel = 'B1', difficulty = 'medium') {
  const level = cefrLevel || 'B1';
  const diff = normalizeDifficulty(difficulty);
  const rubric = difficultyRubric(diff);

  const systemPrompt = `Act as a professional ${targetLanguage} teacher. Your task is to analyze song lyrics and extract 5-10 vocabulary words or phrases.
Target Audience Level: ${level}.
Difficulty setting: ${diff}

${rubric}

Constraints:
1. Words must be essential for understanding the song's themes.
2. Words should match BOTH the CEFR level (${level}) AND the difficulty setting (${diff}).
3. For A1/A2: Avoid idioms, focus on high-frequency concrete nouns and verbs.
4. For B1/B2: Include common phrasal verbs and situational expressions.
5. For C1/C2: Focus on nuanced synonyms, literary terms, and culturally specific metaphors.
6. Every item MUST include an accurate cefr_level label (A1-C2).

Output Format (JSON):
{
  "vocabulary": [
    {
      "word": "original_word_in_lyrics",
      "lemma": "dictionary_form",
      "definition": "context_aware_definition",
      "cefr_level": "A1-C2",
      "reason": "why this word was chosen"
    }
  ]
}`;

  const response = await createChatCompletion({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Lyrics:\n${lyricsText}` },
    ],
    response_format: { type: 'json_object' },
    max_tokens: 16384,
    temperature: 0.6,
    top_p: 0.95,
  });

  const content = messageToJson(response);
  if (!content || !Array.isArray(content.vocabulary)) {
    throw new Error('Vocabulary model returned no JSON payload');
  }
  return content.vocabulary;
}

async function generateDailyWord({ languageName, cefrLevel, genre, difficulty, avoidWords = [] }) {
  const avoidList = avoidWords.length
    ? `Avoid these recently used words: ${avoidWords.join(', ')}.`
    : '';
  const diff = normalizeDifficulty(difficulty);
  const rubric = difficultyRubric(diff);

  const systemPrompt = `You are a ${languageName} language teacher. Pick 5 DIFFERENT vocabulary words for a learner. Pair each word with a REAL, well-known ${languageName} song that contains that exact word in its lyrics.

Learner CEFR level: ${cefrLevel}
Preferred genre: ${genre}
Difficulty setting: ${diff}

${rubric}

Rules:
1. Each target_word MUST appear verbatim (same spelling) in its matching song lyrics — verify before responding.
2. Choose globally known hit songs that exist on Deezer with a 30s preview. Use exact official artist and song_title as listed on Deezer (main artist only, no "feat." in artist field).
3. Pick songs that have synced lyrics on LRCLib (well-known Latin/pop hits work best).
4. Every candidate MUST match BOTH the CEFR level (${cefrLevel}) AND difficulty (${diff}).
5. Return realistic song_title and artist names only — no made-up songs.
6. Each candidate MUST include cefr_level (A1-C2) and difficulty (easy|medium|hard) matching the rules above.
7. Each candidate MUST include pronunciation as IPA or readable phonetic spelling for the target_word.
8. ${avoidList}

Reply with ONLY a JSON object containing a "candidates" array, no markdown or explanation:
{
  "candidates": [
    {
      "target_word": "word in lyrics",
      "translation": "short gloss in the learner's HOME/native language (not English unless native is English)",
      "part_of_speech": "noun|verb|adjective|...",
      "pronunciation": "IPA phonetic spelling, e.g. /eŋ.konˈtɾar/",
      "cefr_level": "A1-C2",
      "difficulty": "easy|medium|hard",
      "song_title": "Song Title",
      "artist": "Artist Name",
      "genre": "genre label"
    }
  ]
}`;

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await createChatCompletion({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Generate 5 ${languageName} word-of-the-day candidates with matching songs.` },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 16384,
        temperature: 0.4,
        top_p: 0.95,
      });

      const raw = response.choices?.[0]?.message?.content;
      const parsed = normalizeDailyWord(parseJsonContent(raw));
      if (!parsed || parsed.length === 0) {
        lastErr = new Error('invalid_ai_daily_word_response');
        continue;
      }
      return parsed;
    } catch (err) {
      if (isRateLimitError(err)) {
        const e = new Error('ai_rate_limit');
        e.code = 'ai_rate_limit';
        throw e;
      }
      lastErr = err;
    }
  }

  throw lastErr || new Error('invalid_ai_daily_word_response');
}

const VERIFIED_SONGS = {
  es: [
    { song_title: 'Vivir Mi Vida', artist: 'Marc Anthony', genre: 'pop' },
    { song_title: 'Despacito', artist: 'Luis Fonsi', genre: 'reggaeton' },
    { song_title: 'Gasolina', artist: 'Daddy Yankee', genre: 'reggaeton' },
    { song_title: 'La Bicicleta', artist: 'Carlos Vives', genre: 'pop' },
    { song_title: 'Propuesta Indecente', artist: 'Romeo Santos', genre: 'pop' },
    { song_title: 'Con Calma', artist: 'Daddy Yankee', genre: 'reggaeton' },
    { song_title: 'Tití Me Preguntó', artist: 'Bad Bunny', genre: 'reggaeton' },
    { song_title: 'Me Porto Bonito', artist: 'Bad Bunny', genre: 'reggaeton' },
    { song_title: 'Yo Perreo Sola', artist: 'Bad Bunny', genre: 'reggaeton' },
    { song_title: 'Dákiti', artist: 'Bad Bunny', genre: 'reggaeton' },
    { song_title: 'Felices los 4', artist: 'Maluma', genre: 'pop' },
    { song_title: 'Corazón', artist: 'Maluma', genre: 'pop' },
    { song_title: 'Sin Pijama', artist: 'Becky G', genre: 'reggaeton' },
    { song_title: 'Échame La Culpa', artist: 'Luis Fonsi', genre: 'pop' },
    { song_title: 'Bailando', artist: 'Enrique Iglesias', genre: 'pop' },
    { song_title: 'Ella Me Levantó', artist: 'Aventura', genre: 'pop' },
    { song_title: 'Obsesión', artist: 'Aventura', genre: 'pop' },
    { song_title: 'Danza Kuduro', artist: 'Don Omar', genre: 'reggaeton' },
    { song_title: 'Pepas', artist: 'Farruko', genre: 'reggaeton' },
    { song_title: 'Hawái', artist: 'Maluma', genre: 'pop' },
    { song_title: 'A Dios le Pido', artist: 'Juanes', genre: 'rock' },
    { song_title: 'La Camisa Negra', artist: 'Juanes', genre: 'rock' },
    { song_title: 'Color Esperanza', artist: 'Diego Torres', genre: 'pop' },
    { song_title: 'Tusa', artist: 'Karol G', genre: 'reggaeton' },
    { song_title: 'Baila Baila Baila', artist: 'Ozuna', genre: 'reggaeton' },
    { song_title: 'Te Boté', artist: 'Casper Magico', genre: 'reggaeton' },
    { song_title: 'Mi Gente', artist: 'J Balvin', genre: 'reggaeton' },
    { song_title: 'X', artist: 'Nicki Minaj', genre: 'reggaeton' },
    { song_title: 'Baila Conmigo', artist: 'Selena Gomez', genre: 'pop' },
    { song_title: 'Amor Prohibido', artist: 'Selena', genre: 'pop' },
    { song_title: 'Bidi Bidi Bom Bom', artist: 'Selena', genre: 'pop' },
    { song_title: 'Fuiste Tú', artist: 'Ricardo Arjona', genre: 'pop' },
    { song_title: 'Creo En Ti', artist: 'Reik', genre: 'pop' },
    { song_title: 'Espacio Sideral', artist: 'Jesse & Joy', genre: 'pop' },
    { song_title: 'En El Muelle de San Blas', artist: 'Maná', genre: 'rock' },
    { song_title: 'Clavado en Un Bar', artist: 'Maná', genre: 'rock' },
    { song_title: 'Rayando el Sol', artist: 'Maná', genre: 'rock' },
    { song_title: 'El Perdón', artist: 'Nicky Jam', genre: 'reggaeton' },
    { song_title: 'Hasta el Amanecer', artist: 'Nicky Jam', genre: 'reggaeton' },
    { song_title: 'Caramelo', artist: 'Ozuna', genre: 'reggaeton' },
    { song_title: 'Se Preparó', artist: 'Ozuna', genre: 'reggaeton' },
    { song_title: 'Sofía', artist: 'Alvaro Soler', genre: 'pop' },
    { song_title: 'La Gozadera', artist: 'Marc Anthony', genre: 'pop' },
    { song_title: 'Vivir Así Es Morir de Amor', artist: 'Camilo Sesto', genre: 'pop' },
    { song_title: 'Latinoamérica', artist: 'Calle 13', genre: 'hip-hop' },
    { song_title: 'Atrévete-te-te', artist: 'Calle 13', genre: 'hip-hop' },
    { song_title: 'Pa\'l Norte', artist: 'Calle 13', genre: 'hip-hop' },
    { song_title: '1977', artist: 'Ana Tijoux', genre: 'hip-hop' },
    { song_title: 'Labios Compartidos', artist: 'Maná', genre: 'rock' },
    { song_title: 'Flaca', artist: 'Andrés Calamaro', genre: 'rock' },
    { song_title: 'La Tortura', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Estoy Aquí', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Ciega Sordomuda', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Inevitable', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Suerte', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Día de Enero', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Las de la Intuición', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Waka Waka', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Loba', artist: 'Shakira', genre: 'pop' },
    { song_title: 'Me Enamora', artist: 'Juanes', genre: 'pop' },
    { song_title: 'Es Por Ti', artist: 'Juanes', genre: 'pop' },
    { song_title: 'Nada Valgo Sin Tu Amor', artist: 'Juanes', genre: 'pop' },
    { song_title: 'Fotografía', artist: 'Juanes', genre: 'pop' },
    { song_title: 'Corazón Partío', artist: 'Alejandro Sanz', genre: 'pop' },
    { song_title: 'Amiga Mía', artist: 'Alejandro Sanz', genre: 'pop' },
    { song_title: 'Y Si Fuera Ella', artist: 'Alejandro Sanz', genre: 'pop' },
    { song_title: 'No Me Compares', artist: 'Alejandro Sanz', genre: 'pop' },
    { song_title: 'Corre', artist: 'Jesse & Joy', genre: 'pop' },
    { song_title: 'Llorar', artist: 'Jesse & Joy', genre: 'pop' },
    { song_title: 'Eres Para Mí', artist: 'Julieta Venegas', genre: 'pop' },
    { song_title: 'Lento', artist: 'Julieta Venegas', genre: 'pop' },
    { song_title: 'El Presente', artist: 'Julieta Venegas', genre: 'pop' },
    { song_title: 'Despechá', artist: 'Rosalía', genre: 'pop' },
    { song_title: 'Malamente', artist: 'Rosalía', genre: 'pop' },
    { song_title: 'Provenza', artist: 'Karol G', genre: 'pop' },
    { song_title: 'Amargura', artist: 'Karol G', genre: 'pop' },
    { song_title: 'El Barco', artist: 'Karol G', genre: 'pop' },
    { song_title: 'Un Año', artist: 'Sebastián Yatra', genre: 'pop' },
    { song_title: 'Traicionera', artist: 'Sebastián Yatra', genre: 'pop' },
    { song_title: 'Como La Flor', artist: 'Selena', genre: 'pop' },
    { song_title: 'Si Una Vez', artist: 'Selena', genre: 'pop' },
    { song_title: 'La Copa de la Vida', artist: 'Ricky Martin', genre: 'pop' },
    { song_title: 'María', artist: 'Ricky Martin', genre: 'pop' },
    { song_title: 'Vuelve', artist: 'Ricky Martin', genre: 'pop' },
    { song_title: 'Tal Vez', artist: 'Ricky Martin', genre: 'pop' },
    { song_title: 'Subeme la Radio', artist: 'Enrique Iglesias', genre: 'pop' },
    { song_title: 'El Perdedor', artist: 'Enrique Iglesias', genre: 'pop' },
    { song_title: 'Cuando Me Enamoro', artist: 'Enrique Iglesias', genre: 'pop' },
    { song_title: 'Colgando en tus manos', artist: 'Carlos Baute', genre: 'pop' },
    { song_title: 'Solamente Tú', artist: 'Pablo Alborán', genre: 'pop' },
    { song_title: 'La Incondicional', artist: 'Luis Miguel', genre: 'pop' },
    { song_title: 'Ahora Te Puedes Marchar', artist: 'Luis Miguel', genre: 'pop' },
    { song_title: 'El Triste', artist: 'José José', genre: 'pop' },
    { song_title: 'Amar y Querer', artist: 'José José', genre: 'pop' },
    { song_title: 'Querida', artist: 'Juan Gabriel', genre: 'pop' },
    { song_title: 'Hasta Que Te Conocí', artist: 'Juan Gabriel', genre: 'pop' },
    { song_title: 'Así Fue', artist: 'Juan Gabriel', genre: 'pop' },
    { song_title: 'Abrázame Muy Fuerte', artist: 'Juan Gabriel', genre: 'pop' },
    { song_title: 'Amor Eterno', artist: 'Rocío Dúrcal', genre: 'pop' },
  ],
  // Proven LRCLib hits first; secondary titles are fallbacks for pool size.
  en: [
    { song_title: 'Bad Guy', artist: 'Billie Eilish', genre: 'pop' },
    { song_title: 'Shallow', artist: 'Lady Gaga', genre: 'pop' },
    { song_title: 'Rolling in the Deep', artist: 'Adele', genre: 'pop' },
    { song_title: 'Heat Waves', artist: 'Glass Animals', genre: 'pop' },
    { song_title: 'Someone You Loved', artist: 'Lewis Capaldi', genre: 'pop' },
    { song_title: 'Mr. Brightside', artist: 'The Killers', genre: 'rock' },
    { song_title: 'Demons', artist: 'Imagine Dragons', genre: 'rock' },
    { song_title: 'Hello', artist: 'Adele', genre: 'pop' },
    { song_title: 'Stay With Me', artist: 'Sam Smith', genre: 'pop' },
    { song_title: 'Photograph', artist: 'Ed Sheeran', genre: 'pop' },
    { song_title: 'Happier', artist: 'Marshmello', genre: 'pop' },
    { song_title: 'Royals', artist: 'Lorde', genre: 'pop' },
    { song_title: 'Radioactive', artist: 'Imagine Dragons', genre: 'rock' },
    { song_title: 'Believer', artist: 'Imagine Dragons', genre: 'rock' },
    { song_title: 'Yellow', artist: 'Coldplay', genre: 'rock' },
    { song_title: 'Viva La Vida', artist: 'Coldplay', genre: 'rock' },
    { song_title: 'Born to Run', artist: 'Bruce Springsteen', genre: 'rock' },
    { song_title: 'Hotel California', artist: 'Eagles', genre: 'rock' },
    { song_title: 'Seven Nation Army', artist: 'The White Stripes', genre: 'rock' },
    { song_title: 'Sex on Fire', artist: 'Kings of Leon', genre: 'rock' },
    { song_title: 'Chasing Cars', artist: 'Snow Patrol', genre: 'rock' },
    { song_title: 'In the End', artist: 'Linkin Park', genre: 'rock' },
    { song_title: 'Numb', artist: 'Linkin Park', genre: 'rock' },
    { song_title: 'Bring Me to Life', artist: 'Evanescence', genre: 'rock' },
    { song_title: 'Iris', artist: 'Goo Goo Dolls', genre: 'rock' },
    { song_title: 'Basket Case', artist: 'Green Day', genre: 'rock' },
    { song_title: 'Boulevard of Broken Dreams', artist: 'Green Day', genre: 'rock' },
    { song_title: 'American Idiot', artist: 'Green Day', genre: 'rock' },
    { song_title: 'Californication', artist: 'Red Hot Chili Peppers', genre: 'rock' },
    { song_title: 'Under the Bridge', artist: 'Red Hot Chili Peppers', genre: 'rock' },
    { song_title: 'Otherside', artist: 'Red Hot Chili Peppers', genre: 'rock' },
    { song_title: 'Wish You Were Here', artist: 'Pink Floyd', genre: 'rock' },
    { song_title: 'Comfortably Numb', artist: 'Pink Floyd', genre: 'rock' },
    { song_title: 'Dream On', artist: 'Aerosmith', genre: 'rock' },
    { song_title: 'Everlong', artist: 'Foo Fighters', genre: 'rock' },
    { song_title: 'The Pretender', artist: 'Foo Fighters', genre: 'rock' },
    { song_title: 'Learn to Fly', artist: 'Foo Fighters', genre: 'rock' },
    { song_title: 'Creep', artist: 'Radiohead', genre: 'rock' },
    { song_title: 'The Scientist', artist: 'Coldplay', genre: 'rock' },
    { song_title: 'Fix You', artist: 'Coldplay', genre: 'rock' },
    { song_title: 'Thunder', artist: 'Imagine Dragons', genre: 'rock' },
    { song_title: "Don't Stop Me Now", artist: 'Queen', genre: 'rock' },
    { song_title: 'Enter Sandman', artist: 'Metallica', genre: 'rock' },
    { song_title: 'Nothing Else Matters', artist: 'Metallica', genre: 'rock' },
    { song_title: 'November Rain', artist: "Guns N' Roses", genre: 'rock' },
    { song_title: 'Highway to Hell', artist: 'AC/DC', genre: 'rock' },
    { song_title: 'Thunderstruck', artist: 'AC/DC', genre: 'rock' },
    { song_title: 'Sweet Home Alabama', artist: 'Lynyrd Skynyrd', genre: 'rock' },
    { song_title: 'Smoke on the Water', artist: 'Deep Purple', genre: 'rock' },
    { song_title: "Don't Look Back in Anger", artist: 'Oasis', genre: 'rock' },
    { song_title: 'When You Were Young', artist: 'The Killers', genre: 'rock' },
    { song_title: 'Jump', artist: 'Van Halen', genre: 'rock' },
    { song_title: 'Shape of You', artist: 'Ed Sheeran', genre: 'pop' },
    { song_title: 'Blinding Lights', artist: 'The Weeknd', genre: 'pop' },
    { song_title: 'Someone Like You', artist: 'Adele', genre: 'pop' },
    { song_title: 'Counting Stars', artist: 'OneRepublic', genre: 'pop' },
    { song_title: 'Lose Yourself', artist: 'Eminem', genre: 'hip-hop' },
    { song_title: 'Not Afraid', artist: 'Eminem', genre: 'hip-hop' },
    { song_title: 'Stronger', artist: 'Kanye West', genre: 'hip-hop' },
    { song_title: 'In Da Club', artist: '50 Cent', genre: 'hip-hop' },
  ],
  fr: [
    { song_title: 'Formidable', artist: 'Stromae', genre: 'pop' },
    { song_title: 'On écrit sur les murs', artist: 'Kids United', genre: 'pop' },
    { song_title: 'Mistral gagnant', artist: 'Renaud', genre: 'rock' },
    { song_title: 'Tourner dans le vide', artist: 'Indila', genre: 'pop' },
    { song_title: 'Je veux', artist: 'Zaz', genre: 'pop' },
    { song_title: 'Comme des enfants', artist: 'Cœur de pirate', genre: 'rock' },
    { song_title: 'Avant nous', artist: 'Soprano', genre: 'pop' },
    { song_title: 'Dernière Danse', artist: 'Indila', genre: 'pop' },
    { song_title: 'Papaoutai', artist: 'Stromae', genre: 'pop' },
    { song_title: 'Alors on danse', artist: 'Stromae', genre: 'pop' },
    { song_title: 'Tous les mêmes', artist: 'Stromae', genre: 'pop' },
    { song_title: 'Elle me dit', artist: 'MIKA', genre: 'pop' },
    { song_title: 'Balance ton quoi', artist: 'Angèle', genre: 'pop' },
    { song_title: 'Pour que tu m\'aimes encore', artist: 'Céline Dion', genre: 'pop' },
    { song_title: 'Désenchantée', artist: 'Mylène Farmer', genre: 'pop' },
    { song_title: 'Carmen', artist: 'Stromae', genre: 'pop' },
  ],
  de: [
    // German-language lyrics only — never English hits by German bands (Wind of Change, etc.)
    { song_title: 'Atemlos durch die Nacht', artist: 'Helene Fischer', genre: 'pop' },
    { song_title: 'Männer', artist: 'Herbert Grönemeyer', genre: 'pop' },
    { song_title: '99 Luftballons', artist: 'Nena', genre: 'pop' },
    { song_title: 'Du hast', artist: 'Rammstein', genre: 'rock' },
    { song_title: 'Durch den Monsun', artist: 'Tokio Hotel', genre: 'rock' },
    { song_title: 'Über sieben Brücken', artist: 'Peter Maffay', genre: 'rock' },
    { song_title: 'Engel', artist: 'Rammstein', genre: 'rock' },
    { song_title: 'Ohne dich', artist: 'Rammstein', genre: 'rock' },
    { song_title: 'Zeit', artist: 'Rammstein', genre: 'rock' },
    { song_title: 'Deutschland', artist: 'Rammstein', genre: 'rock' },
    { song_title: 'Ausländer', artist: 'Rammstein', genre: 'rock' },
    { song_title: 'Major Tom (völlig losgelöst)', artist: 'Peter Schilling', genre: 'rock' },
    { song_title: 'Schrei nach Liebe', artist: 'Die Ärzte', genre: 'rock' },
    { song_title: 'Leider geil', artist: 'Deichkind', genre: 'pop' },
    { song_title: 'Auf uns', artist: 'Andreas Bourani', genre: 'pop' },
    { song_title: 'Tage wie diese', artist: 'Die Toten Hosen', genre: 'rock' },
    { song_title: 'Das Beste', artist: 'Silbermond', genre: 'pop' },
    { song_title: 'Perfekte Welle', artist: 'Juli', genre: 'pop' },
    { song_title: 'Nur ein Wort', artist: 'Wir sind Helden', genre: 'rock' },
    { song_title: 'Dieser Weg', artist: 'Xavier Naidoo', genre: 'pop' },
  ],
  pt: [
    // Portuguese / Brazilian hits only — avoid Spanish or Spanglish Anitta tracks (Downtown, etc.)
    { song_title: 'Ai Se Eu Te Pego', artist: 'Michel Teló', genre: 'pop' },
    { song_title: 'Envolver', artist: 'Anitta', genre: 'pop' },
    { song_title: 'Garota de Ipanema', artist: 'Tom Jobim', genre: 'pop' },
    { song_title: 'Balada', artist: 'Gusttavo Lima', genre: 'pop' },
    { song_title: 'Deixa Alagar', artist: 'Gusttavo Lima', genre: 'pop' },
    { song_title: 'Olha a Explosão', artist: 'MC Kevinho', genre: 'pop' },
    { song_title: 'Bola Rebola', artist: 'Tropkillaz', genre: 'pop' },
    { song_title: 'Evidências', artist: 'Chitãozinho & Xororó', genre: 'pop' },
    { song_title: 'O Sol', artist: 'Vitor Kley', genre: 'pop' },
    { song_title: 'Amo Noite e Dia', artist: 'Pedro Sampaio', genre: 'pop' },
    { song_title: 'Parabéns', artist: 'Anitta', genre: 'pop' },
    { song_title: 'Você Partiu Meu Coração', artist: 'Matheus & Kauan', genre: 'pop' },
    { song_title: 'Chega de Saudade', artist: 'João Gilberto', genre: 'pop' },
    { song_title: 'Mas Que Nada', artist: 'Sérgio Mendes', genre: 'pop' },
    { song_title: 'Aquarela', artist: 'Toquinho', genre: 'pop' },
    { song_title: 'Show das Poderosas', artist: 'Anitta', genre: 'pop' },
    { song_title: 'Infiel', artist: 'Marília Mendonça', genre: 'pop' },
    { song_title: 'Eduardo e Mônica', artist: 'Legião Urbana', genre: 'rock' },
  ],
  it: [
    { song_title: 'Zitti e buoni', artist: 'Måneskin', genre: 'rock' },
    { song_title: 'Più bella cosa', artist: 'Eros Ramazzotti', genre: 'pop' },
    { song_title: 'Sere nere', artist: 'Tiziano Ferro', genre: 'pop' },
    { song_title: 'Guerriero', artist: 'Marco Mengoni', genre: 'pop' },
    { song_title: 'Con te partirò', artist: 'Andrea Bocelli', genre: 'pop' },
    { song_title: 'Sarà perché ti amo', artist: 'Ricchi e Poveri', genre: 'pop' },
    { song_title: 'Certe Notti', artist: 'Ligabue', genre: 'rock' },
    { song_title: 'Gloria', artist: 'Umberto Tozzi', genre: 'pop' },
    { song_title: 'Laura non c\'è', artist: 'Nek', genre: 'pop' },
    { song_title: 'Vivo per lei', artist: 'Andrea Bocelli', genre: 'pop' },
    { song_title: 'L\'essenziale', artist: 'Marco Mengoni', genre: 'pop' },
    { song_title: 'Un\'altra te', artist: 'Eros Ramazzotti', genre: 'pop' },
    { song_title: 'Bello e impossibile', artist: 'Gianna Nannini', genre: 'rock' },
    { song_title: 'Felicità', artist: 'Al Bano & Romina Power', genre: 'pop' },
    { song_title: 'Penso Positivo', artist: 'Jovanotti', genre: 'pop' },
    { song_title: 'A te', artist: 'Jovanotti', genre: 'pop' },
  ],
};

function normalizeGenre(genre) {
  const g = String(genre || 'pop').toLowerCase().trim();
  if (g === 'hiphop' || g === 'hip hop' || g === 'rap') return 'hip-hop';
  if (g === 'latin' || g === 'urbano' || g === 'urban') return 'reggaeton';
  const allowed = new Set(['any', 'pop', 'rock', 'hip-hop', 'reggaeton']);
  return allowed.has(g) ? g : 'pop';
}

/** Candidate genre for matching — unknown labels fail closed (do not collapse to pop). */
function normalizeCandidateGenre(genre) {
  if (genre == null || String(genre).trim() === '') return null;
  const g = String(genre).toLowerCase().trim();
  if (g === 'hiphop' || g === 'hip hop' || g === 'rap') return 'hip-hop';
  if (g === 'latin' || g === 'urbano' || g === 'urban') return 'reggaeton';
  const allowed = new Set(['pop', 'rock', 'hip-hop', 'reggaeton']);
  return allowed.has(g) ? g : null;
}

function genresCompatible(candidateGenre, userGenre) {
  const u = normalizeGenre(userGenre);
  if (u === 'any') return true;
  const c = normalizeCandidateGenre(candidateGenre);
  if (!c) return false;
  return c === u;
}

function songCandidateKey(song) {
  return `${String(song.artist || '').toLowerCase()}|${String(song.song_title || song.title || '').toLowerCase()}`;
}

/** Verified catalog genre index for a language (single source of truth). */
function verifiedGenreIndex(languageCode) {
  const map = new Map();
  for (const s of VERIFIED_SONGS[normalizeLanguageCode(languageCode)] || []) {
    const genre = normalizeCandidateGenre(s.genre);
    if (genre) map.set(songCandidateKey(s), genre);
  }
  return map;
}

function getVerifiedSongCandidates(languageCode, genre) {
  const langCode = normalizeLanguageCode(languageCode);
  const list = VERIFIED_SONGS[langCode] || [];
  const g = normalizeGenre(genre);
  if (g === 'any') return list.slice();
  // Empty when this style has no verified songs — never fall back to mislabeled curated.
  return list.filter((s) => genresCompatible(s.genre, g));
}

const GENRE_HIT_EXAMPLES = {
  es: {
    reggaeton: 'Gasolina (Daddy Yankee), Despacito (Luis Fonsi), Dákiti (Bad Bunny), Tití Me Preguntó (Bad Bunny), Con Calma (Daddy Yankee), Me Porto Bonito (Bad Bunny), Yo Perreo Sola (Bad Bunny), Pepas (Farruko), Danza Kuduro (Don Omar), Taki Taki (DJ Snake), Mi Gente (J Balvin), Tusa (Karol G), El Perdón (Nicky Jam), Caramelo (Ozuna)',
    pop: 'Bailando (Enrique Iglesias), Vivir Mi Vida (Marc Anthony), La Bicicleta (Carlos Vives), Propuesta Indecente (Romeo Santos), Color Esperanza (Diego Torres), Sofía (Alvaro Soler), Fuiste Tú (Ricardo Arjona), Creo En Ti (Reik), Espacio Sideral (Jesse & Joy), Waka Waka (Shakira), Loba (Shakira), Limón y Sal (Julieta Venegas), Me Voy (Julieta Venegas), Andar Conmigo (Julieta Venegas), Tacones Rojos (Sebastián Yatra), Robarte un Beso (Carlos Vives), Duele el Corazón (Enrique Iglesias), La Tortura (Shakira), Estoy Aquí (Shakira), Ciega Sordomuda (Shakira), Inevitable (Shakira), Suerte (Shakira), Día de Enero (Shakira), Las de la Intuición (Shakira), Me Enamora (Juanes), Es Por Ti (Juanes), Nada Valgo Sin Tu Amor (Juanes), Fotografía (Juanes), Corazón Partío (Alejandro Sanz), Amiga Mía (Alejandro Sanz), Y Si Fuera Ella (Alejandro Sanz), No Me Compares (Alejandro Sanz), Corre (Jesse & Joy), Llorar (Jesse & Joy), Eres Para Mí (Julieta Venegas), Lento (Julieta Venegas), El Presente (Julieta Venegas), Despechá (Rosalía), Malamente (Rosalía), Provenza (Karol G), Amargura (Karol G), El Barco (Karol G), Un Año (Sebastián Yatra), Traicionera (Sebastián Yatra), Como La Flor (Selena), Si Una Vez (Selena), La Copa de la Vida (Ricky Martin), María (Ricky Martin), Vuelve (Ricky Martin), Tal Vez (Ricky Martin), Subeme la Radio (Enrique Iglesias), El Perdedor (Enrique Iglesias), Cuando Me Enamoro (Enrique Iglesias), Colgando en tus manos (Carlos Baute), Solamente Tú (Pablo Alborán), La Incondicional (Luis Miguel), Ahora Te Puedes Marchar (Luis Miguel), El Triste (José José), Amar y Querer (José José), Querida (Juan Gabriel), Hasta Que Te Conocí (Juan Gabriel), Así Fue (Juan Gabriel), Abrázame Muy Fuerte (Juan Gabriel), Amor Eterno (Rocío Dúrcal)',
    rock: 'A Dios le Pido (Juanes), La Camisa Negra (Juanes), En El Muelle de San Blas (Maná), Clavado en Un Bar (Maná), Rayando el Sol (Maná), Labios Compartidos (Maná), Flaca (Andrés Calamaro), Cuando Pase El Temblor (Soda Stereo), De Música Ligera (Soda Stereo), Persiana Americana (Soda Stereo), Lamento Boliviano (Los Enanitos Verdes), El Amor Después del Amor (Fito Paez), Nada (Zoé), Labios Rotos (Zoé), Entre dos tierras (Héroes del Silencio), Maldito Duende (Héroes del Silencio), La Flaca (Jarabe de Palo), Depende (Jarabe de Palo)',
    'hip-hop': 'Latinoamérica (Calle 13), Atrévete-te-te (Calle 13), Pa\'l Norte (Calle 13), 1977 (Ana Tijoux), Mírala Miralo (Control Machete), Antipatriarca (Ana Tijoux), Somos Sur (Ana Tijoux), Sí Señor (Control Machete), La Vuelta al Mundo (Calle 13), El Aguante (Calle 13), A lo Cubano (Orishas), René (Residente)',
    any: 'Bailando (Enrique Iglesias), Gasolina (Daddy Yankee), Vivir Mi Vida (Marc Anthony), La Bicicleta (Carlos Vives), Propuesta Indecente (Romeo Santos)',
  },
  en: {
    pop: 'Bad Guy (Billie Eilish), Shallow (Lady Gaga), Rolling in the Deep (Adele), Heat Waves (Glass Animals), Someone You Loved (Lewis Capaldi), Hello (Adele), Stay With Me (Sam Smith), Photograph (Ed Sheeran), Shape of You (Ed Sheeran), Blinding Lights (The Weeknd), Someone Like You (Adele), Counting Stars (OneRepublic), Royals (Lorde), Happier (Marshmello), Anti-Hero (Taylor Swift), As It Was (Harry Styles), Levitating (Dua Lipa), Don\'t Start Now (Dua Lipa), Watermelon Sugar (Harry Styles), Flowers (Miley Cyrus), Shake It Off (Taylor Swift), Thinking Out Loud (Ed Sheeran), Happy (Pharrell Williams), Bad Romance (Lady Gaga), Chandelier (Sia)',
    rock: 'Mr. Brightside (The Killers), Demons (Imagine Dragons), Radioactive (Imagine Dragons), Yellow (Coldplay), Believer (Imagine Dragons), Viva La Vida (Coldplay), Born to Run (Bruce Springsteen), Hotel California (Eagles), Seven Nation Army (The White Stripes), Sex on Fire (Kings of Leon), Chasing Cars (Snow Patrol), In the End (Linkin Park), Numb (Linkin Park), Bring Me to Life (Evanescence), Iris (Goo Goo Dolls), Basket Case (Green Day), Boulevard of Broken Dreams (Green Day), American Idiot (Green Day), Californication (Red Hot Chili Peppers), Under the Bridge (Red Hot Chili Peppers), Otherside (Red Hot Chili Peppers), Wish You Were Here (Pink Floyd), Comfortably Numb (Pink Floyd), Dream On (Aerosmith), Everlong (Foo Fighters), The Pretender (Foo Fighters), Learn to Fly (Foo Fighters), Creep (Radiohead), The Scientist (Coldplay), Fix You (Coldplay), Thunder (Imagine Dragons), Don\'t Stop Me Now (Queen), Enter Sandman (Metallica), Nothing Else Matters (Metallica), November Rain (Guns N\' Roses), Highway to Hell (AC/DC), Thunderstruck (AC/DC), Sweet Home Alabama (Lynyrd Skynyrd), Smoke on the Water (Deep Purple), Don\'t Look Back in Anger (Oasis), When You Were Young (The Killers), Jump (Van Halen)',
    'hip-hop': 'Lose Yourself (Eminem), Not Afraid (Eminem), HUMBLE. (Kendrick Lamar), God\'s Plan (Drake), Stronger (Kanye West), In Da Club (50 Cent), Empire State of Mind (Jay-Z), The Real Slim Shady (Eminem), Without Me (Eminem), Till I Collapse (Eminem), Hotline Bling (Drake), One Dance (Drake), See You Again (Wiz Khalifa), Alright (Kendrick Lamar), Old Town Road (Lil Nas X), Rockstar (Post Malone), Congratulations (Post Malone)',
    any: 'Bad Guy (Billie Eilish), Rolling in the Deep (Adele), Heat Waves (Glass Animals), Mr. Brightside (The Killers)',
  },
  fr: {
    pop: 'Formidable (Stromae), On écrit sur les murs (Kids United), Tourner dans le vide (Indila), Je veux (Zaz), Avant nous (Soprano), Dernière Danse (Indila), Papaoutai (Stromae), Alors on danse (Stromae), Tous les mêmes (Stromae), Balance ton quoi (Angèle), Désenchantée (Mylène Farmer), Elle me dit (MIKA), Je vole (Louane), La vie en rose (Édith Piaf), Joe le taxi (Vanessa Paradis)',
    rock: 'Mistral gagnant (Renaud), Comme des enfants (Cœur de pirate), Homme Contant (Noir Désir), Le vent nous portera (Noir Désir), Dis-moi (BB Brunes), L\'aventurier (Indochine), J\'ai demandé à la lune (Indochine), Un autre monde (Téléphone), Je dis aime (-M-), J\'t\'emmène au vent (Louise Attaque), Trois nuits par semaine (Indochine), Cendrillon (Téléphone)',
    'hip-hop': 'Ailleurs (Orelsan), Basique (Orelsan), Tout va bien (Orelsan), Feu (Nekfeu), J\'suis pas bon (Nekfeu), La terre est ronde (Orelsan), On verra (Nekfeu), Mauvaise graine (Nekfeu), Je danse le mia (IAM), Nés sous la même étoile (IAM), Bouge de là (MC Solaar), Caroline (MC Solaar)',
    any: 'Formidable (Stromae), Je veux (Zaz), Mistral gagnant (Renaud), Tourner dans le vide (Indila)',
  },
  de: {
    pop: 'Atemlos durch die Nacht (Helene Fischer), Männer (Herbert Grönemeyer), 99 Luftballons (Nena), Auf uns (Andreas Bourani), Das Beste (Silbermond), Perfekte Welle (Juli), Leuchtturm (Nena), Irgendwie irgendwo irgendwann (Nena), Ein Kompliment (Sportfreunde Stiller), Applaus Applaus (Sportfreunde Stiller), Stark (Ich + Ich), Vom selben Stern (Ich + Ich), Geboren um zu leben (Unheilig)',
    rock: 'Du hast (Rammstein), Durch den Monsun (Tokio Hotel), Engel (Rammstein), Tage wie diese (Die Toten Hosen), Nur ein Wort (Wir sind Helden), Sonne (Rammstein), Ich will (Rammstein), Mein Herz brennt (Rammstein), Schrei (Tokio Hotel), Übers Ende der Welt (Tokio Hotel), Bonnie und Clyde (Die Toten Hosen), Westerland (Die Ärzte), Männer sind Schweine (Die Ärzte), Schrei nach Liebe (Die Ärzte)',
    'hip-hop': 'Willst Du (Alligatoah), Fremdgehen (Alligatoah), Du bist schön (Alligatoah), Traurig (Apache 207), Roller (Apache 207), Haus am See (Peter Fox), Alles neu (Peter Fox), Schwarz zu blau (Peter Fox), Easy (Cro), Bye Bye (Cro), Einmal um die Welt (Cro), 200 km/h (Apache 207)',
    any: 'Atemlos durch die Nacht (Helene Fischer), Männer (Herbert Grönemeyer), 99 Luftballons (Nena), Du hast (Rammstein), Das Beste (Silbermond)',
  },
  pt: {
    pop: 'Ai Se Eu Te Pego (Michel Teló), Envolver (Anitta), Garota de Ipanema (Tom Jobim), Balada (Gusttavo Lima), Olha a Explosão (MC Kevinho), Evidências (Chitãozinho & Xororó), Show das Poderosas (Anitta), Infiel (Marília Mendonça), Chega de Saudade (João Gilberto), Mas Que Nada (Sérgio Mendes), Aquarela (Toquinho), Exagerado (Cazuza), Malandragem (Cássia Eller), Segundo Sol (Cássia Eller)',
    rock: 'Eduardo e Mônica (Legião Urbana), Tempo Perdido (Legião Urbana), Pais e Filhos (Legião Urbana), Anna Júlia (Los Hermanos), É Preciso Saber Viver (Titãs), Faroeste Caboclo (Legião Urbana), Índios (Legião Urbana), Que País É Este (Legião Urbana), Epitáfio (Titãs), Flores (Titãs), Meu Erro (Os Paralamas), Lanterna dos Afogados (Os Paralamas)',
    'hip-hop': 'Rap é Compromisso (Racionais MC\'s), Diário de um Detento (Racionais MC\'s), Negro Drama (Racionais MC\'s), Capítulo 4 Versículo 3 (Racionais MC\'s), Vida Loka (Racionais MC\'s), A Vida É Desafio (Racionais MC\'s), Boa Esperança (Emicida), AmarElo (Emicida), Não Existe Amor em SP (Criolo), Tombei (Karol Conká), Passarinhos (Emicida), Subirusdoistiozin (Criolo)',
    any: 'Ai Se Eu Te Pego (Michel Teló), Envolver (Anitta), Garota de Ipanema (Tom Jobim), Balada (Gusttavo Lima), Olha a Explosão (MC Kevinho)',
  },
  it: {
    pop: 'Più bella cosa (Eros Ramazzotti), Sere nere (Tiziano Ferro), Guerriero (Marco Mengoni), Con te partirò (Andrea Bocelli), Sarà perché ti amo (Ricchi e Poveri), Gloria (Umberto Tozzi), Laura non c\'è (Nek), L\'essenziale (Marco Mengoni), A te (Jovanotti), Perdono (Tiziano Ferro), La solitudine (Laura Pausini), Almeno tu nell\'universo (Mia Martini), Se bastasse una canzone (Eros Ramazzotti)',
    rock: 'Zitti e buoni (Måneskin), Certe Notti (Ligabue), Bello e impossibile (Gianna Nannini), Urlando contro il cielo (Ligabue), Meraviglioso (Negramaro), Torna a casa (Måneskin), Albachiara (Vasco Rossi), Vivere (Vasco Rossi), Siamo solo noi (Vasco Rossi), Solo 3 minuti (Negramaro), Mentre tutto scorre (Negramaro), Una vita da mediano (Ligabue)',
    'hip-hop': 'Starboy (Sfera Ebbasta), Pablo (Sfera Ebbasta), Madonna (Sfera Ebbasta), Cosa nostra (Marracash), Brutti e cattivi (Guè), Cara Italia (Ghali), Soldi (Mahmood), In Italia (Fabri Fibra), Tranne te (Fabri Fibra), Vengo dalla Luna (Caparezza), Eroe (Caparezza), Rockstar (Sfera Ebbasta)',
    any: 'Zitti e buoni (Måneskin), Più bella cosa (Eros Ramazzotti), Sere nere (Tiziano Ferro), Guerriero (Marco Mengoni)',
  },
};

function normalizeLanguageCode(code) {
  return String(code || 'es').toLowerCase();
}

function genreExamplesForLanguage(languageCode, genre) {
  const byLang = GENRE_HIT_EXAMPLES[normalizeLanguageCode(languageCode)] || GENRE_HIT_EXAMPLES.es;
  const g = normalizeGenre(genre);
  if (g === 'any') return byLang.any || '';
  return byLang[g] || '';
}

/** Drop "prefer songs like" examples the learner has already heard. */
function examplesExcludingUsed(hits, avoidSet) {
  if (!hits || !avoidSet?.size) return hits || '';
  const kept = String(hits).split(/,\s*/).filter((part) => {
    const match = part.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
    if (!match) return true;
    const key = `${match[2].trim().toLowerCase()}|${match[1].trim().toLowerCase()}`;
    return !avoidSet.has(key);
  });
  return kept.join(', ');
}

function parseCuratedSongs(hitsString, genre) {
  const results = [];
  const re = /([^,(]+?)\s*\(([^)]+)\)/g;
  let match;
  while ((match = re.exec(hitsString)) !== null) {
    results.push({
      song_title: match[1].trim(),
      artist: match[2].trim(),
      genre: genre || 'pop',
    });
  }
  return results;
}

function getCuratedSongCandidates(languageCode, genre) {
  const langCode = normalizeLanguageCode(languageCode);
  const g = normalizeGenre(genre);
  const byLang = GENRE_HIT_EXAMPLES[langCode] || GENRE_HIT_EXAMPLES.es;
  const hits = byLang[g] || (g === 'any' ? byLang.any : '');
  if (!hits) {
    // Thin genre×language — return empty rather than mislabeled "any" songs.
    return [];
  }
  const verified = verifiedGenreIndex(langCode);
  const parsed = parseCuratedSongs(hits, g === 'any' ? 'pop' : g);
  return parsed.filter((song) => {
    const known = verified.get(songCandidateKey(song));
    if (known) {
      // Verified catalog wins — never serve a song under the wrong style stamp.
      song.genre = known;
      return g === 'any' || known === g;
    }
    return g === 'any' || genresCompatible(song.genre, g);
  });
}

async function createFastChatCompletion(params, timeoutMs = 12000) {
  const work = tryChatCompletion(params, { fast: true, label: 'fast ChatCompletion' });

  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        setTimeout(() => {
          const err = new Error('ai_timeout');
          err.code = 'ai_timeout';
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    // NIM is already cooling; a hang is almost always OpenRouter's free model.
    if (err && err.code === 'ai_timeout' && isNimInCooldown()) {
      markOpenrouterRateLimited();
    }
    throw err;
  }
}

async function generateDailyWordSongs({
  languageName,
  languageCode,
  genre,
  difficulty,
  avoidSongs = [],
  avoidArtists = [],
  spotifyTopArtists = [],
}) {
  const langCode = normalizeLanguageCode(languageCode);
  const genreNorm = normalizeGenre(genre);
  const avoidSet = new Set((avoidSongs || []).map((k) => String(k).toLowerCase()));
  const hits = examplesExcludingUsed(genreExamplesForLanguage(langCode, genreNorm), avoidSet);
  const avoidList = avoidSongs.length
    ? `NEVER pick these already-used songs: ${avoidSongs.slice(-40).map((k) => k.replace("|", " - ")).join("; ")}.`
    : "";
  // Discovery: a new song should ideally also mean a new voice. Soft rule so a
  // thin genre can still fall back to a known artist's other hits.
  const artistVariety = Array.isArray(avoidArtists) && avoidArtists.length
    ? ` The learner recently heard ${avoidArtists.slice(0, 20).join(", ")} — prefer OTHER artists so they discover new voices; only reuse one of these if the genre has no other famous ${languageName} songs.`
    : "";

  const spotifyArtistsGuard = Array.isArray(spotifyTopArtists) && spotifyTopArtists.length > 0
    ? `\n13. USER SPOTIFY FAVORITES: The user loves listening to these artists: ${spotifyTopArtists.slice(0, 10).join(', ')}. If any of these artists (or similar artists in the same style) have famous ${languageName}-language songs, PRIORITIZE picking their tracks!`
    : '';

  const languageConfusionGuard = langCode === 'pt'
    ? `\n11. CRITICAL for Portuguese: Do NOT pick Spanish-language songs. Never return Latin-pop Spanish hits (Maluma, Bad Bunny, Luis Fonsi, Romeo Santos, Marc Anthony, Daddy Yankee, Enrique Iglesias). Prefer Brazilian/Portuguese artists (Anitta Portuguese tracks, Michel Teló, Gusttavo Lima, Marília Mendonça, Legião Urbana, Tom Jobim). Reject Spanglish titles like Downtown / El Que Espera.`
    : langCode === 'es'
      ? `\n11. CRITICAL for Spanish: Do NOT pick Portuguese/Brazilian-only tracks as Spanish vocabulary sources.`
      : langCode === 'de'
        ? `\n11. CRITICAL for German: Songs MUST have primarily German lyrics. NEVER pick English songs by German artists (Wind of Change by Scorpions, Major Tom Coming Home English version, English Rammstein covers). Prefer Helene Fischer, Grönemeyer, Nena, Rammstein (German tracks), Tokio Hotel German tracks, Die Toten Hosen, Silbermond, Juli, Die Ärzte.`
        : langCode === 'fr'
          ? `\n11. CRITICAL for French: Songs MUST be sung in French — not English tracks by French artists.`
          : langCode === 'it'
            ? `\n11. CRITICAL for Italian: Songs MUST be sung in Italian. NEVER pick English covers (Beggin' by Måneskin). Prefer Eros Ramazzotti, Tiziano Ferro, Bocelli Italian tracks, Ligabue, Nek.`
            : '';

  const genreGuard = genreNorm === 'any'
    ? `\n12. Genre may vary — still pick mainstream ${languageName} hits.`
    : `\n12. GENRE LOCK: every song MUST be unmistakably "${genreNorm}" (not a different style). Reject cross-genre picks. genre field in JSON MUST be exactly "${genreNorm}".`;

  const systemPrompt = `You are a music curator for ${languageName} language learners.
Pick 5 DIFFERENT globally famous songs sung primarily in ${languageName}${genreNorm === 'any' ? '' : ` in the "${genreNorm}" genre`}.

Difficulty context: ${difficulty} — choose well-known hits learners likely recognize.

STRICT RULES:
1. Every song MUST be sung in ${languageName} — NOT English-only tracks unless the target language IS English.
2. Every song MUST be a real chart hit that exists on Deezer with a 30s preview.
3. Every song MUST have lyrics on LRCLib (pick famous songs only).
4. Use exact official artist and song_title as on Deezer/Spotify.
5. Main artist only — no "feat." in the artist field.
6. NEVER invent songs. NEVER use a vocabulary word as the song title.
7. song_title must NOT be a single rare word — use the real commercial track name.
8. Each song MUST be different from every other song you pick — and prefer 5 different artists.
9. ${avoidList}${artistVariety}
10. ${hits
    ? `Prefer songs like: ${hits}`
    : `The usual example hits are already used. Pick OTHER famous ${languageName} songs${genreNorm === 'any' ? '' : ` in "${genreNorm}"`} — not a repeat of the avoid list.`}${languageConfusionGuard}${genreGuard}${spotifyArtistsGuard}

Reply with ONLY JSON:
{
  "candidates": [
    {
      "song_title": "Real Song Title",
      "artist": "Artist Name",
      "genre": "${genreNorm === 'any' ? 'pop' : genreNorm}"
    }
  ]
}`;

  let lastErr = null;
  let repeated = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const userAsk = attempt === 0
      ? `List 5 famous ${languageName}-language ${genreNorm} songs for a word-of-the-day playlist. Songs must be sung in ${languageName}. Return JSON only.`
      : `Those picks were already used (${repeated.slice(0, 8).join('; ')}). List 5 DIFFERENT famous ${languageName}-language ${genreNorm} songs that are not in the avoid list. Return JSON only.`;
    try {
      const response = await Promise.race([
        // GLM-5.3 is the gloss primary, but it is timing out on song picks and
        // the 12s race never reaches Lightning. Ask Lightning first.
        createChatCompletion({
          model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
          messages: [
            { role: 'system', content: `reasoning_strength: low. ${systemPrompt}` },
            { role: 'user', content: userAsk },
          ],
          response_format: { type: 'json_object' },
          max_tokens: 600,
          temperature: attempt === 0 ? 0.3 : 0.8,
          top_p: 0.9,
        }),
        new Promise((_, reject) => {
          setTimeout(() => {
            const err = new Error('ai_timeout');
            err.code = 'ai_timeout';
            reject(err);
          }, 12000);
        }),
      ]);

      const parsed = normalizeDailyWord(messageToJson(response));
      if (!parsed?.length) {
        lastErr = new Error('invalid_ai_daily_word_response');
        continue;
      }
      // Catalog genre is the source of truth — never stamp the user's preference onto
      // whatever the model returned (that made every AI pick look "on style").
      const verified = verifiedGenreIndex(langCode);
      const kept = parsed
        .filter((c) => c.song_title && c.artist)
        .map((c) => {
          const key = songCandidateKey(c);
          const known = verified.get(key);
          if (known) {
            if (genreNorm !== 'any' && known !== genreNorm) return null;
            return { ...c, genre: known };
          }
          const selfGenre = normalizeCandidateGenre(c.genre);
          if (genreNorm === 'any') {
            return { ...c, genre: selfGenre || 'pop' };
          }
          // Untagged or mismatched AI genre → reject (do not forge).
          if (!selfGenre || selfGenre !== genreNorm) return null;
          return { ...c, genre: selfGenre };
        })
        .filter(Boolean);
      if (!kept.length) {
        lastErr = new Error('invalid_ai_daily_word_response');
        continue;
      }
      const fresh = avoidSet.size
        ? kept.filter((c) => !avoidSet.has(songCandidateKey(c)))
        : kept;
      if (!fresh.length) {
        repeated = kept.map((c) => `${c.artist} - ${c.song_title}`);
        lastErr = new Error('invalid_ai_daily_word_response');
        continue;
      }
      return fresh;
    } catch (err) {
      if (isRateLimitError(err)) {
        const e = new Error('ai_rate_limit');
        e.code = 'ai_rate_limit';
        throw e;
      }
      lastErr = err;
      // A second 12s wait does not help when the model is already stalled.
      if (err.code === 'ai_timeout') break;
    }
  }

  throw lastErr || new Error('invalid_ai_daily_word_response');
}

function sanitizeGloss(word, gloss, line = null) {
  if (!gloss) return { translation: null, part_of_speech: null, pronunciation: null };
  let raw = String(gloss.translation || "").trim();
  // Models sometimes append a language tag: "hope EN", "amour (FR)".
  raw = raw
    .replace(/\s*[\(\[]?\b(en|es|fr|de|it|pt|eng|spa|fre|ger|ita|por)\b[\)\]]?\s*$/i, "")
    .replace(/\s*[-–—]\s*(english|spanish|french|german|italian|portuguese)\s*$/i, "")
    .trim();
  const sameWord = raw.toLowerCase() === String(word || "").toLowerCase();
  let translation = raw && !sameWord ? raw : null;
  if (translation && translationLooksSuspicious(word, translation, line)) {
    translation = null;
  }
  return {
    translation,
    part_of_speech: gloss.part_of_speech || null,
    pronunciation: gloss.pronunciation || null,
    line_translation: sanitizeLineGloss(gloss.line_translation),
  };
}

function normalizeGlossLemma(word) {
  return String(word || "")
    .normalize("NFC")
    .trim()
    .replace(/^[''`´‘’]+/u, "")
    .replace(/[''`´‘’]+$/gu, "")
    .toLowerCase();
}

/**
 * Heuristic: models often map a whole lyric idiom onto one word
 * (e.g. "brings" in "brings me down" → "hace caer"). Flag for re-check.
 * Also catch "glossed the wrong word from the line" (color → hope when both appear)
 * and encyclopedic / programming junk from dictionary APIs (Genus Lama, Imam, int).
 */
function translationLooksSuspicious(word, translation, line = null, toLang = null) {
  const raw = String(translation || "").trim();
  const w = normalizeGlossLemma(word);
  let t = raw.toLowerCase();
  t = t
    .replace(/\s*[\(\[]?\b(en|es|fr|de|it|pt|eng|spa|fre|ger|ita|por)\b[\)\]]?\s*$/i, "")
    .trim();
  if (!w || !t) return true;
  if (t === w) return true;
  const tokens = t.split(/\s+/).filter(Boolean);
  // Four or more words is a line or a dictionary dump, not a learner gloss.
  if (tokens.length > 3) return true;
  // Three bare synonyms ("loneliness alone solitude") with no linking word.
  if (
    tokens.length >= 3 &&
    !/\b(i|you|we|they|he|she|a|an|the|of|to|for|de|del|al|el|la|un|una|por|para|que|me|te|se|my|your|will|would|not|en|con|in|on)\b/i.test(t)
  ) {
    return true;
  }
  if (/[?¿!]/.test(raw) || /\.\.\.|…/.test(raw) || /^[-–—•]/.test(raw)) return true;
  if (/no functional|state of the|artiller[ií]a|intercambio de pareja/i.test(raw)) return true;
  if (/\([^)]+\)/.test(raw) || /\[[^\]]+\]/.test(raw)) return true;
  if (raw.includes(",")) return true;
  if (/\b(genus|organism|wikipedia|cableway|ropeway|integer|imam|lama|señalización|senalizacion)\b/i.test(raw)) return true;
  if (/\bvial\b/i.test(raw)) return true;
  if (/\b[a-z]\.\s+\S/i.test(raw) || (/[.]/.test(raw) && raw.length < 12 && /\./.test(raw))) return true;
  if (/^(int|float|bool|boolean|null|void|undefined|string|fis)$/i.test(t)) return true;
  // ALL-CAPS multi-word dumps ("THEY WILL SAY") and short code-like tokens ("FIs", "INT").
  if (/^[A-Z]{2,}(\s+[A-Z]+){1,}$/.test(raw)) return true;
  if (/^[A-Z]{2,4}$/.test(raw) && raw.length <= 4) return true;
  const titleCase = raw[0] === raw[0].toUpperCase() && raw.slice(1) === raw.slice(1).toLowerCase();
  const allLower = raw === raw.toLowerCase();
  const allUpper = raw === raw.toUpperCase();
  if (raw.length <= 4 && /[A-Z]/.test(raw) && !titleCase && !allUpper) return true;
  if (!allLower && !titleCase && !allUpper && /[A-Z]/.test(raw) && tokens.length === 1 && raw.length <= 4) {
    return true;
  }
  // Calques of "makes/does X" for verbs that are not make/do
  if (
    /^(hace|hacer|makes?|making|does|doing)\b/.test(t) &&
    !/^(make|makes|making|made|do|does|doing|did|hacer|hace|hago|hacen)$/.test(w)
  ) {
    return true;
  }
  // If the translation is another distinct token already in the lyric, the model
  // almost certainly glossed the wrong word (e.g. COLOR → "hope" from the same line).
  const functionGlosses = new Set([
    "el", "la", "los", "las", "un", "una", "unos", "unas", "de", "del", "al", "y", "o", "a",
    "en", "que", "se", "su", "sus", "lo", "le", "les",
    "the", "a", "an", "of", "and", "or", "to", "in", "on", "at",
  ]);
  if (functionGlosses.has(t) && !functionGlosses.has(w) && w.length > 3) {
    // Comparison "than" is the conjunction "que", not an article dumped on a content word.
    if (!(w === "than" && t === "que")) return true;
  }
  // Software / geometry / clock first-hits that are wrong in pop lyrics.
  if (w === "home" && /^(inicio|comienzo|portada|homepage)$/.test(t)) return true;
  if ((w === "plane" || w === "planes") && /^(plano|planos)$/.test(t)) return true;
  if (w === "time" && t === "hora") return true;
  if (w === "rule" && /^(regla|normativa|normas?)$/.test(t)) return true;
  if (w === "care" && /^(atenci[oó]n|cuidado m[eé]dico)$/.test(t)) return true;
  if (w === "same" && /yo igual/.test(t)) return true;
  if (w === "hand" && /^(cacho|mano de obra)$/.test(t)) return true;
  // Bulk dictionary mapped "lady" to the rare noun "ama" (mistress / wet nurse).
  if (w === "lady" && /^amas?$/.test(t)) return true;
  // "big wheel" / bigwig idiom. In lyrics, wheel means the object.
  if ((w === "wheel" || w === "wheels") && /pez gordo/.test(t)) return true;
  if (w === "arms" && /^(armamento|armas)$/.test(t)) return true;
  if (w === "skin" && /^(m[aá]scara|pellejo)$/.test(t)) return true;
  if (w === "ear" && /^(espiga|mazorca)$/.test(t)) return true;
  if (w === "chest" && /^(c[oó]moda|ba[uú]l|arc[oó]n)$/.test(t)) return true;
  if (w === "neck" && /^(cogote|pescuezo)$/.test(t)) return true;
  if ((w === "wondering" || w === "wondered") && /^maravillas?$/.test(t)) return true;
  // Lyric-app wrong senses seen on live cards. The folded key ignores accents.
  const folded = t.normalize("NFD").replace(/\p{M}/gu, "");
  const badGloss = new Set([
    "leading|balas",
    "lake|laca",
    "matter|materia",
    "matters|materia",
    "wicked|asombroso",
    "school|facultad",
    "slide|corrimiento",
    "slides|corrimiento",
    "fancy|gustar",
    "spirit|alcohol",
    "spirits|alcohol",
    "hysteria|histerico",
    "milky|lechoso",
    "dreamed|sueno",
    "dreamt|sueno",
    "climbed|subida",
    "boys|chico",
    "insane|enfermo mental",
    "piece|pieza de artilleria",
    "swinging|intercambio de pareja",
    "grave|serio",
    "soledad|loneliness alone solitude",
    "aunque|even though no functional",
    "cielo|state of the sky",
    "forget|que te olvides",
    "float|carroza",
    "floats|carroza",
    "floated|carroza",
    "floating|carroza",
  ]);
  if (badGloss.has(`${w}|${folded}`)) return true;
  const to = String(toLang || "").toLowerCase();
  if (to === "fr" && w === "cielo" && folded === "sky") return true;
  const lyric = String(line || "").toLowerCase();
  if (/\b(get|got|getting)\s+high\b/.test(lyric) && /^(alto|alta|altos|altas)$/.test(folded)) return true;
  if (/\b(so long|for so long|too long)\b/.test(lyric) && folded === "largo") return true;
  if (
    /^(play|plays|played)$/.test(w) &&
    /\b(band|song|music|guitar|radio|piano)\b/.test(lyric) &&
    /^(jugar|juega|juego)$/.test(folded)
  ) {
    return true;
  }
  if (w === "ceiling" && /\bhit the ceiling\b/.test(lyric) && /^(techo|techos)$/.test(folded)) {
    return true;
  }
  // These senses are true only on the matching line. A shared cache row would
  // teach them on every other lyric, which is how the wrong meanings spread.
  if (w === "high" && /^(colocado|colocada)$/.test(folded) && !/\b(get|got|getting)\s+high\b/.test(lyric)) {
    return true;
  }
  if ((w === "long" || w === "longer") && folded === "tanto tiempo" && !/\b(so long|for so long|too long)\b/.test(lyric)) {
    return true;
  }
  if (w === "ceiling" && folded === "se enfada" && !/\bhit the ceiling\b/.test(lyric)) {
    return true;
  }
  if (/^(play|plays|played)$/.test(w) && /^(toca|toco)$/.test(folded) && !/\b(band|song|music|guitar|radio|piano)\b/.test(lyric)) {
    return true;
  }
  // "toma que toma" is the chant, not a drink. A drinking line may still say drink.
  if ((w === "toma" || w === "tomas") && /^(drink|drinks)$/.test(folded)) {
    const drinking = /\b(trago|tragos|vino|cerveza|agua|caf[eé]|copa|vaso|bebida|chupito)\b/.test(lyric);
    if (!lyric || /\btoma que toma\b/.test(lyric) || !drinking) return true;
  }
  if ((w === "season" || w === "seasons") && /^(temporada|temporadas)$/.test(folded) && /\bin the sun\b/.test(lyric)) {
    return true;
  }
  if ((w === "season" || w === "seasons") && /^(temporada|temporadas)$/.test(folded) && /\bseason tickets?\b/.test(lyric)) {
    return true;
  }
  if ((w === "stories" || w === "story") && /^historias?$/.test(folded) && /\b(stories|storeys|story|storey)\s+high\b/.test(lyric)) {
    return true;
  }
  if ((w === "maiden" || w === "maidens") && /^(doncella|doncellas)$/.test(folded) && /\biron maidens?\b/.test(lyric)) {
    return true;
  }

  if (line) {
    const lineTokens = String(line)
      .toLowerCase()
      .split(/[^\p{L}\p{N}']+/u)
      .filter(Boolean)
      .map((tok) => normalizeGlossLemma(tok));
    if (lineTokens.includes(w) && lineTokens.includes(t) && t !== w) {
      return true;
    }
  }
  return false;
}

/** Small high-confidence glosses for frequent learner words (target → native). */
const COMMON_GLOSS_TABLE = {
  "es|en": {
    color: "colour",
    amor: "love",
    corazon: "heart",
    corazón: "heart",
    vida: "life",
    tiempo: "time",
    noche: "night",
    dia: "day",
    día: "day",
    luz: "light",
    fuego: "fire",
    esperanza: "hope",
    pendiente: "earring",
    llamas: "you call",
    llama: "calls",
    iman: "magnet",
    imán: "magnet",
    entero: "whole",
    vaiven: "sway",
    vaivén: "sway",
    diran: "they will say",
    dirán: "they will say",
    chantaje: "blackmail",
    llora: "cries",
    quiero: "I want",
    cómo: "how",
    dame: "give me",
    despues: "after",
    después: "after",
    solté: "I let go",
    solte: "I let go",
    quedamo: "we stay",
    quedamos: "we stay",
  },
  "en|es": {
    color: "color",
    colour: "color",
    love: "amor",
    heart: "corazón",
    hope: "esperanza",
    night: "noche",
    nights: "noches",
    days: "días",
    plans: "planes",
    plan: "plan",
    light: "luz",
    alive: "vivo",
    shake: "agitar",
    going: "yendo",
    caring: "cariñoso",
    sugar: "azúcar",
    cause: "porque",
    enough: "suficiente",
    leave: "irme",
    lead: "guía",
    follow: "seguir",
    ruler: "gobernante",
    please: "por favor",
    think: "pensar",
    levitating: "levitando",
    world: "mundo",
    home: "hogar",
    time: "tiempo",
    same: "igual",
    holdin: "sosteniendo",
    holding: "sosteniendo",
    waves: "olas",
    heat: "calor",
    late: "tarde",
    hard: "difícil",
    never: "nunca",
    always: "siempre",
    again: "otra vez",
    still: "todavía",
    right: "bien",
    wrong: "mal",
    good: "bueno",
    bad: "malo",
    life: "vida",
    day: "día",
    dark: "oscuro",
    fire: "fuego",
    water: "agua",
    people: "gente",
    friend: "amigo",
    baby: "bebé",
    girl: "chica",
    boy: "chico",
    man: "hombre",
    woman: "mujer",
    eyes: "ojos",
    hand: "mano",
    hands: "manos",
    arms: "brazos",
    skin: "piel",
    ear: "oreja",
    neck: "cuello",
    chest: "pecho",
    mind: "mente",
    soul: "alma",
    dream: "sueño",
    song: "canción",
    music: "música",
    dance: "bailar",
    tonight: "esta noche",
    tomorrow: "mañana",
    yesterday: "ayer",
    together: "juntos",
    alone: "solo",
    away: "lejos",
    back: "atrás",
    down: "abajo",
    around: "alrededor",
    through: "a través",
    without: "sin",
    before: "antes",
    after: "después",
    because: "porque",
    nothing: "nada",
    everything: "todo",
    something: "algo",
    someone: "alguien",
    anybody: "cualquiera",
    everybody: "todos",
    nobody: "nadie",
    before: "antes",
    friend: "amigo",
    swing: "balancear",
    body: "cuerpo",
    maybe: "tal vez",
    across: "a través",
    things: "cosas",
    late: "tarde",
    remind: "recordar",
    gets: "se pone",
    get: "se pone",
    crazy: "loco",
    magnet: "imán",
    signs: "señales",
    sign: "señal",
    judge: "juzgar",
    touch: "toque",
    empty: "vacío",
    kind: "tipo",
    shall: "vas a",
    have: "tener",
    planes: "aviones",
    plane: "avión",
    rule: "gobernar",
    care: "importar",
    blind: "ciego",
    blinded: "cegado",
    see: "ver",
    seen: "visto",
    feel: "sentir",
    felt: "sentí",
    know: "saber",
    known: "conocido",
    want: "querer",
    need: "necesitar",
    come: "venir",
    coming: "viniendo",
    go: "ir",
    gone: "ido",
    take: "tomar",
    give: "dar",
    make: "hacer",
    made: "hecho",
    break: "romper",
    broken: "roto",
    fall: "caer",
    falling: "cayendo",
    wait: "esperar",
    waiting: "esperando",
    call: "llamar",
    calling: "llamando",
    cry: "llorar",
    crying: "llorando",
    stay: "quedarte",
    lost: "perdido",
    found: "encontrado",
    free: "libre",
    true: "verdadero",
    believe: "creer",
    forget: "olvidar",
    shine: "brillar",
    shining: "brillando",
    burn: "arder",
    burning: "ardiendo",
    hurt: "duele",
    pain: "dolor",
    tears: "lágrimas",
    tear: "lágrima",
    kiss: "beso",
    lips: "labios",
    voice: "voz",
    hear: "oír",
    listen: "escuchar",
    sing: "cantar",
    singing: "cantando",
    rain: "lluvia",
    sun: "sol",
    moon: "luna",
    stars: "estrellas",
    star: "estrella",
    sky: "cielo",
  },
  "fr|en": {
    amour: "love",
    coeur: "heart",
    cœur: "heart",
    nuit: "night",
    jour: "day",
    espoir: "hope",
    couleur: "colour",
  },
  "de|en": {
    liebe: "love",
    herz: "heart",
    nacht: "night",
    hoffnung: "hope",
    farbe: "colour",
  },
  "it|en": {
    amore: "love",
    cuore: "heart",
    notte: "night",
    speranza: "hope",
    colore: "colour",
  },
  "pt|en": {
    amor: "love",
    coracao: "heart",
    coração: "heart",
    noite: "night",
    esperanca: "hope",
    esperança: "hope",
    cor: "colour",
  },
};

const EN_ES_GLOSS = require("../constants/enEsGloss.json");
const EN_ES_DICT = require("../constants/enEsDict.json");
// Keys that only the bulk offline dictionary knows. That map is a flat
// word→string with no part of speech ("wonder"→"maravilla" is the noun), so a
// hit from it is provisional evidence, not a verified lyric sense.
const EN_ES_DICT_ONLY_KEYS = new Set(
  Object.keys(EN_ES_DICT).filter(
    (k) => !(k in COMMON_GLOSS_TABLE["en|es"]) && !(k in EN_ES_GLOSS)
  )
);
// Offline 20k-word map first, then lyric-curated overrides (until→hasta, etc.).
Object.assign(COMMON_GLOSS_TABLE["en|es"], EN_ES_DICT, EN_ES_GLOSS);

/** Sources we trust enough to ship without an AI check. */
const TRUSTED_GLOSS_SOURCES = new Set(["sense", "curated"]);

function isTrustedGlossSource(source) {
  return TRUSTED_GLOSS_SOURCES.has(String(source || ""));
}

function lyricSenseLookup(word, fromLang, toLang, line) {
  const lemma = normalizeGlossLemma(word);
  const L = String(line || "").toLowerCase();
  const from = String(fromLang || "").toLowerCase();
  const to = String(toLang || "").toLowerCase();
  if (!lemma || from === to) return null;
  if (from === "en" && to === "es") {
    if (lemma === "late") return "tarde";
    if ((lemma === "get" || lemma === "gets") && /\bhard\b/.test(L)) return "se pone";
    if (lemma === "gets" || lemma === "get") return "se pone";
    if (lemma === "have" && /\bhave to\b/.test(L)) return "tener que";
    if (lemma === "judge" && /\b(judge me|to judge|judge)\b/.test(L)) return "juzgar";
    if (lemma === "touch") return "toque";
    if (lemma === "signs" || lemma === "sign") return "señales";
    if (lemma === "shall") return "vas a";
    if (lemma === "magnet") return "imán";
    if (lemma === "home") return "hogar";
    if (lemma === "time") return "tiempo";
    if (lemma === "plane") return "avión";
    if (lemma === "planes") return "aviones";
    if (lemma === "rule") return "gobernar";
    if (lemma === "ruler") return "gobernante";
    if (lemma === "care") return "importar";
    if (lemma === "same") return "igual";
    if (lemma === "blinded" || lemma === "blind") return lemma === "blinded" ? "cegado" : "ciego";
    if (lemma === "hand") return "mano";
    if (lemma === "hands") return "manos";
    if (lemma === "arms") return "brazos";
    if (lemma === "skin") return "piel";
    if (lemma === "ear") return "oreja";
    if (lemma === "neck") return "cuello";
    if (lemma === "chest") return "pecho";
    if (lemma === "leading") return "lleva";
    if (lemma === "lake") return "lago";
    if (lemma === "lakes") return "lagos";
    if ((lemma === "matter" || lemma === "matters") && (!L || /\b(don'?t|doesn'?t|no)\s+matter\b|\bmatter what\b/.test(L))) {
      return "importa";
    }
    if (lemma === "wicked") return "malvado";
    if ((lemma === "grave" || lemma === "graves") && (!L || /\b(cradle|buried|bury|tomb|death|die|died)\b/.test(L))) {
      return lemma === "graves" ? "tumbas" : "tumba";
    }
    if (lemma === "school") return "escuela";
    if (lemma === "slide" || lemma === "slides") return "deslizarse";
    if (lemma === "fancy") return "elegante";
    if ((lemma === "play" || lemma === "plays" || lemma === "played") && /\b(band|song|music|guitar|radio|piano)\b/.test(L)) {
      return lemma === "played" ? "tocó" : "toca";
    }
    if (lemma === "spirit") return "espíritu";
    if (lemma === "spirits" && (!L || /\bsky\b|\bsoul\b/.test(L))) return "espíritus";
    if (lemma === "high" && /\b(get|got|getting)\s+high\b/.test(L)) return "colocado";
    if ((lemma === "long" || lemma === "longer") && /\b(so long|for so long|too long)\b/.test(L)) return "tanto tiempo";
    if (lemma === "milky") return "vía láctea";
    if (lemma === "hysteria") return "histeria";
    if (lemma === "dreamed" || lemma === "dreamt") return "soñé";
    if (lemma === "climbed") return "escalé";
    if (lemma === "boys") return "chicos";
    if (lemma === "insane") return "loco";
    if (lemma === "piece") return "pieza";
    if (lemma === "pieces") return "piezas";
    if (lemma === "swinging") return "balanceando";
    if (lemma === "ceiling" && /\bhit the ceiling\b/.test(L)) return "se enfada";
    if (lemma === "float" || lemma === "floats" || lemma === "floated" || lemma === "floating") {
      if (lemma === "floated") return "flotó";
      if (lemma === "floating") return "flotando";
      if (lemma === "floats") return "flota";
      return "flotar";
    }
    if ((lemma === "season" || lemma === "seasons") && /\bin the sun\b/.test(L)) {
      return lemma === "seasons" ? "estaciones" : "estación";
    }
    if ((lemma === "season" || lemma === "seasons") && /\bseason tickets?\b/.test(L)) return "abono";
    if ((lemma === "stories" || lemma === "storeys") && /\b(stories|storeys)\s+high\b/.test(L)) return "pisos";
    if ((lemma === "story" || lemma === "storey") && /\b(story|storey)\s+high\b/.test(L)) return "piso";
    if (lemma === "wondering") return "preguntándose";
    if (lemma === "wondered") return "se preguntó";
    // "I wonder if…" is the verb; "a wonder" / "wonderwall" is the noun.
    if (lemma === "wonder") {
      return /\b(i|you|we|they|still|always|just|ever)\s+wonder\b|\bwonder\s+(if|why|how|what|where|who)\b/.test(L)
        ? "preguntarse"
        : "maravilla";
    }
  }
  if (from === "es" && to === "en") {
    if (lemma === "soledad") return "loneliness";
    if (lemma === "aunque") return "although";
    if (lemma === "cielo") return "sky";
    if (lemma === "vivir") return "to live";
    if ((lemma === "toma" || lemma === "tomas") && /\btoma que toma\b/.test(L)) return "take";
  }
  if (lemma === "cielo" && to === "pt") return "céu";
  if (lemma === "cielo" && to === "fr") return "ciel";
  if (from === "en" && to === "fr" && (lemma === "forget" || lemma === "forgets")) return "oublier";
  return null;
}

/** English inflections → stems we may already have in the curated table. */
function englishInflectionStems(lemma) {
  const out = [];
  const add = (s) => {
    if (s && s !== lemma && s.length >= 3) out.push(s);
  };
  if (lemma.endsWith("ing") && lemma.length > 5) {
    add(lemma.slice(0, -3));
    add(`${lemma.slice(0, -3)}e`);
  }
  if (lemma.endsWith("ied") && lemma.length > 4) add(`${lemma.slice(0, -3)}y`);
  if (lemma.endsWith("ed") && lemma.length > 4) {
    add(lemma.slice(0, -2));
    add(lemma.slice(0, -1));
  }
  if (lemma.endsWith("ies") && lemma.length > 4) add(`${lemma.slice(0, -3)}y`);
  else if (lemma.endsWith("es") && lemma.length > 4) add(lemma.slice(0, -2));
  else if (lemma.endsWith("s") && !lemma.endsWith("ss") && lemma.length > 3) add(lemma.slice(0, -1));
  return out;
}

function sanitizeLineGloss(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  if (/MYMEMORY WARNING|genus|organism|wikipedia/i.test(raw)) return null;
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (tokens.length > 16) return tokens.slice(0, 16).join(" ");
  return raw;
}

/**
 * Table gloss with provenance.
 *   sense   — lyric-sense override keyed on the line (trusted)
 *   curated — hand-written table / enEsGloss.json entry (trusted)
 *   dict    — bulk offline dictionary, no part of speech (provisional)
 *   stem    — reached by stripping an English inflection (provisional; a
 *             participle can land on a noun homograph: wondering→wonder→maravilla)
 * Returns null when nothing matches.
 */
function commonGlossLookupDetailed(word, fromLang, toLang, line = null) {
  const keyed = lyricSenseLookup(word, fromLang, toLang, line);
  if (keyed) return { translation: keyed, source: "sense" };
  const from = String(fromLang || "").toLowerCase();
  const key = `${from}|${String(toLang || "").toLowerCase()}`;
  const table = COMMON_GLOSS_TABLE[key];
  if (!table) return null;
  const lemma = normalizeGlossLemma(word);
  if (!lemma) return null;
  const rawKey = String(word || "").trim().toLowerCase();
  const directKey = table[lemma] ? lemma : (table[rawKey] ? rawKey : null);
  if (directKey) {
    const source = key === "en|es" && EN_ES_DICT_ONLY_KEYS.has(directKey) ? "dict" : "curated";
    return { translation: table[directKey], source };
  }
  // English inflections: nights→night, blinded→blind, shining→shine.
  if (from === "en") {
    for (const stem of englishInflectionStems(lemma)) {
      if (table[stem]) return { translation: table[stem], source: "stem" };
    }
  }
  return null;
}

function commonGlossLookup(word, fromLang, toLang, line = null) {
  return commonGlossLookupDetailed(word, fromLang, toLang, line)?.translation || null;
}

function stripDictLangSuffix(text) {
  return String(text || "")
    .replace(/\s*[\(\[]?\b(en|es|fr|de|it|pt)\b[\)\]]?\s*$/i, "")
    .trim();
}

const MYMEMORY_MIN_MATCH = 0.75;
// Anonymous MyMemory allows ~5k chars/day per IP; passing a contact email (`de=`)
// lifts that to 50k. Once the quota warning appears every further call is wasted,
// so we remember the reset time and skip the network until then.
const MYMEMORY_QUOTA_FALLBACK_COOLDOWN_MS = 60 * 60 * 1000;
const MYMEMORY_QUOTA_MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
let mymemoryCooldownUntil = 0;

function isMyMemoryQuotaMessage(text) {
  return /MYMEMORY WARNING/i.test(String(text || ""));
}

/** Parse "NEXT AVAILABLE IN 14 HOURS 26 MINUTES 38 SECONDS" into ms (capped). */
function parseMyMemoryResetMs(text) {
  const s = String(text || "").toUpperCase();
  const h = Number(/(\d+)\s+HOURS?/.exec(s)?.[1] || 0);
  const m = Number(/(\d+)\s+MINUTES?/.exec(s)?.[1] || 0);
  const sec = Number(/(\d+)\s+SECONDS?/.exec(s)?.[1] || 0);
  const ms = ((h * 60 + m) * 60 + sec) * 1000;
  if (!ms) return MYMEMORY_QUOTA_FALLBACK_COOLDOWN_MS;
  return Math.min(ms + 60 * 1000, MYMEMORY_QUOTA_MAX_COOLDOWN_MS);
}

function markMyMemoryQuotaExhausted(message) {
  const wait = parseMyMemoryResetMs(message);
  mymemoryCooldownUntil = Date.now() + wait;
  console.warn(`MyMemory quota exhausted — skipping dictionary calls for ${Math.round(wait / 60000)} min`);
}

function isMyMemoryCoolingDown() {
  return Date.now() < mymemoryCooldownUntil;
}

function __setMyMemoryCooldownForTest(untilMs) {
  mymemoryCooldownUntil = Number(untilMs) || 0;
}

function buildMyMemoryUrl(text, from, to) {
  const params = new URLSearchParams({ q: text, langpair: `${from}|${to}` });
  const email = String(process.env.MYMEMORY_EMAIL || "").trim();
  if (email) params.set("de", email);
  return `https://api.mymemory.translated.net/get?${params.toString()}`;
}

let glossCache = null;
function getGlossCache() {
  if (glossCache === null) {
    try {
      glossCache = require("./glossCacheService");
    } catch (err) {
      console.warn(`gloss cache unavailable: ${err.message}`);
      glossCache = false;
    }
  }
  return glossCache || null;
}

function rememberGloss(word, fromLang, toLang, translation, source, extra = {}) {
  const cache = getGlossCache();
  if (!cache) return false;
  if (translationLooksSuspicious(word, translation, null, toLang)) return false;
  try {
    return cache.rememberGloss(word, fromLang, toLang, translation, source, extra);
  } catch (err) {
    console.warn(`gloss cache write failed: ${err.message}`);
    return false;
  }
}

function cachedGlossLookup(word, fromLang, toLang, line = null) {
  const cache = getGlossCache();
  if (!cache) return null;
  try {
    const hit = cache.getGloss(word, fromLang, toLang);
    if (!hit) return null;
    if (translationLooksSuspicious(word, hit, line, toLang)) return null;
    return hit;
  } catch (err) {
    console.warn(`gloss cache read failed: ${err.message}`);
    return null;
  }
}

function pickDictionaryCandidate(word, line, candidates) {
  const lemma = normalizeGlossLemma(word);
  const ranked = [...candidates].sort((a, b) => (b.match || 0) - (a.match || 0));
  for (const c of ranked) {
    const translated = stripDictLangSuffix(c.text);
    if (!translated) continue;
    if (/MYMEMORY WARNING/i.test(translated)) continue;
    if (normalizeGlossLemma(translated) === lemma) continue;
    const match = Number(c.match);
    const hasMatch = Number.isFinite(match) && match > 0;
    if (hasMatch && match < MYMEMORY_MIN_MATCH) continue;
    if (translationLooksSuspicious(word, translated, line)) continue;
    if (!hasMatch && translated.split(/\s+/).length > 2) continue;
    return translated;
  }
  return null;
}

/**
 * Deterministic single-word gloss via curated table, then high-confidence MyMemory.
 * Used when AI returns null/suspicious translations so learners never see "COLOR → hope"
 * or encyclopedic junk ("llamas" → "Genus Lama").
 */
async function dictionaryGlossFallback(word, fromLang, toLang, fetchImpl = fetch, line = null) {
  const text = String(word || "").trim();
  const from = String(fromLang || "").toLowerCase();
  const to = String(toLang || "").toLowerCase();
  if (!text || !from || !to || from === to) return null;

  const common = commonGlossLookup(text, from, to, line);
  if (common) return common;

  // Persistent cache: glosses any provider accepted before (any user). Zero network.
  const cached = cachedGlossLookup(text, from, to, line);
  if (cached) return cached;

  if (isMyMemoryCoolingDown()) return null;

  try {
    const res = await fetchImpl(buildMyMemoryUrl(text, from, to), { signal: AbortSignal.timeout(4000) });
    if (res.status === 429) {
      markMyMemoryQuotaExhausted("");
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json();
    const candidates = [];
    const primary = String(data?.responseData?.translatedText || "").trim();
    const details = String(data?.responseDetails || "");
    if (isMyMemoryQuotaMessage(primary) || isMyMemoryQuotaMessage(details)) {
      // Daily quota exhausted — stop hammering it until the stated reset.
      markMyMemoryQuotaExhausted(isMyMemoryQuotaMessage(primary) ? primary : details);
      return null;
    }
    if (primary) {
      candidates.push({ text: primary, match: Number(data?.responseData?.match || 0) });
    }
    if (Array.isArray(data?.matches)) {
      for (const m of data.matches) {
        const mt = String(m?.translation || "").trim();
        if (mt) candidates.push({ text: mt, match: Number(m?.match || m?.quality || 0) });
      }
    }
    const picked = pickDictionaryCandidate(text, line, candidates);
    if (picked && fetchImpl === fetch) rememberGloss(text, from, to, picked, "mymemory");
    return picked;
  } catch {
    return null;
  }
}

async function refineGlosses(items, glosses, languageName, nativeLanguageName, { fast = false } = {}) {
  if (!items?.length) return glosses || [];

  const pairs = items.map((item, i) => ({
    word: item.word,
    line: item.line,
    translation: glosses?.[i]?.translation || null,
    part_of_speech: glosses?.[i]?.part_of_speech || null,
    pronunciation: glosses?.[i]?.pronunciation || null,
  }));

  const needsCheck = pairs.some((p) => translationLooksSuspicious(p.word, p.translation, p.line));
  // Never spend an AI round-trip when glosses already look fine (keeps Next Word snappy).
  if (!needsCheck) return glosses;

  const refinePrompt = `You are checking vocabulary glosses for language learners.
For each item, the translation MUST be a short, accurate ${nativeLanguageName} meaning of ONLY the single ${languageName} word — as that word is used in the lyric line.
Do NOT translate the whole line, idiom, or neighboring words onto this word.
Do NOT return a translation of a different word that also appears in the line.

Wrong example: word "brings", line "…brings me down…", translation "hace caer" or "derriba" → FIX to "trae" (or "lleva").
Wrong example: word "pressure", line "under pressure", translation "bajo presión" as if the word meant the whole phrase → FIX to "presión".
Wrong example: word "color", line "…color…hope…", translation "hope" → FIX to the real meaning of "color" (or leave empty if cognate).

Keep translations to 1–3 everyday words in ${nativeLanguageName}. Never repeat the ${languageName} word. Never append a language code.
Keep or improve part_of_speech and pronunciation (IPA or readable phonetic for the ${languageName} word).

Items: ${JSON.stringify(pairs)}

Reply JSON only: { "words": [ { "word": "...", "translation": "...", "part_of_speech": "...", "pronunciation": "...", "corrected": true|false } ] }`;

  try {
    const response = await (fast
      ? createFastChatCompletion({
        messages: [
          {
            role: 'system',
            content: `You verify ${languageName}→${nativeLanguageName} learner glosses. Fix wrong word senses. JSON only.`,
          },
          { role: 'user', content: refinePrompt },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 768,
        temperature: 0.1,
      }, 12000)
      : createChatCompletion({
        messages: [
          {
            role: 'system',
            content: `You verify ${languageName}→${nativeLanguageName} learner glosses. Fix wrong word senses. JSON only.`,
          },
          { role: 'user', content: refinePrompt },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 2048,
        temperature: 0.1,
      }));

    const raw = messageToJson(response);
    const list = raw?.words || raw?.items || [];
    const byWord = new Map(list.map((w) => [String(w.word || '').toLowerCase(), w]));

    return pairs.map((pair, idx) => {
      const hit = byWord.get(String(pair.word || '').toLowerCase());
      const ordered = list[idx];
      const candidate = hit || (
        ordered && String(ordered.word || '').toLowerCase() === String(pair.word || '').toLowerCase()
          ? ordered
          : null
      );
      const merged = sanitizeGloss(pair.word, {
        translation: candidate?.translation ?? pair.translation,
        part_of_speech: candidate?.part_of_speech ?? pair.part_of_speech,
        pronunciation: candidate?.pronunciation ?? pair.pronunciation,
      }, pair.line);
      if (!merged.translation && pair.translation
          && !translationLooksSuspicious(pair.word, pair.translation, pair.line)) {
        return sanitizeGloss(pair.word, pair, pair.line);
      }
      return merged;
    });
  } catch (err) {
    console.warn(`daily word gloss refine failed: ${err.message || err}`);
    return glosses || pairs.map((p) => sanitizeGloss(p.word, p, p.line));
  }
}

async function glossDailyWords(items, languageName, {
  fast = false,
  nativeLanguageName = "English",
  refine = false,
  fromLang = null,
  toLang = null,
  fetchImpl = fetch,
  requirePronunciation = false,
} = {}) {
  if (!items?.length) return [];

  if (fromLang && toLang) {
    const tableOnly = items.map((item) => {
      const common = commonGlossLookup(item.word, fromLang, toLang, item.line);
      if (!common) return null;
      return sanitizeGloss(item.word, {
        translation: common,
        part_of_speech: null,
        pronunciation: null,
      }, item.line);
    });
    if (fast && !requirePronunciation && tableOnly.every((g) => g?.translation)) {
      return tableOnly;
    }
  }

  const glossUserPrompt = `For each item, translate ONLY the single target "word" into ${nativeLanguageName}.
Use the lyric "line" only to pick the correct dictionary sense of that word — never gloss the whole phrase or idiom as if it were the word.

Hard rules:
1. Translation language: ${nativeLanguageName} only.
2. Length: 1–3 short everyday words (prefer one word when possible).
3. Never repeat the ${languageName} word as the translation.
4. Do not invent meanings from surrounding words (WRONG: "brings" → "hace caer" because the line says "brings me down"; RIGHT: "trae").
5. Ambiguous words must match the line (e.g. Spanish "pendiente" in "Un pendiente de oro" → "earring", not "pending").
6. Never translate a DIFFERENT word from the same line (WRONG: word "color", line has "hope", translation "hope").
7. Never append a language code (WRONG: "hope EN").
8. Also give part_of_speech and pronunciation (IPA or readable phonetic for how to say the ${languageName} word).
9. Also give line_translation: a short natural ${nativeLanguageName} rendering of the lyric line (how a learner should understand that sentence), 4–14 everyday words. Use the line's meaning, not a dictionary first-hit.

Items: ${JSON.stringify(items)}

Reply: { "words": [ { "word": "...", "translation": "...", "part_of_speech": "noun|verb|...", "pronunciation": "/.../" } ] }`;

  const runGloss = async () => {
    const response = await (fast
      ? createFastChatCompletion({
        messages: [
          {
            role: 'system',
            content: `You translate single ${languageName} words into ${nativeLanguageName} for learners. Use lyric context only to disambiguate sense — never paraphrase the whole line or borrow a neighbor word's meaning. Return JSON only.`,
          },
          {
            role: 'user',
            content: glossUserPrompt,
          },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 768,
        temperature: 0.15,
      }, 12000)
      : createChatCompletion({
        messages: [
          {
            role: 'system',
            content: `You translate single ${languageName} words into ${nativeLanguageName} for learners. Use lyric context only to disambiguate sense — never paraphrase the whole line or borrow a neighbor word's meaning. Return JSON only.`,
          },
          {
            role: 'user',
            content: glossUserPrompt,
          },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 2048,
        temperature: 0.15,
      }));

    const raw = messageToJson(response);
    const list = Array.isArray(raw?.words) ? raw.words
      : Array.isArray(raw?.items) ? raw.items
        : [];
    const byWord = new Map(
      list
        .filter((w) => w && w.word)
        .map((w) => [String(w.word || '').toLowerCase(), w])
    );

    let glosses = items.map((item, i) => {
      const key = String(item.word || '').toLowerCase();
      const byKey = byWord.get(key);
      const ordered = list[i];
      let hit = byKey;
      if (!hit && ordered) {
        const orderedWord = String(ordered.word || '').toLowerCase();
        if (!orderedWord || orderedWord === key) hit = ordered;
      }
      return sanitizeGloss(item.word, {
        translation: hit?.translation,
        part_of_speech: hit?.part_of_speech,
        pronunciation: hit?.pronunciation,
        line_translation: hit?.line_translation,
      }, item.line);
    });

    if (refine) {
      glosses = await refineGlosses(items, glosses, languageName, nativeLanguageName, { fast });
    }

    if (fromLang && toLang) {
      glosses = await Promise.all(glosses.map(async (g, i) => {
        const item = items[i];
        const common = commonGlossLookup(item.word, fromLang, toLang, item.line);
        // Curated table beats a conflicting AI gloss (e.g. color → "hope").
        if (common && g?.translation) {
          const a = common.toLowerCase();
          const b = String(g.translation).toLowerCase();
          if (a !== b && !a.includes(b) && !b.includes(a)) {
            return sanitizeGloss(item.word, {
              translation: common,
              part_of_speech: g.part_of_speech,
              pronunciation: g.pronunciation,
            }, item.line);
          }
        }
        const bad = !g?.translation
          || translationLooksSuspicious(item.word, g.translation, item.line);
        if (!bad) return g;
        const fb = common || await dictionaryGlossFallback(item.word, fromLang, toLang, fetchImpl, item.line);
        if (!fb) return { ...g, translation: null };
        return sanitizeGloss(item.word, {
          translation: fb,
          part_of_speech: g?.part_of_speech,
          pronunciation: g?.pronunciation,
        }, item.line);
      }));
    }

    return glosses;
  };

  if (!fast) return runGloss();

  try {
    return await runGloss();
  } catch (err) {
    console.warn(`daily word gloss fallback: ${err.message || err}`);
    if (fromLang && toLang) {
      return Promise.all(items.map(async (item) => {
        const fb = await dictionaryGlossFallback(item.word, fromLang, toLang, fetchImpl, item.line);
        return sanitizeGloss(item.word, fb ? { translation: fb } : null, item.line);
      }));
    }
    return items.map((item) => sanitizeGloss(item.word, null, item.line));
  }
}

function genresAvailableForLanguage(langCode) {
  const { normalizeLangCode } = require("../constants/languages");
  const lang = normalizeLangCode(langCode || "es");
  const styles = ["any", "pop", "rock", "hip-hop", "reggaeton"];
  return styles.filter((genre) => {
    if (genre === "any") return true;
    const verified = getVerifiedSongCandidates(lang, genre) || [];
    const curated = getCuratedSongCandidates(lang, genre) || [];
    return verified.length + curated.length > 0;
  });
}

module.exports = {
  extractVocabulary,
  generateDailyWord,
  generateDailyWordSongs,
  getCuratedSongCandidates,
  getVerifiedSongCandidates,
  genresAvailableForLanguage,
  normalizeGenre,
  normalizeCandidateGenre,
  genresCompatible,
  songCandidateKey,
  verifiedGenreIndex,
  glossDailyWords,
  refineGlosses,
  sanitizeGloss,
  translationLooksSuspicious,
  dictionaryGlossFallback,
  commonGlossLookup,
  commonGlossLookupDetailed,
  isTrustedGlossSource,
  lyricSenseLookup,
  normalizeGlossLemma,
  createChatCompletion,
  createFastChatCompletion,
  buildModelAttempts,
  providerCooldowns,
  __setProviderCooldownsForTest,
  isMyMemoryCoolingDown,
  parseMyMemoryResetMs,
  buildMyMemoryUrl,
  cachedGlossLookup,
  rememberGloss,
  __setMyMemoryCooldownForTest,
  AVAILABLE_MODELS,
  OPENROUTER_MODELS,
  FAST_MODELS,
  messageToJson,
  openai,
  openaiFast,
  openrouter,
  NIM_COOLDOWN_MS,
  NIM_AUTH_COOLDOWN_MS,
};
