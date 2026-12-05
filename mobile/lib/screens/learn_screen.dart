import 'dart:async';
import 'dart:io';

import 'package:audio_session/audio_session.dart';
import 'package:flutter/material.dart';
import 'package:flutter_tts/flutter_tts.dart';
import 'package:just_audio/just_audio.dart' as ja;
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import '../constants/learning_prefs.dart';
import '../services/api_client.dart';
import '../services/card_sync.dart';
import '../services/offline_word_cache.dart';
import '../spotify/spotify_open.dart';
import '../state/auth_state.dart';
import '../state/home_navigation_controller.dart';
import '../state/reminder_controller.dart';
import '../theme/harmonix_theme.dart';
import '../utils/hear_it_timing.dart';
import '../utils/i18n.dart';
import '../utils/shelf.dart';
import '../utils/study_spacing.dart';
import '../widgets/catalog_exhausted_actions.dart';
import '../widgets/add_to_playlist_sheet.dart';
import '../widgets/word_flip_card.dart';
import 'review_screen.dart';

class LearnScreen extends StatefulWidget {
  const LearnScreen({super.key});

  @override
  State<LearnScreen> createState() => _LearnScreenState();
}

class _LearnScreenState extends State<LearnScreen> with WidgetsBindingObserver {
  final _previewPlayer = ja.AudioPlayer();
  final _pronouncePlayer = ja.AudioPlayer();
  final _tts = FlutterTts();
  final _searchQuery = TextEditingController();
  final _searchFocus = FocusNode();
  Map<String, dynamic>? _word;
  Map<String, dynamic>? _queue;
  Map<String, dynamic>? _stats;
  List<Map<String, dynamic>> _shelf = [];
  int _dueCount = 0;
  List<dynamic> _searchResults = [];
  bool _loading = true;
  bool _nexting = false;
  bool _catchingUp = false;
  bool _speaking = false;
  bool _playingPreview = false;
  bool _searching = false;
  String? _pickingTrackId;
  String? _error;
  String? _errorReason;
  bool _offlineWord = false;
  String? _trackedLang;
  String? _trackedGenre;
  AuthState? _auth;
  HomeNavigationController? _nav;
  Timer? _hearStopTimer;
  Timer? _metaPollTimer;
  Timer? _cardSyncTimer;
  int _metaPollAttempt = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _previewPlayer.playerStateStream.listen((state) {
      if (!mounted) return;
      final playing = state.playing && state.processingState != ja.ProcessingState.completed;
      if (playing != _playingPreview) {
        setState(() => _playingPreview = playing);
      }
    });
    _cardSyncTimer = Timer.periodic(cardRefreshInterval, (_) {
      if (mounted) _load(next: false, quiet: true);
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _auth = context.read<AuthState>();
      _trackedLang = _auth?.user?['target_language']?.toString();
      _trackedGenre = _auth?.user?['genre']?.toString();
      _auth?.addListener(_onAuthChanged);
      try {
        _nav = context.read<HomeNavigationController>();
        _nav?.addListener(_onNavChanged);
      } catch (_) {}
      _load();
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && mounted) {
      _load(next: false, quiet: true);
    }
  }

  void _onNavChanged() {
    final nav = _nav;
    if (nav == null) return;
    if (nav.index != HomeNavigationController.discoverIndex) {
      _hearStopTimer?.cancel();
      try {
        _previewPlayer.pause();
        _pronouncePlayer.stop();
      } catch (_) {}
      if (mounted && (_playingPreview || _speaking)) {
        setState(() {
          _playingPreview = false;
          _speaking = false;
        });
      }
    }
  }

  void _onAuthChanged() {
    final lang = _auth?.user?['target_language']?.toString();
    final genre = _auth?.user?['genre']?.toString();
    final changed = lang != _trackedLang || genre != _trackedGenre;
    _trackedLang = lang;
    _trackedGenre = genre;
    if (changed && mounted) _load();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _hearStopTimer?.cancel();
    _metaPollTimer?.cancel();
    _cardSyncTimer?.cancel();
    _auth?.removeListener(_onAuthChanged);
    _nav?.removeListener(_onNavChanged);
    _searchQuery.dispose();
    _searchFocus.dispose();
    _previewPlayer.dispose();
    _pronouncePlayer.dispose();
    super.dispose();
  }

  Future<void> _load({bool next = false, bool retriedStale = false, bool quiet = false}) async {
    if (quiet && (_loading || _nexting || _catchingUp)) return;
    final api = context.read<ApiClient>();
    if (quiet) {
      _catchingUp = true;
    } else {
      setState(() {
        if (next) {
          _nexting = true;
        } else {
          _loading = true;
        }
        _error = null;
      });
    }
    OfflineWordCache? wordCache;
    if (!next && !quiet) {
      try {
        wordCache = await OfflineWordCache.open();
        final cached = wordCache.loadLastDailyWord();
        if (cached != null && mounted) {
          setState(() {
            _word = cached;
            _loading = false;
          });
        }
      } catch (_) {
        /* Cache is optional — still load from the network. */
      }
    }
    try {
      try {
        final cacheForFlush = wordCache ?? await OfflineWordCache.open();
        wordCache = cacheForFlush;
        await cacheForFlush.flushPendingReviews(api);
      } catch (_) {}

      final payload = next ? await api.nextDailyWord() : await api.getDailyWord();
      if (!mounted) return;

      final payloadQueue = payload['queue'] is Map<String, dynamic>
          ? payload['queue'] as Map<String, dynamic>
          : null;
      final bool cardChanged = next || _word == null || !sameCard(_word, payload);
      if (quiet && !cardChanged) {
        if (payloadQueue != null || _offlineWord) {
          setState(() {
            if (payloadQueue != null) _queue = payloadQueue;
            _offlineWord = false;
          });
        }
        return;
      }

      setState(() {
        _word = payload;
        if (payloadQueue != null) _queue = payloadQueue;
        _offlineWord = false;
        _loading = false;
        _nexting = false;
      });

      Map<String, dynamic>? stats;
      List<Map<String, dynamic>> shelf = [];
      var dueCount = 0;

      await Future.wait<void>([
        () async {
          try {
            stats = await api.progressStats();
          } catch (_) {}
        }(),
        () async {
          try {
            final recent = await api.recentDailyWords(days: 14);
            final raw = recent['recent'] as List? ?? [];
            shelf = uniqueShelfWords(
              raw
                  .whereType<Map>()
                  .map((e) => Map<String, dynamic>.from(e))
                  .toList(),
            );
          } catch (_) {}
        }(),
        () async {
          try {
            final due = await api.progressDue(limit: 1);
            dueCount = (due['count'] as num?)?.toInt() ?? 0;
          } catch (_) {}
        }(),
      ]);

      if (!mounted) return;
      final cache = wordCache ?? await OfflineWordCache.open();
      await cache.saveLastDailyWord(Map<String, dynamic>.from(payload));
      if (shelf.isNotEmpty) {
        await cache.saveRecentWords(shelf);
      }
      setState(() {
        _stats = stats;
        _shelf = shelf;
        _dueCount = dueCount;
      });
      await _syncReminder(payload);
      _scheduleMetaPoll();
    } on ApiException catch (e) {
      if (!mounted) return;
      if (e.reason == 'stale_preferences' && !retriedStale) {
        await _load(next: next, retriedStale: true, quiet: quiet);
        return;
      }
      if (quiet) {
        // Keep the current card undisturbed on failed quiet catch-up.
        return;
      }
      setState(() {
        _error = e.message;
        _errorReason = e.reason;
        if (e.queue != null) _queue = e.queue;
        if (_word != null && looksLikeOfflineError(e)) {
          _offlineWord = true;
          _error = null;
        } else if (next && _word != null) {
          // keep showing current word; surface error below
        } else if (!next) {
          _word = null;
        }
      });
    } catch (e) {
      if (!mounted) return;
      if (quiet) {
        return;
      }
      if (_word != null && looksLikeOfflineError(e)) {
        setState(() {
          _offlineWord = true;
          _error = null;
        });
      } else if (looksLikeOfflineError(e)) {
        setState(() => _error = context.tr('offline_no_word'));
      } else {
        setState(() => _error = e.toString());
      }
    } finally {
      _catchingUp = false;
      if (mounted && !quiet) {
        setState(() {
          _loading = false;
          _nexting = false;
        });
      }
    }
  }

  bool _cardMetaComplete(Map<String, dynamic>? payload) {
    final word = payload?['word'] as Map<String, dynamic>?;
    final text = (word?['text'] ?? '').toString().trim();
    if (text.isEmpty) return true;
    final meaning = (word?['translation'] ?? '').toString().trim();
    final ipa = (word?['pronunciation'] ?? '').toString().trim();
    final meaningReady = meaning.isNotEmpty && meaning.toLowerCase() != text.toLowerCase();
    return meaningReady && ipa.isNotEmpty;
  }

  void _scheduleMetaPoll() {
    _metaPollTimer?.cancel();
    _metaPollAttempt = 0;
    _armMetaPoll();
  }

  void _armMetaPoll() {
    final queueNeedsNextPreview =
        (_queue?['next_preview'] == null) && (_queue?['refilling'] == true);
    if (!mounted || (_cardMetaComplete(_word) && !queueNeedsNextPreview)) return;
    const delays = [1200, 3000, 6500];
    if (_metaPollAttempt >= delays.length) return;
    _metaPollTimer = Timer(Duration(milliseconds: delays[_metaPollAttempt]), () async {
      _metaPollAttempt += 1;
      await _refreshCardMeta();
      if (mounted) _armMetaPoll();
    });
  }

  Future<void> _refreshCardMeta() async {
    if (!mounted || _nexting || _loading) return;
    final current = (_word?['word'] as Map<String, dynamic>?)?['text']?.toString();
    if (current == null || current.isEmpty) return;
    try {
      final payload = await context.read<ApiClient>().getDailyWord();
      if (!mounted) return;
      final nextQueue = payload['queue'] is Map<String, dynamic>
          ? payload['queue'] as Map<String, dynamic>
          : null;
      if (nextQueue != null) {
        _queue = nextQueue;
      }
      final nextText = (payload['word'] as Map?)?['text']?.toString();
      if (nextText != current) return;
      final nextWord = Map<String, dynamic>.from(
        (_word?['word'] as Map?)?.map((k, v) => MapEntry(k.toString(), v)) ?? {},
      )..addAll(Map<String, dynamic>.from(payload['word'] as Map? ?? {}));
      final prevLyric = Map<String, dynamic>.from(
        (_word?['lyric'] as Map?)?.map((k, v) => MapEntry(k.toString(), v)) ?? {},
      );
      final nextLyric = payload['lyric'] as Map?;
      if (nextLyric?['line_translation'] != null) {
        prevLyric['line_translation'] = nextLyric!['line_translation'];
      }
      final updatedPayload = <String, dynamic>{
        ...?_word,
        'word': nextWord,
        'lyric': prevLyric,
        'queue': ?nextQueue,
      };
      setState(() {
        _word = updatedPayload;
      });
      await _syncReminder(updatedPayload);
    } catch (_) {
      /* keep the pending placeholders */
    }
  }

  Future<void> _openReview() async {
    final refreshed = await Navigator.of(context).push<bool>(
      MaterialPageRoute(builder: (_) => const ReviewScreen()),
    );
    if (refreshed == true && mounted) _load();
  }

  Future<void> _openInSpotify() async {
    final song = _word?['song'] as Map<String, dynamic>?;
    if (song == null) return;
    await launchSpotifySong(
      artist: song['artist']?.toString() ?? '',
      title: song['title']?.toString() ?? '',
      uri: song['spotify_uri']?.toString() ?? song['uri']?.toString(),
    );
  }

  Future<void> _addToPlaylist() async {
    final song = _word?['song'] as Map<String, dynamic>?;
    final audio = _word?['audio'] as Map<String, dynamic>?;
    final id = song?['id']?.toString();
    if (id == null || id.isEmpty) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(context.tr('no_song_to_add'))),
      );
      return;
    }
    await AddToPlaylistSheet.show(
      context,
      songId: id,
      title: song?['title']?.toString() ?? 'Track',
      artist: song?['artist']?.toString() ?? '',
      preview: audio?['preview_url']?.toString(),
      duration: audio?['duration_seconds'] as num?,
      cover: song?['cover']?.toString() ?? song?['album_cover']?.toString(),
    );
  }

  Future<void> _speakWord(String text, {String? lang}) async {
    final api = context.read<ApiClient>();
    final gender = normalizeVoiceGender(
      context.read<AuthState>().user?['voice_gender']?.toString(),
    );
    try {
      await _pronouncePlayer.stop();
      await _previewPlayer.stop();
    } catch (_) {}
    if (mounted) setState(() => _speaking = true);

    Object? lastError;
    try {
      final bytes = await api.pronounceWord(text, lang: lang, voiceGender: gender);
      if (!mounted) return;

      final session = await AudioSession.instance;
      await session.configure(const AudioSessionConfiguration.speech());
      await session.setActive(true);

      final dir = await getTemporaryDirectory();
      final stamp = DateTime.now().millisecondsSinceEpoch;
      final file = File('${dir.path}/harmonix_pronounce_$stamp.wav');
      await file.writeAsBytes(bytes, flush: true);

      await _pronouncePlayer.setFilePath(file.path);
      await _pronouncePlayer.setVolume(1.0);

      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(context.tr('playing_pronunciation')),
            duration: const Duration(seconds: 1),
          ),
        );
      }

      await _pronouncePlayer.play().timeout(
            const Duration(seconds: 15),
            onTimeout: () {},
          );

      try {
        if (await file.exists()) await file.delete();
      } catch (_) {}
    } catch (e, st) {
      lastError = e;
      debugPrint('Pocket-TTS pronounce failed: $e\n$st');

      try {
        if (!mounted) return;
        final lang = context.read<AuthState>().user?['target_language']?.toString() ?? 'en';
        final locale = switch (lang) {
          'es' => 'es-ES',
          'fr' => 'fr-FR',
          'de' => 'de-DE',
          'pt' => 'pt-BR',
          'it' => 'it-IT',
          _ => 'en-US',
        };
        await _tts.setLanguage(locale);
        await _tts.setVolume(1.0);
        await _tts.speak(text);
        lastError = null;
      } catch (e2) {
        debugPrint('Device TTS fallback failed: $e2');
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text('Pronunciation unavailable: $lastError')),
          );
        }
      }
    } finally {
      if (mounted) setState(() => _speaking = false);
    }
  }

  Future<void> _togglePreview() async {
    if (_playingPreview || _previewPlayer.playing) {
      _hearStopTimer?.cancel();
      try {
        await _previewPlayer.pause();
      } catch (_) {}
      if (mounted) setState(() => _playingPreview = false);
      return;
    }

    final api = context.read<ApiClient>();
    final audio = _word?['audio'] as Map<String, dynamic>?;
    final lyric = _word?['lyric'] as Map<String, dynamic>?;
    final word = _word?['word'] as Map<String, dynamic>?;
    final url = audio?['preview_url'] as String?;
    if (url == null || lyric == null) return;
    try {
      _hearStopTimer?.cancel();
      try {
        await _pronouncePlayer.stop();
      } catch (_) {}

      if (mounted) setState(() => _playingPreview = true);

      // Fetch bytes so we can read X-Harmonix-Preview-Provider (iTunes fallback).
      final fetched = await api.fetchPreviewWithProvider(
        url,
        payloadProvider: audio?['preview_provider']?.toString(),
      );
      final win = computeDeezerHearWindow(
        timestampMs: (lyric['timestamp_ms'] as num?) ?? 0,
        lineEndMs: lyric['line_end_ms'] as num?,
        snippet: lyric['snippet']?.toString() ?? '',
        charStart: (lyric['char_start'] as num?) ?? 0,
        charEnd: (lyric['char_end'] as num?) ?? 0,
        previewOffset: audio?['preview_offset'] as num?,
        previewProvider: fetched.provider,
        durationSeconds: audio?['duration_seconds'] as num?,
      );
      if (!win.shouldPlay || !win.inWindow) {
        if (mounted) {
          setState(() => _playingPreview = false);
          final label = word?['text']?.toString() ?? 'this word';
          final stamp = lyric['timestamp']?.toString() ?? '';
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                stamp.isEmpty
                    ? 'This preview doesn’t include “$label”. Try Open in Spotify.'
                    : 'This preview doesn’t include “$label” at $stamp. Try Open in Spotify.',
              ),
            ),
          );
        }
        return;
      }

      final dir = await getTemporaryDirectory();
      final file = File('${dir.path}/hearit_preview.mp3');
      await file.writeAsBytes(fetched.bytes, flush: true);
      await _previewPlayer.setFilePath(file.path);
      await _previewPlayer.setVolume(1.0);
      final startMs = (win.seekTo * 1000).round();
      await _previewPlayer.seek(Duration(milliseconds: startMs));
      await _previewPlayer.play();
      if (mounted) setState(() => _playingPreview = true);

      final playMs = ((win.stopAt - win.seekTo) * 1000).clamp(1800, 14000).round();
      _hearStopTimer = Timer(Duration(milliseconds: playMs), () async {
        try {
          await _previewPlayer.pause();
        } catch (_) {}
        if (mounted) setState(() => _playingPreview = false);
      });
    } catch (e) {
      if (mounted) {
        setState(() => _playingPreview = false);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Preview unavailable: $e')),
        );
      }
    }
  }

  Future<void> _share() async {
    final w = _word?['word'] as Map<String, dynamic>?;
    final lyric = _word?['lyric'] as Map<String, dynamic>?;
    final song = _word?['song'] as Map<String, dynamic>?;
    if (w == null || song == null) return;

    final api = context.read<ApiClient>();
    final title = [
      w['text']?.toString(),
      if ((w['translation']?.toString() ?? '').trim().isNotEmpty)
        w['translation']?.toString(),
    ].whereType<String>().join(' · ');
    final caption =
        '$title\nFrom ${song['title']} — ${song['artist']}';

    try {
      final card = await api.createPostcard(word: w, lyric: lyric, song: song);
      final id = card['id']?.toString();
      if (id == null || id.isEmpty) {
        throw ApiException('Could not create postcard');
      }
      final shareUrl = api.sharePageUrl(id);
      final text = '$caption\n\n$shareUrl';

      try {
        final bytes = await api.fetchPostcardPng(id);
        final dir = await getTemporaryDirectory();
        final slug = (w['text']?.toString() ?? 'word')
            .trim()
            .replaceAll(RegExp(r'\s+'), '-')
            .replaceAll(RegExp(r'[^\w\-]+'), '');
        final file = File(
          '${dir.path}/harmonix-${slug.isEmpty ? 'word' : slug}.png',
        );
        await file.writeAsBytes(bytes, flush: true);
        await Share.shareXFiles(
          [XFile(file.path, mimeType: 'image/png', name: file.uri.pathSegments.last)],
          text: text,
          subject: '$title · Harmonix',
        );
      } catch (_) {
        // PNG unavailable — still share the classic link + caption.
        await Share.share(text, subject: '$title · Harmonix');
      }
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(e is ApiException ? e.message : '$e')),
      );
    }
  }

  /// Web parity: tapping a search result makes a Word of the Day from that
  /// song instead of bouncing the user out to Spotify.
  Future<void> _learnFromTrack(String trackId, {String? title, String? artist}) async {
    final api = context.read<ApiClient>();
    setState(() {
      _pickingTrackId = trackId;
      _error = null;
    });
    try {
      await _previewPlayer.stop();
    } catch (_) {}
    try {
      final payload = await api.dailyWordFromTrack(trackId: trackId, title: title, artist: artist);
      if (!mounted) return;
      final payloadQueue = payload['queue'] is Map<String, dynamic>
          ? payload['queue'] as Map<String, dynamic>
          : null;
      setState(() {
        _word = payload;
        if (payloadQueue != null) _queue = payloadQueue;
        _searchResults = [];
        _searchQuery.clear();
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = context.tr('word_from_song_failed'));
    } finally {
      if (mounted) setState(() => _pickingTrackId = null);
    }
  }

  Future<void> _search() async {
    final q = _searchQuery.text.trim();
    if (q.isEmpty) return;
    setState(() => _searching = true);
    try {
      final results = await context.read<ApiClient>().searchSongs(q);
      if (!mounted) return;
      setState(() => _searchResults = results);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    } finally {
      if (mounted) setState(() => _searching = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && _word == null) {
      return const Center(child: CircularProgressIndicator(color: HarmonixColors.brand));
    }
    if (_error != null && _word == null) {
      final colors = HarmonixColors.of(context);
      return Column(
        children: [
          Expanded(child: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(_error!, textAlign: TextAlign.center),
              if (_errorReason == 'song_already_used') ...[
                const SizedBox(height: 12),
                CatalogExhaustedActions(
                  changeStyleLabel: context.tr('catalog_change_style'),
                  searchLabel: context.tr('catalog_search_song'),
                  onChangeStyle: () => context.read<HomeNavigationController>().selectTab(
                        HomeNavigationController.settingsIndex,
                      ),
                  onSearch: () => _searchFocus.requestFocus(),
                ),
              ],
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () => _load(),
                style: FilledButton.styleFrom(backgroundColor: HarmonixColors.brand),
                child: Text(context.tr('retry')),
              ),
            ],
          ),
        ),
          )),
          if (_searchResults.isNotEmpty)
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 160),
              child: ListView(
                shrinkWrap: true,
                padding: const EdgeInsets.symmetric(horizontal: 20),
                children: _searchResultTiles(colors),
              ),
            ),
          _songSearchDock(colors),
        ],
      );
    }

    final authUser = context.watch<AuthState>().user;
    final studySpacing = studyLetterSpacing(authUser?['dyslexia_font']);
    final word = _word?['word'] as Map<String, dynamic>? ?? {};
    final lyric = _word?['lyric'] as Map<String, dynamic>? ?? {};
    final song = _word?['song'] as Map<String, dynamic>? ?? {};
    final ready = _queue?['ready'];
    final wordText = (word['text'] as String? ?? '').trim();
    final translation = (word['translation'] as String? ?? '').trim();
    final showMeaning = translation.isNotEmpty && translation.toLowerCase() != wordText.toLowerCase();
    final ipaRaw = (word['pronunciation'] as String?)?.trim() ?? '';
    final ipaLabel = ipaRaw.isEmpty
        ? ''
        : (ipaRaw.startsWith('/') || ipaRaw.startsWith('[') ? ipaRaw : '/$ipaRaw/');
    final lineSense =
        (word['line_translation'] ?? lyric['line_translation'] ?? '').toString().trim();
    final colors = HarmonixColors.of(context);

    return Column(
      children: [
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final cardHeight = (constraints.maxHeight - 300).clamp(320.0, 372.0);
              return RefreshIndicator(
      color: colors.accent,
      onRefresh: () => _load(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
        children: [
          if (_offlineWord) ...[
            const SizedBox(height: 8),
            Text(
              context.tr('offline_cached_word'),
              style: Theme.of(context).textTheme.bodySmall?.copyWith(color: colors.textMuted),
            ),
          ],
          if (_word?['style_relaxed'] == true) ...[
            const SizedBox(height: 8),
            Text(
              context.tr('style_relaxed', {
                'style': (_word?['style_relaxed_from'] ?? 'that').toString().replaceAll('-', ' '),
              }),
              style: Theme.of(context).textTheme.bodySmall?.copyWith(color: colors.textMuted),
            ),
          ],
          if (_word?['same_song_fallback'] == true || _word?['song_repeated'] == true) ...[
            const SizedBox(height: 8),
            Text(
              context.tr('same_song_fallback'),
              style: Theme.of(context).textTheme.bodySmall?.copyWith(color: colors.textMuted),
            ),
          ],
          const SizedBox(height: 4),
          WordFlipCard(
            height: cardHeight,
            canFlip: (lyric['snippet']?.toString().trim().isNotEmpty ?? false) ||
                (song['title']?.toString().trim().isNotEmpty ?? false),
            front: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                FittedBox(
                  fit: BoxFit.scaleDown,
                  alignment: Alignment.center,
                  child: Text(
                    (word['text'] as String? ?? '—'),
                    textAlign: TextAlign.center,
                    style: Theme.of(context).textTheme.displayLarge?.copyWith(
                          color: colors.accent,
                          fontSize: 46,
                          letterSpacing: studySpacing,
                        ),
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  showMeaning ? translation : context.tr('meaning_pending'),
                  textAlign: TextAlign.center,
                  style: Theme.of(context).textTheme.bodyLarge?.copyWith(
                        fontStyle: showMeaning ? FontStyle.normal : FontStyle.italic,
                        color: showMeaning ? null : colors.textMuted,
                      ),
                ),
                const Spacer(),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    if (ipaLabel.isNotEmpty)
                      Text(ipaLabel, style: Theme.of(context).textTheme.bodyLarge)
                    else
                      Text(
                        context.tr('ipa_pending'),
                        style: Theme.of(context).textTheme.bodyLarge?.copyWith(
                              fontStyle: FontStyle.italic,
                              color: colors.textMuted,
                            ),
                      ),
                    IconButton(
                      onPressed: word['text'] == null
                          ? null
                          : () => _speakWord(
                                word['text'] as String,
                                lang: _word?['language_code'] as String?,
                              ),
                      icon: Icon(
                        _speaking ? Icons.volume_up : Icons.volume_up_outlined,
                        size: 20,
                        color: colors.textMuted,
                      ),
                    ),
                  ],
                ),
                if ((word['part_of_speech']?.toString() ?? '').isNotEmpty)
                  Text(
                    word['part_of_speech'].toString().toUpperCase(),
                    textAlign: TextAlign.center,
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
              ],
            ),
            back: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  '${context.tr('found_in')} ${song['title'] ?? '—'} · ${song['artist'] ?? ''}',
                  style: TextStyle(
                    fontWeight: FontWeight.w800,
                    color: colors.textPrimary,
                    fontSize: 13,
                  ),
                ),
                const SizedBox(height: 14),
                Expanded(
                  child: Text.rich(
                    highlightLyricSpan(
                      snippet: lyric['snippet'] as String? ?? '',
                      colors: colors,
                      highlightWord: word['text'] as String?,
                      charStart: (lyric['char_start'] as num?)?.toInt(),
                      charEnd: (lyric['char_end'] as num?)?.toInt(),
                    ),
                    style: TextStyle(
                      fontSize: 18,
                      fontStyle: FontStyle.italic,
                      fontWeight: FontWeight.w700,
                      color: colors.textPrimary,
                      height: 1.35,
                    ),
                  ),
                ),
                if (lineSense.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text(
                    lineSense,
                    style: TextStyle(color: colors.textMuted, fontSize: 13, height: 1.3),
                  ),
                ],
                if ((lyric['timestamp']?.toString() ?? '').isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    lyric['timestamp'].toString(),
                    style: TextStyle(color: colors.textMuted, fontSize: 12),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 12),
          Wrap(
            alignment: WrapAlignment.center,
            spacing: 12,
            runSpacing: 12,
            children: [
              _LabeledRoundAction(
                filled: true,
                icon: _playingPreview ? Icons.pause : Icons.play_arrow,
                label: _playingPreview ? context.tr('pause') : context.tr('hear_it'),
                onTap: _togglePreview,
              ),
              _LabeledRoundAction(
                filled: false,
                icon: Icons.playlist_add,
                label: context.tr('playlist'),
                onTap: _addToPlaylist,
              ),
              _LabeledRoundAction(
                filled: false,
                icon: Icons.open_in_new,
                label: context.tr('spotify'),
                onTap: _openInSpotify,
              ),
              _LabeledRoundAction(
                filled: false,
                icon: Icons.ios_share,
                label: context.tr('share'),
                onTap: _share,
              ),
            ],
          ),
          const SizedBox(height: 16),
          if (ready != null) ...[
            Text(
              context.tr('n_ready', {'n': ready}),
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodySmall?.copyWith(color: colors.textMuted),
            ),
            const SizedBox(height: 8),
          ],
          OutlinedButton(
            onPressed: _nexting ? null : () => _load(next: true),
            style: OutlinedButton.styleFrom(
              foregroundColor: colors.accent,
              side: BorderSide(color: colors.accent),
              padding: const EdgeInsets.symmetric(vertical: 14),
            ),
            child: Text(_nexting ? context.tr('loading') : context.tr('next_word')),
          ),
          if (_error != null) ...[
            const SizedBox(height: 12),
            Text(_error!, textAlign: TextAlign.center, style: const TextStyle(color: Colors.red)),
            if (_errorReason == 'song_already_used') ...[
              const SizedBox(height: 12),
              CatalogExhaustedActions(
                changeStyleLabel: context.tr('catalog_change_style'),
                searchLabel: context.tr('catalog_search_song'),
                onChangeStyle: () => context.read<HomeNavigationController>().selectTab(
                      HomeNavigationController.settingsIndex,
                    ),
                onSearch: () => _searchFocus.requestFocus(),
              ),
            ],
          ],
          const SizedBox(height: 12),
          if (_stats != null || _dueCount > 0) ...[
            Wrap(
              alignment: WrapAlignment.center,
              spacing: 10,
              runSpacing: 10,
              children: [
                if (_stats != null)
                  _PracticeChip(
                    icon: Icons.local_fire_department,
                    label: context.trPlural(
                      'streak_days',
                      (_stats!['streak_days'] as num?)?.toInt() ?? 0,
                    ),
                  ),
                if (_stats != null)
                  _GoalChip(
                    today: (_stats!['today_words'] as num?)?.toInt() ?? 0,
                    goal: (_stats!['daily_goal'] as num?)?.toInt() ?? 1,
                    met: _stats!['today_goal_met'] == true,
                  ),
                if (_dueCount > 0)
                  ActionChip(
                    avatar: Icon(Icons.replay, size: 16, color: colors.accent),
                    label: Text(
                      context.trPlural('to_review', _dueCount),
                      style: TextStyle(
                        fontWeight: FontWeight.w700,
                        fontSize: 12,
                        color: colors.textPrimary,
                      ),
                    ),
                    onPressed: _openReview,
                    side: BorderSide(color: colors.border),
                    backgroundColor: colors.surface,
                  ),
              ],
            ),
            const SizedBox(height: 12),
          ],
          if (_shelf.isNotEmpty) ...[
            const SizedBox(height: 28),
            Text(context.tr('your_shelf').toUpperCase(), style: Theme.of(context).textTheme.titleSmall),
            const SizedBox(height: 12),
            SizedBox(
              height: 240,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: _shelf.length.clamp(0, 14),
                separatorBuilder: (_, _) => const SizedBox(width: 12),
                itemBuilder: (context, i) {
                  final item = _shelf[i];
                  final w = item['word'] is Map
                      ? Map<String, dynamic>.from(item['word'] as Map)
                      : <String, dynamic>{'text': item['word']?.toString()};
                  final songMap = item['song'] is Map
                      ? Map<String, dynamic>.from(item['song'] as Map)
                      : <String, dynamic>{
                          'title': item['title']?.toString(),
                          'artist': item['artist']?.toString(),
                        };
                  final lyricMap = item['lyric'] is Map
                      ? Map<String, dynamic>.from(item['lyric'] as Map)
                      : <String, dynamic>{};
                  final text = (w['text'] ?? item['text'] ?? '—').toString();
                  final translation =
                      (w['translation'] ?? item['translation'] ?? '').toString();
                  final phrase = (item['phrase'] ?? lyricMap['snippet'] ?? '').toString();
                  final title =
                      (item['title'] ?? songMap['title'] ?? '').toString();
                  final artist = (songMap['artist'] ?? '').toString();
                  final pos = (w['part_of_speech'] ?? '').toString();
                  final canFlip = phrase.trim().isNotEmpty || title.trim().isNotEmpty;
                  return SizedBox(
                    width: 180,
                    child: Column(
                      children: [
                        Expanded(
                          child: WordFlipCard(
                            height: 190,
                            compact: true,
                            showHint: false,
                            canFlip: canFlip,
                            front: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Row(
                                  children: [
                                    if (pos.isNotEmpty)
                                      Text(
                                        pos.toUpperCase(),
                                        style: TextStyle(
                                          fontSize: 9,
                                          fontWeight: FontWeight.w800,
                                          color: colors.accent,
                                        ),
                                      ),
                                    const Spacer(),
                                    if (canFlip)
                                      Icon(Icons.flip, size: 12, color: colors.textMuted),
                                  ],
                                ),
                                const Spacer(),
                                FittedBox(
                                  fit: BoxFit.scaleDown,
                                  alignment: Alignment.centerLeft,
                                  child: Text(
                                    text.toUpperCase(),
                                    style: TextStyle(
                                      fontWeight: FontWeight.w900,
                                      fontSize: 22,
                                      letterSpacing: studySpacing,
                                      color: colors.accent,
                                    ),
                                  ),
                                ),
                                if (translation.isNotEmpty)
                                  Text(
                                    translation,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(fontSize: 12, color: colors.textMuted),
                                  ),
                              ],
                            ),
                            back: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  [artist, title].where((s) => s.isNotEmpty).join(' · '),
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w800,
                                    color: colors.textPrimary,
                                  ),
                                ),
                                const SizedBox(height: 8),
                                Expanded(
                                  child: Text.rich(
                                    highlightLyricSpan(
                                      snippet: phrase,
                                      colors: colors,
                                      highlightWord: text,
                                      charStart: (lyricMap['char_start'] as num?)?.toInt(),
                                      charEnd: (lyricMap['char_end'] as num?)?.toInt(),
                                    ),
                                    maxLines: 5,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 13,
                                      letterSpacing: studySpacing,
                                      fontStyle: FontStyle.italic,
                                      fontWeight: FontWeight.w600,
                                      color: colors.textPrimary,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                        TextButton(
                          onPressed: () async {
                            await launchSpotifySong(
                              artist: artist,
                              title: title,
                              uri: songMap['spotify_uri']?.toString(),
                            );
                          },
                          child: Text(
                            'Open in Spotify',
                            style: TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w800,
                              color: colors.accent,
                            ),
                          ),
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
          ],
        ],
      ),
    );
            },
          ),
        ),
        if (_searchResults.isNotEmpty)
          ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 160),
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.symmetric(horizontal: 20),
              children: _searchResultTiles(colors),
            ),
          ),
        _reminderPrompt(colors),
        _songSearchDock(colors),
      ],
    );
  }

  Future<void> _syncReminder(Map<String, dynamic> payload) async {
    final ReminderController? reminder;
    try {
      reminder = context.read<ReminderController>();
    } on ProviderNotFoundException {
      return;
    }
    if (!reminder.enabled) return;

    final queue = payload['queue'] is Map
        ? Map<String, dynamic>.from(payload['queue'] as Map)
        : _queue;
    final nextPreview = queue?['next_preview'] is Map
        ? Map<String, dynamic>.from(queue!['next_preview'] as Map)
        : null;

    if (nextPreview != null) {
      final nextWord = (nextPreview['word']?.toString() ?? '').trim();
      final nextSong = (nextPreview['song_title']?.toString() ?? '').trim();
      final nextArtist = (nextPreview['song_artist']?.toString() ?? '').trim();
      if (nextWord.isNotEmpty) {
        final title = context.tr('reminder_next_word_title', {'word': nextWord});
        final body = (nextSong.isNotEmpty && nextArtist.isNotEmpty)
            ? context.tr('reminder_next_song_body', {'song': nextSong, 'artist': nextArtist})
            : (nextSong.isNotEmpty
                ? context.tr('reminder_next_song_only_body', {'song': nextSong})
                : context.tr('reminder_body'));
        await reminder.useWord(word: title, body: body);
        return;
      }
    }

    await reminder.useWord(
      word: context.tr('reminder_title'),
      body: context.tr('reminder_body'),
    );
  }

  ReminderController? _watchReminder() {
    try {
      return context.watch<ReminderController>();
    } on ProviderNotFoundException {
      return null;
    }
  }

  Widget _reminderPrompt(HarmonixColors colors) {
    final reminder = _watchReminder();
    if (reminder == null || _word == null || reminder.promptShown || reminder.enabled) {
      return const SizedBox.shrink();
    }
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
      child: Material(
        color: colors.surface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: BorderSide(color: colors.border),
        ),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                context.tr('reminder_prompt'),
                style: TextStyle(color: colors.textPrimary, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 4),
              Row(
                children: [
                  TextButton(
                    onPressed: () => reminder.markPromptShown(),
                    child: Text(context.tr('reminder_prompt_no')),
                  ),
                  const Spacer(),
                  FilledButton(
                    style: FilledButton.styleFrom(
                      backgroundColor: colors.accent,
                      foregroundColor: colors.onAccent,
                    ),
                    onPressed: () async {
                      final ok = await reminder.enable(
                        title: context.tr('reminder_title'),
                        body: context.tr('reminder_body'),
                      );
                      if (!mounted) return;
                      await reminder.markPromptShown();
                      if (!ok && mounted) {
                        ScaffoldMessenger.of(context).showSnackBar(
                          SnackBar(content: Text(context.tr('reminder_permission_denied'))),
                        );
                      }
                    },
                    child: Text(context.tr('reminder_prompt_yes')),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _songSearchDock(HarmonixColors colors) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 4, 20, 10),
      child: Container(
        padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
        decoration: BoxDecoration(
          color: HarmonixColors.brand,
          borderRadius: BorderRadius.circular(20),
        ),
        child: TextField(
          controller: _searchQuery,
          focusNode: _searchFocus,
          style: const TextStyle(color: Color(0xFF0C1210)),
          decoration: InputDecoration(
            filled: true,
            fillColor: Colors.white,
            isDense: true,
            hintText: context.tr('search_hint'),
            hintStyle: const TextStyle(color: Color(0xFF9AABA0)),
            prefixIcon: const Icon(Icons.search, color: Color(0xFF7A8A80)),
            suffixIcon: IconButton(
              onPressed: _searching ? null : _search,
              icon: _searching
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.arrow_forward, color: HarmonixColors.brand),
            ),
            border: OutlineInputBorder(
              borderRadius: BorderRadius.circular(999),
              borderSide: BorderSide.none,
            ),
          ),
          onSubmitted: (_) => _search(),
        ),
      ),
    );
  }

  List<Widget> _searchResultTiles(HarmonixColors colors) {
    return [
      Text(
        context.tr('search_intro'),
        style: Theme.of(context).textTheme.bodySmall?.copyWith(color: colors.textMuted),
      ),
      ..._searchResults.map((raw) {
        final item = raw as Map<String, dynamic>;
        final title = item['title']?.toString() ?? 'Track';
        final artist = item['artist'] is Map
            ? (item['artist'] as Map)['name']?.toString()
            : item['artist']?.toString();
        final id = item['id']?.toString();
        final busy = _pickingTrackId != null;
        final isThis = _pickingTrackId == id;
        return ListTile(
          contentPadding: EdgeInsets.zero,
          leading: Icon(Icons.music_note, color: colors.accent),
          title: Text(title, style: const TextStyle(fontWeight: FontWeight.w700)),
          subtitle: Text(
            isThis ? context.tr('creating_word') : (artist ?? ''),
          ),
          trailing: id == null
              ? null
              : isThis
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          context.tr('learn_word').toUpperCase(),
                          style: TextStyle(
                            fontSize: 10,
                            fontWeight: FontWeight.w800,
                            color: colors.accent,
                          ),
                        ),
                        IconButton(
                          tooltip: context.tr('open_in_spotify'),
                          icon: const Icon(Icons.open_in_new, size: 18),
                          onPressed: () async {
                            final uri = Uri.parse(
                              spotifyOpenUrlForSong(artist: artist ?? '', title: title),
                            );
                            if (await canLaunchUrl(uri)) {
                              await launchUrl(uri, mode: LaunchMode.externalApplication);
                            }
                          },
                        ),
                      ],
                    ),
          onTap: id == null || busy
              ? null
              : () => _learnFromTrack(id, title: title, artist: artist),
        );
      }),
    ];
  }
}

class _LabeledRoundAction extends StatelessWidget {
  const _LabeledRoundAction({
    required this.filled,
    required this.icon,
    required this.label,
    required this.onTap,
  });

  final bool filled;
  final IconData icon;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = HarmonixColors.of(context);
    return Column(
      children: [
        Material(
          color: filled ? colors.accent : colors.surface,
          shape: const CircleBorder(),
          elevation: filled ? 2 : 0,
          child: InkWell(
            customBorder: const CircleBorder(),
            onTap: onTap,
            child: Container(
              width: filled ? 64 : 56,
              height: filled ? 64 : 56,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                border: filled ? null : Border.all(color: colors.textPrimary, width: 1.5),
              ),
              child: Icon(
                icon,
                color: filled ? colors.onAccent : colors.textPrimary,
                size: filled ? 32 : 24,
              ),
            ),
          ),
        ),
        const SizedBox(height: 6),
        Text(
          label,
          style: TextStyle(
            fontSize: 11,
            fontWeight: FontWeight.w700,
            color: colors.textMuted,
          ),
        ),
      ],
    );
  }
}

class _PracticeChip extends StatelessWidget {
  const _PracticeChip({required this.icon, required this.label});
  final IconData icon;
  final String label;

  @override
  Widget build(BuildContext context) {
    final colors = HarmonixColors.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: colors.surface,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: colors.border),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 14, color: colors.accent),
          const SizedBox(width: 6),
          Text(
            label.toUpperCase(),
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w800,
              letterSpacing: 0.8,
              color: colors.textPrimary,
            ),
          ),
        ],
      ),
    );
  }
}

class _GoalChip extends StatelessWidget {
  const _GoalChip({required this.today, required this.goal, required this.met});
  final int today;
  final int goal;
  final bool met;

  @override
  Widget build(BuildContext context) {
    final colors = HarmonixColors.of(context);
    final pct = goal <= 0 ? 0.0 : (today / goal).clamp(0.0, 1.0);
    return Container(
      width: 148,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: colors.surface,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: colors.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(Icons.flag_outlined, size: 12, color: colors.textMuted),
              const SizedBox(width: 4),
              Text(
                context.tr('today').toUpperCase(),
                style: TextStyle(fontSize: 10, fontWeight: FontWeight.w800, color: colors.textMuted),
              ),
              const Spacer(),
              Text(
                '$today/$goal',
                style: TextStyle(fontSize: 10, fontWeight: FontWeight.w800, color: colors.textMuted),
              ),
            ],
          ),
          const SizedBox(height: 4),
          ClipRRect(
            borderRadius: BorderRadius.circular(999),
            child: LinearProgressIndicator(
              value: pct,
              minHeight: 4,
              backgroundColor: colors.border,
              color: met ? colors.accent : colors.textMuted,
            ),
          ),
        ],
      ),
    );
  }
}
