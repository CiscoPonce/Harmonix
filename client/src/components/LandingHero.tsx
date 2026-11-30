'use client';

import Image from 'next/image';
import Link from 'next/link';
import { HeroStage } from './stageshow/HeroStage';

const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=uk.co.peeporunclub.harmonix';

export function LandingHero() {
  return (
    <section className="landing-hero">
      <div className="landing-hero-inner">
        <div className="landing-hero-content">
          <div className="mb-6 flex flex-wrap items-center gap-4">
            <Image
              src="/logo-mark.png"
              alt="Harmonix"
              width={80}
              height={80}
              priority
              className="h-16 w-16 rounded-2xl border border-zinc-200/80 object-cover shadow-sm dark:border-zinc-800 sm:h-20 sm:w-20"
            />
            <span className="inline-flex items-center gap-2 rounded-full border border-[#0B4D2E]/20 bg-[#E8F5EE] px-3.5 py-1 text-xs font-bold tracking-wide text-[#0B4D2E] dark:border-[#3DCF7A]/25 dark:bg-[#3DCF7A]/10 dark:text-[#8EE7B0]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#0B4D2E] dark:bg-[#3DCF7A]" />
              Web &middot; Android &middot; Wear OS &middot; 6 Languages
            </span>
          </div>

          <h1 className="landing-hero-headline font-display">
            Learn real words
            <br />
            <span className="landing-hero-headline-accent">from real songs</span>
          </h1>

          <p className="landing-hero-subtext">
            Every day Harmonix picks a Word of the Day from verified song lyrics. Hear native pronunciation, play a 30-second song preview, search any track, share word postcards, and lock in vocabulary with three-choice review.
          </p>

          <div className="landing-hero-actions">
            <Link href="/register" className="landing-btn-primary">
              Get Started Free
            </Link>
            <a href="#features" className="landing-btn-ghost">
              See How It Works
            </a>
          </div>

          <a
            href={PLAY_STORE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-5 inline-flex"
          >
            <Image
              src="/google-play-badge.png"
              alt="Get it on Google Play"
              width={646}
              height={250}
              className="h-20 w-auto sm:h-24"
            />
          </a>

          <p className="mt-7 text-xs font-semibold tracking-wide text-zinc-500 dark:text-zinc-400">
            Spanish · French · German · Italian · Portuguese · English
          </p>
        </div>

        <div className="landing-hero-visual">
          <HeroStage />
        </div>
      </div>
    </section>
  );
}
