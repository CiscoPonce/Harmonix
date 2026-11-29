'use client';

import { BentoStages } from './stageshow/BentoStages';

export function LandingFeatures() {
  return (
    <section id="features" className="landing-features">
      <div className="landing-features-inner">
        <div className="mx-auto mb-14 max-w-2xl text-center space-y-3">
          <p className="text-xs font-black uppercase tracking-[0.18em] text-[#0B4D2E] dark:text-[#3DCF7A]">
            Inside Harmonix
          </p>
          <h2 className="font-display text-3xl font-bold tracking-tight text-zinc-900 dark:text-white sm:text-5xl">
            Built for how memory works
          </h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-400 sm:text-base">
            Word of the Day, on-demand song search, studio pronunciation, shareable postcards, daily reminders, Spotify playlist export, and multi-device practice.
          </p>
        </div>

        <BentoStages />
      </div>
    </section>
  );
}
