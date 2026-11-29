/* eslint-disable @next/next/no-img-element */
'use client';

import {
  Check,
  ExternalLink,
  Flame,
  FolderPlus,
  Music2,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Share2,
  Sparkles,
  Target,
  Volume2,
} from 'lucide-react';
import {
  Icon,
  LockScreen,
  Notification,
  Phone,
  Stage,
  Toast,
  Window,
} from './kit';
import type { Act } from './kit';
import { useStageTheme } from './useStageTheme';
import './harmonix-look.css';

interface HeroState {
  speaking: boolean;
  flipped: boolean;
  playing: boolean;
  saved: boolean;
  notified: boolean;
}

const INITIAL: HeroState = {
  speaking: false,
  flipped: false,
  playing: false,
  saved: false,
  notified: false,
};

const POSTER: HeroState = {
  speaking: false,
  flipped: true,
  playing: true,
  saved: true,
  notified: true,
};

const REMINDER_WALLPAPER =
  'radial-gradient(120% 70% at 30% 0%, rgba(61,207,122,0.28), transparent 60%), linear-gradient(175deg, #0b2419 0%, #091510 55%, #070b09 100%)';

async function runHeroScript(a: Act<HeroState>) {
  a.mark('speak');
  await a.wait(500);
  await a.click('speak');
  await a.set({ speaking: true });
  await a.wait(550);
  await a.set({ speaking: false });

  a.mark('flip');
  await a.click('flip');
  await a.set({ flipped: true });
  await a.wait(700);

  a.mark('hear');
  await a.click('hear');
  await a.set({ playing: true });
  await a.wait(550);

  a.mark('save');
  await a.click('save');
  await a.set({ saved: true });
  await a.wait(450);
  await a.set({ notified: true });

  a.mark('payoff');
  await a.wait(3000);
  await a.set({
    speaking: false,
    flipped: false,
    playing: false,
    saved: false,
    notified: false,
  });
  await a.wait(650);
}

function DailyWordInner({ s, compact = false }: { s: HeroState; compact?: boolean }) {
  return (
    <div className="hx-wotd-shell" data-compact={compact || undefined}>
      <div className="hx-wotd-topbar">
        <div className="hx-wotd-title-wrap">
          <Sparkles className="hx-wotd-sparkle" size={12} strokeWidth={2.2} aria-hidden />
          <span className="hx-wotd-label">WORD OF THE DAY</span>
          <span className="hx-wotd-ready">5 READY</span>
        </div>
        <div className="hx-wotd-next">
          <RefreshCw size={11} strokeWidth={2.2} aria-hidden />
          <span>NEXT WORD</span>
        </div>
      </div>

      <p className="hx-wotd-queue">5 queued &mdash; next word is instant.</p>

      <div className="hx-wotd-body">
        <div className="hx-wotd-card" data-target="flip" data-flipped={s.flipped}>
          {!s.flipped ? (
            <div className="hx-wotd-front">
              <div className="hx-wotd-word">culpa</div>
              <div className="hx-wotd-meta-wrap">
                <div className="hx-wotd-meta">
                  <span className="hx-wotd-ipa">/&#712;kul.pa/</span>
                  <span
                    className="hx-wotd-speak"
                    data-target="speak"
                    data-speaking={s.speaking || undefined}
                  >
                    <Volume2 size={13} strokeWidth={2.2} aria-hidden />
                  </span>
                  <span className="hx-wotd-pill">NOUN</span>
                  <span className="hx-wotd-meaning">blame, fault</span>
                  <span className="hx-wotd-pill hx-wotd-pill--muted">EN</span>
                </div>
                <p className="hx-wotd-flip-hint">
                  <RotateCw size={10} strokeWidth={2.4} aria-hidden />
                  <span>TAP FOR CONTEXT</span>
                </p>
              </div>
            </div>
          ) : (
            <div className="hx-wotd-back">
              <p className="hx-wotd-flip-hint">
                <RotateCw size={10} strokeWidth={2.4} aria-hidden />
                <span>TAP TO FLIP BACK</span>
              </p>
              <div className="hx-wotd-back-body">
                <div className="hx-wotd-credit">
                  <Music2 size={11} strokeWidth={2.2} aria-hidden />
                  <span>FOUND IN &Eacute;chame La Culpa &middot; Luis Fonsi &amp; Demi Lovato</span>
                </div>
                <blockquote className="hx-wotd-quote">
                  &ldquo;No eres t&uacute;, soy yo, <mark className="hx-lyric-mark">&eacute;chame la culpa</mark>&rdquo;
                </blockquote>
                <p className="hx-wotd-timing">WORD AROUND 0:42 &middot; 0:30 PREVIEW</p>
              </div>
            </div>
          )}
        </div>

        <div className="hx-wotd-actions">
          <div
            className="hx-wotd-btn hx-wotd-btn--primary"
            data-target="hear"
            data-active={s.playing || undefined}
          >
            {s.playing ? (
              <Pause size={11} strokeWidth={2.4} aria-hidden />
            ) : (
              <Play size={11} strokeWidth={2.4} aria-hidden />
            )}
            <span>{s.playing ? 'PAUSE' : 'HEAR IT'}</span>
          </div>
          <div className="hx-wotd-btn hx-wotd-btn--dark" data-target="share">
            <Share2 size={11} strokeWidth={2.2} aria-hidden />
            <span>SHARE</span>
          </div>
          <div
            className="hx-wotd-btn hx-wotd-btn--dark"
            data-target="save"
            data-saved={s.saved || undefined}
          >
            {s.saved ? (
              <Check size={11} strokeWidth={2.4} aria-hidden />
            ) : (
              <FolderPlus size={11} strokeWidth={2.2} aria-hidden />
            )}
            <span>{s.saved ? 'SAVED' : 'SAVE'}</span>
          </div>
          <div className="hx-wotd-btn hx-wotd-btn--spotify">
            <ExternalLink size={11} strokeWidth={2.2} aria-hidden />
            <span>SPOTIFY</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function PracticeStrip({ compact = false }: { compact?: boolean }) {
  return (
    <div className="hx-practice-strip" data-compact={compact || undefined}>
      <div className="hx-practice-pill">
        <Flame size={11} strokeWidth={2.2} className="hx-practice-icon" aria-hidden />
        <span>9 DAYS</span>
      </div>
      <div className="hx-practice-pill hx-practice-pill--goal">
        <div className="hx-goal-top">
          <span className="hx-goal-label">
            <Target size={10} strokeWidth={2.2} aria-hidden />
            <span>TODAY</span>
          </span>
          <span>8/10</span>
        </div>
        <div className="hx-goal-track">
          <div className="hx-goal-fill" style={{ width: '80%' }} />
        </div>
      </div>
      <span className="hx-practice-link">1 WORD TO REVIEW TODAY &rarr;</span>
    </div>
  );
}

export function HeroStage() {
  const theme = useStageTheme();

  return (
    <div className="hx-hero-stage-wrap look-harmonix">
      <Stage<HeroState>
        width={680}
        height={476}
        compact={{ below: 580, width: 358, height: 472 }}
        theme={theme}
        initial={INITIAL}
        poster={POSTER}
        script={runHeroScript}
        play="loop"
        cursor={{
          at: { wide: { x: 420, y: 310 }, compact: { x: 248, y: 310 } },
          style: 'circle',
          ripple: true,
          idle: 3500,
        }}
      >
        {(s, _rect, layout) =>
          layout === 'wide' ? (
            <>
              <Window
                url="harmonix.peeporunclub.co.uk/discover"
                urlShape="pill"
                chrome="native"
                className="hx-hero-window"
              >
                <div className="hx-discover-canvas">
                  <DailyWordInner s={s} />
                  <PracticeStrip />
                </div>

                <div className="hx-toast-anchor">
                  <Toast show={s.saved} icon={<Icon name="check" filled size={14} />}>
                    Saved to &ldquo;Spanish Rock&rdquo;
                  </Toast>
                </div>
              </Window>

              <Phone
                width={204}
                frame="android"
                dark
                wallpaper={REMINDER_WALLPAPER}
                className="hx-hero-phone"
                time="19:00"
              >
                <LockScreen
                  size="satellite"
                  stack="top"
                  time="19:00"
                  date="Daily Reminder"
                >
                  <div className="hx-notif-wrap" data-show={s.notified || undefined}>
                    <Notification
                      icon={<img src="/logo-mark.png" alt="" className="hx-notif-img" />}
                      title="New word waiting: sueño"
                      body="Discover “Vivir Mi Vida” in 1 min"
                      time="now"
                    />
                  </div>
                </LockScreen>
              </Phone>
            </>
          ) : (
            <Phone
              width={326}
              frame="android"
              dark={theme === 'dark'}
              className="hx-compact-phone"
              time="19:00"
            >
              <div className="hx-compact-body">
                <DailyWordInner s={s} compact />
                <PracticeStrip compact />
                <div className="hx-toast-anchor" style={{ bottom: 16 }}>
                  <Toast show={s.saved} icon={<Icon name="check" filled size={14} />}>
                    Saved to playlist
                  </Toast>
                </div>
              </div>
            </Phone>
          )
        }
      </Stage>
    </div>
  );
}
