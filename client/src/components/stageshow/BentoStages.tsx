/* eslint-disable @next/next/no-img-element */
'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Flame, Music2, Search, Share2, Smartphone, Watch, Globe } from 'lucide-react';
import {
  Badge,
  Bar,
  Button,
  Connector,
  Count,
  Icon,
  LockScreen,
  Notification,
  Phone,
  Stage,
  Text,
} from './kit';
import type { Act, Rect } from './kit';
import { useStageTheme } from './useStageTheme';
import './harmonix-look.css';

function usePictureWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [w, setW] = useState(340);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setW(next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return [ref, w];
}

/* ---------------- Tile 1: 3-Choice Review Round ---------------- */

interface ReviewState {
  picked: boolean;
  score: number;
}

async function runReviewScript(a: Act<ReviewState>) {
  a.mark('pick');
  await a.wait(700);
  await a.click('choice-right');
  await a.set({ picked: true, score: 5 });
  await a.wait(2800);
  await a.set({ picked: false, score: 4 });
  await a.wait(700);
}

function ReviewTile({ theme }: { theme: 'light' | 'dark' }) {
  const [pictureRef, width] = usePictureWidth();

  return (
    <article className="hx-tile hx-tile--wide">
      <div ref={pictureRef} className="hx-tile-picture look-harmonix">
        <Stage<ReviewState>
          width={Math.max(width, 320)}
          height={224}
          theme={theme}
          initial={{ picked: false, score: 4 }}
          poster={{ picked: true, score: 5 }}
          script={runReviewScript}
          play="loop"
          cursor={{ at: { x: 260, y: 180 }, style: 'circle', ripple: true, idle: 3000 }}
        >
          {(s) => (
            <div className="hx-review-card">
              <div className="hx-review-head">
                <div>
                  <p className="hx-eyebrow">What does this mean?</p>
                  <div className="hx-review-word">culpa</div>
                </div>
                <div className="hx-review-score">
                  <span>
                    <Count value={s.score} />
                    <span aria-hidden="true">/</span>
                    <span>5</span>
                  </span>
                  {s.picked ? (
                    <Badge tone="success" icon={<Icon name="check" filled size={12} />}>
                      Next in 6d
                    </Badge>
                  ) : (
                    <Badge tone="neutral">Round 5</Badge>
                  )}
                </div>
              </div>

              <div className="hx-review-choices">
                <div className="hx-choice-btn" data-target="choice-right" data-picked={s.picked || undefined}>
                  <span>blame, fault</span>
                  {s.picked ? (
                    <Icon name="check" filled size={14} />
                  ) : (
                    <span className="hx-choice-tag">A</span>
                  )}
                </div>
                <div className="hx-choice-btn">
                  <span>doubt</span>
                  <span className="hx-choice-tag">B</span>
                </div>
                <div className="hx-choice-btn">
                  <span>a singing toaster</span>
                  <span className="hx-choice-tag">C</span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 2 }} aria-hidden>
                <Bar w={96} h={5} tone={2} />
                <Bar w={64} h={5} tone={1} />
              </div>
            </div>
          )}
        </Stage>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Three-choice review that sticks</h3>
        <p className="hx-tile-desc">
          Pick the real gloss against a close distractor and a playful wild card, scored automatically with spaced repetition.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 2: Six Languages Stat ---------------- */

function LanguagesTile() {
  const [seen, setSeen] = useState(false);
  const elRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = elRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true);
          io.disconnect();
        }
      },
      { threshold: 0.2 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <article ref={elRef} className="hx-tile hx-tile--forest">
      <div className="hx-tile-picture">
        <div className="hx-stat-stage">
          <div>
            <div className="hx-stat-big">
              <Count value={seen ? 6 : 1} />
            </div>
            <div className="hx-stat-sub">Localized &amp; lyric languages</div>
          </div>

          <div className="hx-lang-pills">
            {['ES', 'FR', 'DE', 'IT', 'PT', 'EN'].map((code) => (
              <span key={code} className="hx-lang-pill">
                {code}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Six languages, localized UI</h3>
        <p className="hx-tile-desc">
          Spanish, French, German, Italian, Portuguese, and English—matched against synced lyrics with auto-detected app language.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 3: Search Any Song ---------------- */

interface SearchState {
  picked: boolean;
}

async function runSearchScript(a: Act<SearchState>) {
  await a.wait(650);
  await a.click('search-result');
  await a.set({ picked: true });
  await a.wait(2600);
  await a.set({ picked: false });
  await a.wait(750);
}

function SongSearchTile({ theme }: { theme: 'light' | 'dark' }) {
  const [pictureRef, width] = usePictureWidth();

  return (
    <article className="hx-tile">
      <div ref={pictureRef} className="hx-tile-picture look-harmonix">
        <Stage<SearchState>
          width={Math.max(width, 280)}
          height={224}
          theme={theme}
          initial={{ picked: false }}
          poster={{ picked: true }}
          script={runSearchScript}
          play="loop"
          cursor={{ at: { x: 210, y: 120 }, style: 'circle', ripple: true, idle: 2600 }}
        >
          {(s) => (
            <div className="hx-search-stage">
              <div className="hx-search-box">
                <div className="hx-search-pill">
                  <Search size={12} strokeWidth={2.4} aria-hidden />
                  <span>Vivir Mi Vida</span>
                </div>

                <div
                  className="hx-search-row"
                  data-target="search-result"
                  data-picked={s.picked || undefined}
                >
                  <div className="hx-search-row-left">
                    <div className="hx-search-art">
                      <Music2 size={12} strokeWidth={2.2} aria-hidden />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div className="hx-search-title">Vivir Mi Vida</div>
                      <div className="hx-search-artist">Marc Anthony</div>
                    </div>
                  </div>
                  <span className="hx-search-cta">{s.picked ? 'READY' : 'LEARN WORD'}</span>
                </div>

                <div className="hx-search-extracted" data-show={s.picked || undefined}>
                  <span className="hx-search-word">sue&ntilde;o</span>
                  <span className="hx-search-gloss">&middot; dream</span>
                  <Badge tone="success" icon={<Icon name="check" filled size={11} />}>
                    Card ready
                  </Badge>
                </div>
              </div>
            </div>
          )}
        </Stage>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Search any song you love</h3>
        <p className="hx-tile-desc">
          Search tracks on demand and turn a verified lyric line into a new Word of the Day card anytime.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 4: Native Pronunciation ---------------- */

interface PronounceState {
  speaking: boolean;
}

const BAR_IDLE = [8, 12, 9, 14, 10, 12, 8];
const BAR_ACTIVE = [16, 26, 20, 28, 22, 18, 14];

async function runPronounceScript(a: Act<PronounceState>) {
  await a.wait(650);
  await a.click('speak-btn');
  await a.set({ speaking: true });
  await a.wait(2200);
  await a.set({ speaking: false });
  await a.wait(900);
}

function PronounceTile({ theme }: { theme: 'light' | 'dark' }) {
  const [pictureRef, width] = usePictureWidth();

  return (
    <article className="hx-tile">
      <div ref={pictureRef} className="hx-tile-picture look-harmonix">
        <Stage<PronounceState>
          width={Math.max(width, 280)}
          height={224}
          theme={theme}
          initial={{ speaking: false }}
          poster={{ speaking: true }}
          script={runPronounceScript}
          play="loop"
          cursor={{ at: { x: 190, y: 150 }, style: 'circle', ripple: true, idle: 2600 }}
        >
          {(s) => (
            <div className="hx-pronounce-card">
              <div className="hx-review-head">
                <div>
                  <p className="hx-eyebrow">Studio pronunciation</p>
                  <div className="hx-review-word" style={{ fontSize: 28 }}>
                    sue&ntilde;o
                  </div>
                </div>
                <Badge tone="neutral">/&#712;swe.&#626;o/</Badge>
              </div>

              <div className="hx-wave-bars" data-active={s.speaking || undefined} aria-hidden>
                {BAR_IDLE.map((h, i) => (
                  <span
                    key={i}
                    className="hx-wave-bar"
                    style={{ height: s.speaking ? BAR_ACTIVE[i] : h }}
                  />
                ))}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Button
                  data-target="speak-btn"
                  variant="primary"
                  size="small"
                  icon={<Icon name={s.speaking ? 'pause' : 'play'} filled size={12} />}
                >
                  {s.speaking ? 'Speaking' : 'Pronounce'}
                </Button>
                <Badge tone={s.speaking ? 'success' : 'neutral'}>30s preview</Badge>
              </div>
            </div>
          )}
        </Stage>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Isolated voice, then the track</h3>
        <p className="hx-tile-desc">
          Hear studio Kokoro &amp; Pocket-TTS pronunciation (plus selectable voice gender), then play the 30-second song clip.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 5: Shareable Word Postcards ---------------- */

interface PostcardState {
  shared: boolean;
}

async function runPostcardScript(a: Act<PostcardState>) {
  await a.wait(650);
  await a.click('postcard-share');
  await a.set({ shared: true });
  await a.wait(2500);
  await a.set({ shared: false });
  await a.wait(750);
}

function PostcardTile({ theme }: { theme: 'light' | 'dark' }) {
  const [pictureRef, width] = usePictureWidth();

  return (
    <article className="hx-tile">
      <div ref={pictureRef} className="hx-tile-picture look-harmonix">
        <Stage<PostcardState>
          width={Math.max(width, 280)}
          height={224}
          theme={theme}
          initial={{ shared: false }}
          poster={{ shared: true }}
          script={runPostcardScript}
          play="loop"
          cursor={{ at: { x: 200, y: 170 }, style: 'circle', ripple: true, idle: 2600 }}
        >
          {(s) => (
            <div className="hx-postcard-wrap">
              <div className="hx-postcard" data-shared={s.shared || undefined}>
                <div className="hx-postcard-top">
                  <img src="/logo-mark.png" alt="Harmonix" className="hx-postcard-logo" />
                  <span className="hx-postcard-tag">WORD POSTCARD</span>
                </div>
                <div className="hx-postcard-word">culpa</div>
                <div className="hx-postcard-meaning">blame, fault &middot; NOUN</div>
                <p className="hx-postcard-quote">&ldquo;&hellip;&eacute;chame la culpa&rdquo;</p>
              </div>

              <div className="hx-postcard-foot">
                <Button
                  data-target="postcard-share"
                  variant="secondary"
                  size="small"
                  icon={<Share2 size={11} strokeWidth={2.2} aria-hidden />}
                >
                  {s.shared ? 'Shared PNG' : 'Share card'}
                </Button>
                <Badge tone={s.shared ? 'success' : 'neutral'} icon={s.shared ? <Icon name="check" filled size={11} /> : undefined}>
                  {s.shared ? 'Postcard PNG ready' : 'PNG + Link'}
                </Badge>
              </div>
            </div>
          )}
        </Stage>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Shareable word postcards</h3>
        <p className="hx-tile-desc">
          Turn any daily word into a formatted postcard PNG with its lyric attribution and public share link.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 6: Smart Daily Reminder ---------------- */

function ReminderTile({ theme }: { theme: 'light' | 'dark' }) {
  const [pictureRef, width] = usePictureWidth();

  return (
    <article className="hx-tile">
      <div ref={pictureRef} className="hx-tile-picture look-harmonix">
        <Stage
          width={Math.max(width, 280)}
          height={224}
          theme={theme}
          play="once"
        >
          {() => (
            <Phone
              width={248}
              frame="android"
              dark
              wallpaper="radial-gradient(120% 70% at 30% 0%, rgba(61,207,122,0.28), transparent 60%), linear-gradient(175deg, #0b2419 0%, #091510 55%, #070b09 100%)"
              className="hx-reminder-phone"
              time="19:00"
            >
              <LockScreen size="satellite" stack="top" time="19:00" date="Daily Reminder">
                <Notification
                  icon={<img src="/logo-mark.png" alt="" className="hx-notif-img" />}
                  title="New word waiting: libertad"
                  body="Discover “Rayando el Sol” — Maná"
                  time="now"
                />
              </LockScreen>
            </Phone>
          )}
        </Stage>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Next-word daily reminders</h3>
        <p className="hx-tile-desc">
          Notifications preview the next queued word and upcoming song waiting for you so practice takes just one minute.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 7: Library & Spotify Sync Diagram ---------------- */

const SYNC_SONGS = [
  'Échame La Culpa',
  'La Vie en Rose',
  'Vivir Mi Vida',
];

function LibrarySyncTile({ theme }: { theme: 'light' | 'dark' }) {
  const [pictureRef, width] = usePictureWidth();

  return (
    <article className="hx-tile">
      <div ref={pictureRef} className="hx-tile-picture look-harmonix">
        <Stage<{ drawn: boolean }>
          width={Math.max(width, 280)}
          height={224}
          theme={theme}
          initial={{ drawn: false }}
          poster={{ drawn: true }}
          play="once"
          script={async (a) => {
            await a.wait(280);
            await a.set({ drawn: true });
          }}
        >
          {(s, rect) => {
            const rightEdge = (r: Rect) => ({ x: r.x + r.width, y: r.y + r.height / 2 });
            const leftEdge = (r: Rect) => ({ x: r.x, y: r.y + r.height / 2 });
            const hub = rect('sync-hub');
            return (
              <>
                <div className="hx-sync-rows">
                  {SYNC_SONGS.map((song, idx) => (
                    <div key={song} className="hx-sync-chip" data-target={`sync-song-${idx}`}>
                      <Icon name="heart" filled size={11} />
                      <Text>{song}</Text>
                    </div>
                  ))}
                </div>

                <div className="hx-sync-hub" data-target="sync-hub">
                  <div className="hx-sync-hub-icons">
                    <img src="/logo-mark.png" alt="Harmonix" style={{ width: 20, height: 20, borderRadius: 5 }} />
                    <Icon name="arrow" size={12} />
                    <img src="/spotify-logo.svg" alt="Spotify" style={{ width: 20, height: 20 }} />
                  </div>
                  <Badge tone="success">Synced</Badge>
                </div>

                {hub &&
                  SYNC_SONGS.map((song, idx) => {
                    const from = rect(`sync-song-${idx}`);
                    return from ? (
                      <Connector
                        key={song}
                        from={rightEdge(from)}
                        to={leftEdge(hub)}
                        route="step"
                        show={s.drawn}
                      />
                    ) : null;
                  })}
              </>
            );
          }}
        </Stage>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Library &amp; optional Spotify export</h3>
        <p className="hx-tile-desc">
          Save songs into Harmonix playlists, revisit recent words on your shelf, and export straight to Spotify.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 8: Style, CEFR Level & Devices ---------------- */

interface StyleState {
  rockSelected: boolean;
}

async function runStyleScript(a: Act<StyleState>) {
  await a.wait(700);
  await a.click('style-rock');
  await a.set({ rockSelected: true });
  await a.wait(2500);
  await a.set({ rockSelected: false });
  await a.wait(700);
}

function PlatformsStyleTile({ theme }: { theme: 'light' | 'dark' }) {
  const [pictureRef, width] = usePictureWidth();

  return (
    <article className="hx-tile hx-tile--tablet-wide">
      <div ref={pictureRef} className="hx-tile-picture look-harmonix">
        <Stage<StyleState>
          width={Math.max(width, 280)}
          height={224}
          theme={theme}
          initial={{ rockSelected: false }}
          poster={{ rockSelected: true }}
          script={runStyleScript}
          play="loop"
          cursor={{ at: { x: 180, y: 120 }, style: 'circle', ripple: true, idle: 2600 }}
        >
          {(s) => (
            <div className="hx-style-card">
              <div className="hx-style-top">
                <span className="hx-eyebrow">Style &amp; CEFR Level</span>
                <span className="hx-style-streak">
                  <Flame size={11} strokeWidth={2.2} aria-hidden />
                  <span>9d &middot; 8/10</span>
                </span>
              </div>

              <div className="hx-style-chips">
                <span className="hx-chip-item" data-active={!s.rockSelected || undefined}>Pop</span>
                <span
                  className="hx-chip-item"
                  data-target="style-rock"
                  data-active={s.rockSelected || undefined}
                >
                  Rock
                </span>
                <span className="hx-chip-item">Hip-Hop</span>
                <span className="hx-chip-item">Reggaeton</span>
              </div>

              <div className="hx-level-row">
                <span className="hx-level-pill">Easy</span>
                <span className="hx-level-pill" data-active="true">Medium</span>
                <span className="hx-level-pill">Hard</span>
              </div>

              <div className="hx-device-row">
                <span className="hx-device-badge">
                  <Globe size={11} strokeWidth={2.2} aria-hidden />
                  <span>Web</span>
                </span>
                <span className="hx-device-badge">
                  <Smartphone size={11} strokeWidth={2.2} aria-hidden />
                  <span>Android Offline</span>
                </span>
                <span className="hx-device-badge">
                  <Watch size={11} strokeWidth={2.2} aria-hidden />
                  <span>Wear OS</span>
                </span>
              </div>
            </div>
          )}
        </Stage>
      </div>

      <div className="hx-tile-copy">
        <h3 className="hx-tile-title">Your style, level &amp; devices</h3>
        <p className="hx-tile-desc">
          Filter by music style and CEFR difficulty with streaks, achievements, offline Android last-word cache, and Wear OS.
        </p>
      </div>
    </article>
  );
}

export function BentoStages() {
  const theme = useStageTheme();

  return (
    <div className="hx-bento-grid">
      <ReviewTile theme={theme} />
      <LanguagesTile />
      <SongSearchTile theme={theme} />
      <PronounceTile theme={theme} />
      <PostcardTile theme={theme} />
      <ReminderTile theme={theme} />
      <LibrarySyncTile theme={theme} />
      <PlatformsStyleTile theme={theme} />
    </div>
  );
}
