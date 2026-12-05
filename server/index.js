const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const db = require('./db');
const auth = require('./auth');
const vocabRouter = require('./routes/vocab');
const studyRouter = require('./routes/study');
const progressRouter = require('./routes/progress');
const validationRouter = require('./routes/validation');
const dailyWordRouter = require('./routes/dailyWord');
const playlistsRouter = require('./routes/playlists');
const badgesRouter = require('./routes/badges');
const userRouter = require('./routes/user');
const profileRouter = require('./routes/profile');
const profileService = require('./services/profileService');
const audioRouter = require('./routes/audio');
const passwordRoutes = require('./routes/password');
const registerRoutes = require('./routes/register');
const { protectedRouter: spotifyProtectedRouter, callbackRouter: spotifyCallbackRouter } = require('./routes/spotify');
const { publicRouter: sharePublicRouter, protectedRouter: shareProtectedRouter } = require('./routes/share');
const {
  isSocialCrawler,
  getPostcardById,
  publicBaseUrl,
  buildCrawlerHtml,
} = require('./services/shareOg');
const deezer = require('./services/deezerService');
require('dotenv').config();
const ttsDaemon = require('./services/ttsDaemon');
const { recordEvent } = require('./services/usageEvents');
// Default to Spanish HQ model — matches most Harmonix learners and avoids a
// cold english→spanish reload on the first pronunciation click.
const defaultTtsLang = process.env.POCKET_TTS_DEFAULT_LANGUAGE || 'spanish_24l';
ttsDaemon.start(defaultTtsLang);

const {
  corsOrigin,
  securityHeaders,
  authLimiter,
  pronounceLimiter,
  publicProxyLimiter,
} = require('./middleware/security');

const app = express();
const PORT = process.env.PORT || 3001;

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(securityHeaders);

app.use(express.json({ limit: '256kb' }));
app.use(cookieParser());
// Reflecting every Origin with credentials let any site call the API with the
// user's cookies. Only same-origin, dev servers, and CORS_ORIGINS are allowed.
app.use(cors({
  origin: corsOrigin,
  credentials: true,
}));

function readBearerToken(req) {
  const authHeader = req.headers['authorization'];
  return authHeader && authHeader.split(' ')[1];
}

// Middleware to protect routes
const authenticateToken = (req, res, next) => {
  const token = readBearerToken(req);

  if (!token) return res.sendStatus(401);

  let user;
  try {
    user = auth.verifyAccessToken(token);
  } catch (err) {
    return res.sendStatus(401);
  }
  if (!auth.userStillExists(user.id)) return res.sendStatus(401);
  req.user = user;
  next();
};

// Pronounce stays available without an account (female preview). A logged-in
// app sends a bearer token; that token must select the saved voice gender.
const authenticateTokenOptional = (req, res, next) => {
  const token = readBearerToken(req);
  if (!token) return next();
  let user;
  try {
    user = auth.verifyAccessToken(token);
  } catch (err) {
    return res.sendStatus(401);
  }
  if (!auth.userStillExists(user.id)) return res.sendStatus(401);
  req.user = user;
  next();
};

app.use('/api/auth', passwordRoutes(authenticateToken));

// --- Auth Endpoints ---

// Dummy bcrypt hash (cost 10) used when email is not found so login timing is uniform.
const DUMMY_PASSWORD_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

// New accounts confirm an email code before a row is created. Login is unchanged.
app.use('/api/auth', registerRoutes());

// Login
app.post('/api/auth/login', authLimiter, async (req, res) => {
  console.log('POST /api/auth/login - received');
  const email = String(req.body?.email || '').trim();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
      || db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email.toLowerCase());
    if (!user) {
      await auth.comparePassword(password, DUMMY_PASSWORD_HASH);
      console.log('POST /api/auth/login - user not found');
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const isMatch = await auth.comparePassword(password, user.password_hash);
    if (!isMatch) {
      console.log('POST /api/auth/login - invalid password');
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const accessToken = auth.generateAccessToken(user);
    const refreshToken = auth.issueRefreshSession(user);

    res.cookie('refreshToken', refreshToken, auth.authCookieOptions(req));

    const profile = profileService.readProfile(user.id) || {
      username: null,
      bio: null,
      has_avatar: false,
    };

    console.log('POST /api/auth/login - success');
    res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        native_language: user.native_language,
        target_language: user.target_language,
        genre: user.genre,
        difficulty: user.difficulty,
        cefr_level: user.cefr_level,
        username: profile.username,
        bio: profile.bio,
        has_avatar: profile.has_avatar,
      },
    });
  } catch (err) {
    console.error('POST /api/auth/login - error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Refresh Token
app.post('/api/auth/refresh', authLimiter, (req, res) => {
  console.log('POST /api/auth/refresh - received');
  const refreshToken = req.cookies.refreshToken || req.body?.refreshToken;
  if (!refreshToken) {
    console.log('POST /api/auth/refresh - no refresh token');
    return res.sendStatus(401);
  }

  try {
    const session = auth.rotateRefreshSession(refreshToken);
    res.cookie('refreshToken', session.refreshToken, auth.authCookieOptions(req));
    console.log('POST /api/auth/refresh - success');
    res.json({ accessToken: session.accessToken, refreshToken: session.refreshToken });
  } catch (err) {
    console.log('POST /api/auth/refresh - error:', err.message);
    return res.sendStatus(err.status === 401 ? 401 : 403);
  }
});

// Health check
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

// Get Current User
app.get('/api/auth/me', authenticateToken, (req, res) => {
  console.log('GET /api/auth/me - for user:', req.user.id);
  const user = db.prepare('SELECT id, email, created_at, cefr_level, target_language, genre, difficulty, native_language, voice_gender, dyslexia_font FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.sendStatus(404);
  recordEvent('app_open', { userId: req.user.id, req });
  const profile = profileService.readProfile(req.user.id) || {
    username: null,
    bio: null,
    has_avatar: false,
  };
  user.username = profile.username;
  user.bio = profile.bio;
  user.has_avatar = profile.has_avatar;
  const spotify = db.prepare('SELECT spotify_user_id, spotify_display_name FROM user_spotify_tokens WHERE user_id = ?').get(req.user.id);
  user.is_spotify_connected = !!spotify;
  user.spotify_user_id = spotify?.spotify_user_id || null;
  user.spotify_display_name = spotify?.spotify_display_name || null;
  res.json(user);
});


// Logout. Drop the server-side refresh id so a copied cookie cannot mint new access tokens.
app.post('/api/auth/logout', (req, res) => {
  const refreshToken = req.cookies.refreshToken || req.body?.refreshToken;
  const header = req.headers.authorization;
  const accessToken = header && header.split(' ')[1];
  let accessUser = null;
  if (accessToken) {
    try {
      accessUser = auth.verifyAccessToken(accessToken);
    } catch {
      accessUser = null;
    }
  }
  if (refreshToken && !req.body?.all) {
    auth.revokeRefreshSession(refreshToken);
  } else if (accessUser?.id) {
    auth.revokeUserRefreshSessions(accessUser.id);
  } else {
    auth.revokeRefreshSession(refreshToken);
  }
  res.clearCookie('refreshToken', auth.authCookieOptions(req));
  res.json({ message: 'Logged out successfully' });
});

// --- Media Proxy Endpoints ---

// Deezer Search
app.get('/api/search', publicProxyLimiter, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Query parameter "q" is required' });

  try {
    // Deezer 403s many VPS IPs; iTunes Search is the same fallback daily-word uses.
    const data = await deezer.searchCatalog(q);
    res.json({ data });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Failed to search catalog' });
  }
});

// Track Metadata + Offset Calculation (Deezer numeric ids or itunes_* fallback ids)
app.get('/api/tracks/:id', publicProxyLimiter, async (req, res) => {
  const { id } = req.params;

  try {
    // iTunes-sourced daily words use itunes_* ids — resolve via deezerService, not Deezer /track/:id
    if (deezer.isItunesTrackId?.(id)) {
      const track = await deezer.fetchTrack(id);
      if (!track?.preview) {
        return res.status(404).json({ error: 'No audio preview available for this track' });
      }
      const duration = track.duration || 0;
      const artist = deezer.artistName(track.artist);
      // iTunes Search previews are the opening ~30s, not Deezer's mid-track cut.
      return res.json({
        id: track.id,
        title: track.title,
        artist,
        preview: deezer.previewProxyPath(track.id, artist, track.title),
        duration,
        preview_offset: 0,
        cover: deezer.coverFromDeezerTrack(track) || track.cover || null,
      });
    }

    const response = await fetch(`https://api.deezer.com/track/${id}`, {
      headers: {
        'User-Agent': process.env.DEEZER_USER_AGENT || 'Mozilla/5.0 (compatible; Harmonix/1.7; +https://harmonix.app)',
        Accept: 'application/json',
      },
    });
    if (!response.ok) return res.status(response.status).json({ error: 'Track not found on Deezer' });
    
    const data = await response.json();
    if (data.error) return res.status(404).json({ error: data.error.message });
    if (!data.preview) return res.status(404).json({ error: 'No audio preview available for this track' });

    const duration = data.duration;
    let previewOffset = 0;

    if (duration > 60) {
      previewOffset = 30;
    } else if (duration > 30) {
      previewOffset = duration - 30;
    } else {
      previewOffset = 0;
    }

    res.json({
      id: data.id,
      title: data.title,
      artist: data.artist.name,
      preview: deezer.previewProxyPath(data.id),
      duration: duration,
      preview_offset: previewOffset,
      cover: deezer.coverFromDeezerTrack(data),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch track from Deezer' });
  }
});

// LRCLib Lyric Proxy
app.get('/api/lyrics', publicProxyLimiter, async (req, res) => {
  const { artist_name, track_name, album_name, duration } = req.query;

  if (!artist_name || !track_name) {
    return res.status(400).json({ error: 'artist_name and track_name are required' });
  }

  try {
    const url = new URL('https://lrclib.net/api/get');
    url.searchParams.append('artist_name', artist_name);
    url.searchParams.append('track_name', track_name);
    if (album_name) url.searchParams.append('album_name', album_name);
    if (duration) url.searchParams.append('duration', duration);

    const response = await fetch(url.toString());
    
    if (response.status === 404) {
      return res.status(404).json({ error: 'Lyrics not found' });
    }

    const data = await response.json();
    res.json({ syncedLyrics: data.syncedLyrics });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch lyrics from LRCLib' });
  }
});

// --- Audio preview proxy (same-origin; Deezer CDN URLs expire) ---
app.use('/api/audio', publicProxyLimiter, audioRouter);

// --- Vocabulary Endpoints ---
const adminRouter = require('./routes/admin');
app.use('/api/vocab', authenticateToken, vocabRouter);
app.use('/api/study', authenticateToken, studyRouter);
app.use('/api/progress', authenticateToken, progressRouter);
app.use('/api/validation', authenticateToken, validationRouter);
// Pronounce accepts anonymous previews. Logged-in requests still attach the
// account so voice_gender is read. Other daily-word routes require auth.
app.use('/api/daily-word', (req, res, next) => {
  if (req.path === '/pronounce') {
    return authenticateTokenOptional(req, res, () => pronounceLimiter(req, res, next));
  }
  authenticateToken(req, res, next);
}, dailyWordRouter);
app.use('/api/playlists', authenticateToken, playlistsRouter);
app.use('/api/badges', authenticateToken, badgesRouter);
app.use('/api/user', authenticateToken, userRouter);
app.use('/api/user', authenticateToken, profileRouter);
app.use('/api/admin', authenticateToken, adminRouter);

// Public word postcards (no account) + authenticated create
app.use('/api/share', sharePublicRouter);
app.use('/api/share', authenticateToken, shareProtectedRouter);

// Spotify — public callback must mount before authenticated /api/spotify routes
app.use('/api/spotify/oauth', spotifyCallbackRouter);
app.use('/api/spotify', authenticateToken, spotifyProtectedRouter);

// Spotify short redirect alias (Dashboard-friendly)
// Spotify Dashboard often fails with long paths; /callback aliases the OAuth handler.
app.get("/callback", (req, res) => {
  const q = new URLSearchParams(req.query).toString();
  res.redirect(302, `/api/spotify/oauth/callback${q ? `?${q}` : ""}`);
});

// Social crawlers (WhatsApp, etc.) get static OG HTML — no JS, no account.
app.get('/share/:id', (req, res, next) => {
  if (!isSocialCrawler(req.get('user-agent'))) return next();
  const card = getPostcardById(req.params.id);
  if (!card) return next();
  const html = buildCrawlerHtml(card, publicBaseUrl(req));
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
  });
  return res.status(200).send(html);
});

// --- Frontend Proxy ---
// In Docker/Coolify, Next runs as a sibling service (e.g. http://web:3009).
const { createProxyMiddleware } = require('http-proxy-middleware');
const frontendTarget = process.env.FRONTEND_PROXY_TARGET || 'http://127.0.0.1:3009';
app.use('/', createProxyMiddleware({
  target: frontendTarget,
  changeOrigin: true,
  ws: true,
  on: {
    error(err, _req, res) {
      console.error('Frontend proxy error:', err?.message || err);
      if (res && typeof res.headersSent === 'boolean' && !res.headersSent && typeof res.writeHead === 'function') {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Frontend temporarily unavailable');
      }
    },
  },
}));

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (frontend proxy → ${frontendTarget})`);
  if (process.env.NODE_ENV !== 'test') {
    try {
      const dailyWordService = require('./services/dailyWordService');
      const dropped = dailyWordService.dropVocalizationCards(
        (text, line) => dailyWordService.isVocalization(text) || dailyWordService.isBandNameToken(text, line),
      );
      if (dropped.removed > 0) {
        console.log(`daily word: removed ${dropped.removed} sound-only or name cards`);
      }
      const wrongLang = dailyWordService.dropWrongLanguageCards();
      if (wrongLang.removed > 0) {
        console.log(`daily word: removed ${wrongLang.removed} cards in the wrong language`);
      }
      const glossCache = require('./services/glossCacheService');
      const { translationLooksSuspicious, commonGlossLookupDetailed, isTrustedGlossSource } = require('./services/aiService');
      const repaired = glossCache.replaceSuspiciousStoredGlosses(
        translationLooksSuspicious,
        (text, from, to, line) => {
          const hit = commonGlossLookupDetailed(text, from, to, line);
          if (!hit?.translation) return null;
          return { translation: hit.translation, trusted: isTrustedGlossSource(hit.source) };
        },
      );
      if (repaired.updated > 0) {
        console.log(`gloss cache: replaced ${repaired.updated} wrong stored meanings`);
      }
      const { wordMatchesTargetLanguage } = require('./constants/languages');
      const removedGlosses = glossCache.dropSuspiciousGlosses(
        (word, translation, from, to) => translationLooksSuspicious(word, translation, null, to)
          || (from && from !== 'en' && !wordMatchesTargetLanguage(word, from)),
      );
      if (removedGlosses.removed > 0) {
        console.log(`gloss cache: dropped ${removedGlosses.removed} meanings that failed the lyric check`);
      }
      const inserted = glossCache.backfillFromDailyWords({
        isSuspicious: translationLooksSuspicious,
      });
      if (inserted > 0) {
        console.log(`gloss cache: warmed ${inserted} historical meanings (${glossCache.count()} total)`);
      }
      // Bulk-dictionary / stem hits fill the blank but stay provisional (gloss_v 1)
      // so background polish re-checks them with the lyric line.
      const filled = glossCache.fillThinStoredWords((text, from, to, line) => {
        const hit = commonGlossLookupDetailed(text, from, to, line);
        if (!hit?.translation) return null;
        return { translation: hit.translation, trusted: isTrustedGlossSource(hit.source) };
      });
      if (filled.updated > 0) {
        console.log(`gloss cache: filled ${filled.updated} stored words that had no meaning`);
      }
    } catch (err) {
      console.warn(`gloss cache backfill skipped: ${err.message || err}`);
    }
  }
});

if (process.env.NODE_ENV !== 'test') {
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down cleanly...`);
    const forceTimer = setTimeout(() => {
      try { db.close(); } catch {}
      process.exit(0);
    }, 10000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    server.close(() => {
      clearTimeout(forceTimer);
      try { db.close(); } catch {}
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
