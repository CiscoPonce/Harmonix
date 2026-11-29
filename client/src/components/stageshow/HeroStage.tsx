/* eslint-disable @next/next/no-img-element */
'use client';

import {
  Badge,
  Bar,
  Button,
  Icon,
  LockScreen,
  Meter,
  Notification,
  Phone,
  Row,
  Stage,
  Toast,
  Window,
} from './kit';
import type { Act } from './kit';
import { useStageTheme } from './useStageTheme';
import './harmonix-look.css';

interface HeroState {
  playing: boolean;
  progress: number;
  flipped: boolean;
  saved: boolean;
  notified: boolean;
}

const INITIAL: HeroState = {
  playing: false,
  progress: 0.18,
  flipped: false,
  saved: false,
  notified: false,
};

const POSTER: HeroState = {
  playing: true,
  progress: 0.56,
  flipped: true,
  saved: true,
  notified: true,
};

const REMINDER_WALLPAPER =
  'radial-gradient(120% 70% at 30% 0%, rgba(61,207,122,0.28), transparent 60%), linear-gradient(175deg, #0b2419 0%, #091510 55%, #070b09 100%)';

const QUEUE_FILLERS = [
  { w: 132, sub: 86, badge: 44 },
  { w: 108, sub: 74, badge: 44 },
  { w: 124, sub: 92, badge: 44 },
];

async function runHeroScript(a: Act<HeroState>) {
  a.mark('hear');
  await a.wait(650);
  await a.click('hear');
  await a.set({ playing: true, progress: 0.42 });
  await a.wait(600);

  a.mark('flip');
  await a.click('flip');
  await a.set({ flipped: true, progress: 0.56 });
  await a.wait(850);

  a.mark('save');
  await a.click('save');
  await a.set({ saved: true, progress: 0.72 });
  await a.wait(450);
  await a.set({ notified: true });

  a.mark('payoff');
  await a.wait(3200);
  await a.set({
    playing: false,
    progress: 0.18,
    flipped: false,
    saved: false,
    notified: false,
  });
  await a.wait(700);
}

function WordCardInner({ s }: { s: HeroState }) {
  return (
    <div className="hx-word-card" data-target="flip" data-flipped={s.flipped}>
      <div className="hx-word-head">
        <div className="hx-word-song">
          <img
            src="/hero-album-cover.jpg"
            alt="Album artwork for Échame La Culpa"
            className="hx-album-thumb"
          />
          <div style={{ minWidth: 0 }}>
            <p className="hx-eyebrow">Word of the Day</p>
            <p className="hx-song-title">Échame La Culpa · Luis Fonsi &amp; Demi Lovato</p>
          </div>
        </div>
        <Badge tone={s.playing ? 'success' : 'neutral'} dot={s.playing}>
          {s.playing ? '0:14' : '0:30'}
        </Badge>
      </div>

      <div className="hx-word-row">
        <span className="hx-word-main">culpa</span>
        <span className="hx-word-ipa">/ˈkul.pa/</span>
      </div>

      <div className="hx-reveal">
        {s.flipped ? (
          <>
            <div className="hx-meaning-line">
              <span className="hx-meaning-pill">blame, fault</span>
              <span>noun · B1</span>
            </div>
            <p className="hx-lyric-line">
              &ldquo;No eres tú, soy yo, <span className="hx-lyric-hit">échame la culpa</span>&rdquo;
            </p>
          </>
        ) : (
          <p className="hx-hint-line">Tap card to reveal meaning &amp; lyric line</p>
        )}
      </div>

      <div className="hx-progress-wrap">
        <Meter value={s.progress} tone="accent" />
        <div className="hx-times">
          <span>{s.playing ? '0:14' : '0:05'}</span>
          <span>0:30 preview</span>
        </div>
      </div>

      <div className="hx-actions">
        <Button
          data-target="hear"
          variant="primary"
          size="medium"
          icon={<Icon name={s.playing ? 'pause' : 'play'} filled size={13} />}
        >
          {s.playing ? 'Playing 0:14' : 'Hear it'}
        </Button>
        <Button
          data-target="save"
          variant="secondary"
          size="medium"
          icon={<Icon name={s.saved ? 'check' : 'plus'} size={13} />}
        >
          {s.saved ? 'Saved' : 'Playlist'}
        </Button>
      </div>
    </div>
  );
}

export function HeroStage() {
  const theme = useStageTheme();

  return (
    <div className="hx-hero-stage-wrap look-harmonix">
      <Stage<HeroState>
        width={680}
        height={450}
        compact={{ below: 580, width: 358, height: 420 }}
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
                <div className="hx-win-top">
                  <div className="hx-win-brand">
                    <img src="/logo-mark.png" alt="Harmonix" className="hx-win-logo" />
                    <Badge tone="neutral">ES → EN</Badge>
                  </div>
                  <div className="hx-win-badges">
                    <Badge tone="success" dot>
                      7d streak
                    </Badge>
                  </div>
                </div>

                <WordCardInner s={s} />

                <div className="hx-filler-list" aria-hidden>
                  {QUEUE_FILLERS.map((q, idx) => (
                    <Row
                      key={idx}
                      pad={8}
                      lead={<Bar w={26} h={26} r={7} tone={2} />}
                      title={<Bar w={q.w} h={7} tone={3} />}
                      subtitle={<Bar w={q.sub} h={5} tone={1} />}
                      meta={<Bar w={q.badge} h={14} r={7} tone={2} />}
                    />
                  ))}
                </div>

                <div className="hx-toast-anchor">
                  <Toast show={s.saved} icon={<Icon name="check" filled size={14} />}>
                    Saved to &ldquo;Spanish Rock&rdquo;
                  </Toast>
                </div>
              </Window>

              <Phone
                width={208}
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
                      title="New word is waiting: sueño"
                      body="Discover “Vivir Mi Vida” in 1 min"
                      time="now"
                    />
                  </div>
                </LockScreen>
              </Phone>
            </>
          ) : (
            <Phone
              width={318}
              frame="android"
              dark={theme === 'dark'}
              className="hx-compact-phone"
              time="19:00"
            >
              <div className="hx-compact-body">
                <div className="hx-win-top" style={{ padding: '4px 4px 8px' }}>
                  <div className="hx-win-brand">
                    <img src="/logo-mark.png" alt="Harmonix" className="hx-win-logo" />
                    <Badge tone="neutral">ES → EN</Badge>
                  </div>
                  <Badge tone="success" dot>
                    7d streak
                  </Badge>
                </div>
                <WordCardInner s={s} />
                <div className="hx-toast-anchor" style={{ bottom: 18 }}>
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
