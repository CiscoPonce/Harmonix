'use client';

import Link from 'next/link';
import { Headphones, ShieldCheck, Zap } from 'lucide-react';

export function LandingAbout() {
  return (
    <section
      id="about"
      className="w-full border-t border-zinc-200/80 bg-[#F7F8F6] py-24 text-zinc-900 dark:border-zinc-900 dark:bg-[#0C1210] dark:text-white"
    >
      <div className="mx-auto max-w-7xl px-6">
        <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-2">
          <div className="space-y-6">
            <p className="text-xs font-black uppercase tracking-[0.18em] text-[#0B4D2E] dark:text-[#3DCF7A]">
              About Harmonix
            </p>
            <h2 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">
              The science of musical language learning
            </h2>
            <p className="text-sm leading-relaxed text-zinc-600 dark:text-zinc-400 sm:text-base">
              Harmonix finds a Word of the Day in validated song lyrics, then pairs it with native pronunciation audio and a 30-second song clip. Musical context helps the word stick—you learn from a line that actually exists in the recording.
            </p>

            <div className="space-y-4 pt-2">
              <div className="flex items-start gap-4">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#0B4D2E]/15 bg-[#E8F5EE] text-[#0B4D2E] dark:border-[#3DCF7A]/20 dark:bg-[#3DCF7A]/10 dark:text-[#3DCF7A]">
                  <Headphones className="h-5 w-5" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-zinc-900 dark:text-white">Native Audio Synthesis</h4>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400">
                    Clear Kokoro &amp; Pocket-TTS pronunciation in all six languages, with female and male voice choices.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-4">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#0B4D2E]/15 bg-[#E8F5EE] text-[#0B4D2E] dark:border-[#3DCF7A]/20 dark:bg-[#3DCF7A]/10 dark:text-[#3DCF7A]">
                  <Zap className="h-5 w-5" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-zinc-900 dark:text-white">30-Second Previews &amp; Optional Spotify</h4>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400">
                    Instant Deezer and iTunes previews for everyone, plus optional Spotify playlist import and export.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-4">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#0B4D2E]/15 bg-[#E8F5EE] text-[#0B4D2E] dark:border-[#3DCF7A]/20 dark:bg-[#3DCF7A]/10 dark:text-[#3DCF7A]">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-zinc-900 dark:text-white">Spaced Repetition Review</h4>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400">
                    Quick 3-choice review rounds schedule each word right before you are likely to forget it.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-6 rounded-2xl border border-zinc-200 bg-white p-8 shadow-sm dark:border-zinc-800 dark:bg-[#111815]">
            <h3 className="font-display text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
              Frequently Asked Questions
            </h3>

            <div className="space-y-4 divide-y divide-zinc-200/80 dark:divide-zinc-800/80">
              <div className="space-y-1 pt-2">
                <p className="text-sm font-semibold text-zinc-900 dark:text-white">Is Harmonix free to use?</p>
                <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                  Yes. Create a free account with email verification and start learning immediately—no credit card required.
                </p>
              </div>

              <div className="space-y-1 pt-4">
                <p className="text-sm font-semibold text-zinc-900 dark:text-white">What languages are supported?</p>
                <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                  Spanish, French, German, Italian, Portuguese, and English—with automatic interface detection before login.
                </p>
              </div>

              <div className="space-y-1 pt-4">
                <p className="text-sm font-semibold text-zinc-900 dark:text-white">Do I need a Spotify Premium account?</p>
                <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                  No. Word of the Day, pronunciation audio, and 30-second previews work without Spotify. Spotify Connect is optional.
                </p>
              </div>
            </div>

            <div className="pt-2">
              <Link
                href="/register"
                className="inline-flex w-full items-center justify-center rounded-full bg-[#0B4D2E] px-6 py-3.5 text-xs font-bold uppercase tracking-widest text-white transition-opacity hover:opacity-90 dark:bg-[#3DCF7A] dark:text-[#071A10]"
              >
                Start Your First Word of the Day
              </Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
