const express = require('express');
const { Readable } = require('stream');
const deezer = require('../services/deezerService');
const validation = require('../services/validationService');

const router = express.Router();

const UPSTREAM_CONNECT_TIMEOUT_MS = 10000;

/**
 * Fetch an upstream preview URL with a connection/headers timeout that is cleared
 * once response headers arrive, keeping the AbortController available to cancel
 * the active body stream if the client disconnects early.
 */
async function fetchUpstreamPreview(url, headers, timeoutMs = UPSTREAM_CONNECT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    return { response, controller };
  } finally {
    clearTimeout(timer);
  }
}

router.get('/preview/:trackId', async (req, res) => {
  const { trackId } = req.params;
  if (!trackId || String(trackId).length > 64 || !/^[A-Za-z0-9:_-]+$/.test(String(trackId))) {
    return res.status(400).json({ error: 'invalid_track_id' });
  }
  const artistQ = typeof req.query.artist === 'string' ? req.query.artist.slice(0, 200) : '';
  const titleQ = typeof req.query.title === 'string' ? req.query.title.slice(0, 200) : '';

  try {
    const cached = validation.getCachedSong(String(trackId));
    const cachedTrack = cached?.track || {};
    const artist = artistQ || cachedTrack.artist || cachedTrack.artist_name || '';
    const title = titleQ || cachedTrack.title || cachedTrack.track_name || '';
    const cachedPreview = cachedTrack.preview || null;

    const { previewUrl } = await deezer.resolvePreviewForTrackId(
      trackId,
      { artist, title, cachedPreview }
    );

    if (!deezer.isAllowedPreviewUrl(previewUrl)) {
      return res.status(404).json({ error: 'no_preview' });
    }

    const upstreamHeaders = { ...deezer.PREVIEW_STREAM_HEADERS };
    if (req.headers.range) {
      upstreamHeaders.Range = req.headers.range;
    }

    let { response: audioRes, controller: upstreamController } = await fetchUpstreamPreview(
      previewUrl,
      upstreamHeaders
    );
    let provider = deezer.isItunesTrackId(trackId)
      || (previewUrl && String(previewUrl).includes('itunes.apple.com'))
      ? 'itunes'
      : 'deezer';

    // Deezer CDN often geo-blocks cloud IPs; retry via iTunes when we know the song.
    if (!audioRes.ok && artist && title && !deezer.isItunesTrackId(trackId)) {
      const itunes = await deezer.searchItunesTrack(artist, title);
      if (itunes?.preview) {
        if (!deezer.isAllowedPreviewUrl(itunes.preview)) {
          audioRes.body?.cancel?.().catch(() => {});
          return res.status(404).json({ error: 'no_preview' });
        }
        audioRes.body?.cancel?.().catch(() => {});
        const fallback = await fetchUpstreamPreview(itunes.preview, upstreamHeaders);
        audioRes = fallback.response;
        upstreamController = fallback.controller;
        if (audioRes.ok) provider = 'itunes';
      }
    }

    if (!audioRes.ok) {
      audioRes.body?.cancel?.().catch(() => {});
      return res.status(audioRes.status === 404 ? 404 : 502).json({
        error: 'preview_fetch_failed',
      });
    }

    if (!audioRes.body) {
      return res.status(502).json({ error: 'preview_empty' });
    }

    res.status(audioRes.status);
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const value = audioRes.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Harmonix-Preview-Provider', provider);
    res.setHeader('Access-Control-Expose-Headers', 'X-Harmonix-Preview-Provider');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const stream = Readable.fromWeb(audioRes.body);
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (!stream.destroyed) stream.destroy();
      if (!upstreamController.signal.aborted) upstreamController.abort();
    };

    res.on('close', () => {
      if (!res.writableEnded) cleanup();
    });

    res.on('error', () => {
      cleanup();
    });

    stream.on('error', (err) => {
      const isExpectedAbort =
        err?.name === 'AbortError' || err?.code === 'ERR_STREAM_PREMATURE_CLOSE';
      if (!isExpectedAbort) {
        console.error('GET /api/audio/preview/:trackId stream error:', err?.message || err);
      }
      if (!res.headersSent) {
        res.status(502).json({ error: 'preview_stream_failed' });
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
      cleanup();
    });

    stream.pipe(res);
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) res.destroy();
      return;
    }
    if (err?.code === 'no_preview') {
      return res.status(404).json({ error: 'no_preview_available' });
    }
    if (err?.code === 'track_not_found') {
      return res.status(404).json({ error: 'track_not_found' });
    }
    if (err?.name === 'TimeoutError') {
      return res.status(504).json({ error: 'preview_timeout' });
    }
    console.error('GET /api/audio/preview/:trackId error:', err?.message || err);
    res.status(500).json({ error: 'preview_stream_failed' });
  }
});

module.exports = router;
