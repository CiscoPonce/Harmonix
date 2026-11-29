'use client';

import { Play, Sparkles, Trophy } from 'lucide-react';

export function LandingHowItWorks() {
  const steps = [
    {
      num: '01',
      icon: <Play className="h-5 w-5 text-[#0B4D2E] dark:text-[#3DCF7A]" />,
      title: 'Pick your language & music style',
      desc: 'Choose Spanish, French, German, Italian, Portuguese, or English—plus the genres you already enjoy listening to.',
    },
    {
      num: '02',
      icon: <Sparkles className="h-5 w-5 text-[#0B4D2E] dark:text-[#3DCF7A]" />,
      title: 'Get a Word of the Day',
      desc: 'Harmonix matches a real track and lyric line, then gives you meaning, IPA, and tap-to-hear studio pronunciation.',
    },
    {
      num: '03',
      icon: <Trophy className="h-5 w-5 text-[#0B4D2E] dark:text-[#3DCF7A]" />,
      title: 'Hear it, review it, keep your streak',
      desc: 'Play the 30-second song clip right at the lyric, save tracks to your library, and lock words in with 3-choice review.',
    },
  ];

  return (
    <section
      id="how-it-works"
      className="w-full border-t border-zinc-200/80 bg-white py-24 text-zinc-900 dark:border-zinc-900 dark:bg-[#0C1210] dark:text-white"
    >
      <div className="mx-auto max-w-7xl px-6">
        <div className="mx-auto max-w-2xl space-y-3 text-center">
          <p className="text-xs font-black uppercase tracking-[0.18em] text-[#0B4D2E] dark:text-[#3DCF7A]">
            Three Simple Beats
          </p>
          <h2 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">
            How Harmonix Works
          </h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-400 sm:text-base">
            Language learning anchored to music you recognize—one song and one word at a time.
          </p>
        </div>

        <div className="mt-14 grid grid-cols-1 gap-7 md:grid-cols-3">
          {steps.map((s) => (
            <div
              key={s.num}
              className="rounded-2xl border border-zinc-200/90 bg-[#F7F8F6] p-8 transition-colors hover:border-[#0B4D2E]/30 dark:border-zinc-800 dark:bg-[#111815] dark:hover:border-[#3DCF7A]/35"
            >
              <div className="flex items-center justify-between">
                <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#0B4D2E]/15 bg-[#E8F5EE] dark:border-[#3DCF7A]/20 dark:bg-[#3DCF7A]/10">
                  {s.icon}
                </div>
                <span className="font-display text-3xl font-bold text-zinc-300 dark:text-zinc-700">
                  {s.num}
                </span>
              </div>
              <h3 className="mt-6 text-lg font-bold text-zinc-900 dark:text-white">{s.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">{s.desc}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
