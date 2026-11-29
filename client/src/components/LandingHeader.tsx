import Link from 'next/link';
import { HarmonixWordmark } from '@/components/HarmonixWordmark';
import { ThemeToggle } from '@/components/ThemeToggle';

export function LandingHeader() {
  return (
    <header className="sticky top-0 z-50 w-full border-b border-zinc-200 bg-white/90 backdrop-blur-md dark:border-zinc-900 dark:bg-black/90">
      <div
        className="mx-auto flex min-h-16 w-full max-w-7xl flex-row flex-nowrap items-center justify-between gap-3 px-4 py-2 sm:min-h-[76px] sm:px-6"
        style={{ paddingTop: 'max(0.5rem, env(safe-area-inset-top, 0px))' }}
      >
        <Link
          href="/"
          className="font-display text-[1.15rem] font-semibold tracking-tight text-[#0B4D2E] dark:text-[#3DCF7A] sm:hidden"
        >
          Harmonix
        </Link>
        <HarmonixWordmark href="/" markOnly size="lg" linkClassName="hidden min-w-0 shrink sm:inline-flex" />

        <nav className="hidden flex-row flex-nowrap items-center gap-8 lg:flex">
          <a href="#features" className="text-sm font-bold uppercase tracking-widest text-zinc-600 transition-colors hover:text-[#0B4D2E] dark:text-zinc-400 dark:hover:text-[#3DCF7A]">
            Features
          </a>
          <a href="#how-it-works" className="text-sm font-bold uppercase tracking-widest text-zinc-600 transition-colors hover:text-[#0B4D2E] dark:text-zinc-400 dark:hover:text-[#3DCF7A]">
            How It Works
          </a>
          <a href="#accuracy" className="text-sm font-bold uppercase tracking-widest text-zinc-600 transition-colors hover:text-[#0B4D2E] dark:text-zinc-400 dark:hover:text-[#3DCF7A]">
            Why Harmonix
          </a>
          <a href="#about" className="text-sm font-bold uppercase tracking-widest text-zinc-600 transition-colors hover:text-[#0B4D2E] dark:text-zinc-400 dark:hover:text-[#3DCF7A]">
            FAQ
          </a>
        </nav>

        <div className="flex shrink-0 flex-row flex-nowrap items-center gap-2 sm:gap-3">
          <ThemeToggle />
          <Link
            href="/login"
            className="rounded-full border border-zinc-300 px-4 py-2 text-[11px] font-bold uppercase tracking-widest text-zinc-900 transition-all hover:border-zinc-900 hover:bg-zinc-900 hover:text-white dark:border-zinc-700 dark:text-white dark:hover:border-white dark:hover:bg-white dark:hover:text-black sm:px-5 sm:text-xs"
          >
            Sign In
          </Link>
          <Link
            href="/register"
            className="hidden rounded-full bg-[#0B4D2E] px-4 py-2 text-[11px] font-bold uppercase tracking-widest text-white transition-opacity hover:opacity-90 dark:bg-[#3DCF7A] dark:text-[#071A10] sm:inline-flex sm:px-5 sm:text-xs"
          >
            Get Started
          </Link>
        </div>
      </div>
    </header>
  );
}
