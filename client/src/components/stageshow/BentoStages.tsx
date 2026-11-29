/* eslint-disable @next/next/no-img-element */
'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
                    <Count value={s.score} /> / 5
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
  const [ref, setSeen] = useState(false);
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
              <Count value={ref ? 6 : 1} />
            </div>
            <div className="hx-stat-sub">Verified languages</div>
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
        <h3 className="hx-tile-title">Six languages, real lyric lines</h3>
        <p className="hx-tile-desc">
          Spanish, French, German, Italian, Portuguese, and English—matched against synced lyrics before you ever see them.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 3: Native Pronunciation ---------------- */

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
                    sueño
                  </div>
                </div>
                <Badge tone="neutral">/ˈswe.ɲo/</Badge>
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
          Hear clean pronunciation from Kokoro &amp; Pocket-TTS first, then play the 30-second song clip right around the lyric.
        </p>
      </div>
    </article>
  );
}

/* ---------------- Tile 4: Smart Daily Reminder ---------------- */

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

/* ---------------- Tile 5: Library & Spotify Sync Diagram ---------------- */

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
          Save songs into Harmonix playlists, jump straight to recent words, and export straight to your Spotify account.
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
      <PronounceTile theme={theme} />
      <ReminderTile theme={theme} />
      <LibrarySyncTile theme={theme} />
    </div>
  );
}
