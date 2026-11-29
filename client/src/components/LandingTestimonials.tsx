'use client';

export function LandingTestimonials() {
  const facts = [
    {
      title: 'Verified Lyric Context',
      body: 'Every Word of the Day is extracted from a real synced lyric line, with the next few words pre-queued in the background so moving on stays instant.',
    },
    {
      title: '30-Second Preview & Spotify',
      body: 'Hear a 30-second preview via Deezer or iTunes around the exact lyric, stream in-app with Spotify Premium, or open the full track directly in Spotify.',
    },
    {
      title: 'Web, Android & Wear OS',
      body: 'Live on the web today, with the Android app in Google Play closed testing (keeping your latest word readable offline) plus a Wear OS companion.',
    },
  ];

  return (
    <section id="accuracy" className="landing-testimonials">
      <div className="landing-testimonials-inner">
        <div className="mx-auto mb-14 max-w-2xl text-center space-y-3">
          <p className="text-xs font-black uppercase tracking-[0.18em] text-[#0B4D2E] dark:text-[#3DCF7A]">
            How Harmonix Works Under the Hood
          </p>
          <h2 className="font-display text-3xl font-bold tracking-tight text-zinc-900 dark:text-white sm:text-4xl">
            Real Music, Honest Design
          </h2>
        </div>

        <div className="landing-testimonials-grid">
          {facts.map((item) => (
            <div key={item.title} className="landing-testimonial-card">
              <p className="mb-2 text-base font-bold text-zinc-900 dark:text-white">{item.title}</p>
              <p className="text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">{item.body}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
