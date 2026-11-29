'use client';

export function LandingTestimonials() {
  const testimonials = [
    { quote: 'Learned 100 new Spanish words in a month just from songs I already replay.', author: 'Alex R.' },
    { quote: 'Hearing the word inside the chorus makes the meaning stick right away.', author: 'Maria S.' },
    { quote: 'One minute a day with a reminder and a real track beats every flashcard deck.', author: 'James T.' },
    { quote: 'Finally an app that explains lyrics properly instead of literal word-by-word nonsense.', author: 'Sofia L.' },
    { quote: '30-day streak without feeling like I was studying vocabulary lists.', author: 'David K.' },
    { quote: 'Three-choice review rounds make checking yesterday’s words genuinely fun.', author: 'Emma W.' },
  ];

  return (
    <section id="testimonials" className="landing-testimonials">
      <div className="landing-testimonials-inner">
        <div className="mx-auto mb-14 max-w-2xl text-center space-y-3">
          <p className="text-xs font-black uppercase tracking-[0.18em] text-[#0B4D2E] dark:text-[#3DCF7A]">
            Learner Stories
          </p>
          <h2 className="font-display text-3xl font-bold tracking-tight text-zinc-900 dark:text-white sm:text-4xl">
            What Learners Say
          </h2>
        </div>

        <div className="landing-testimonials-grid">
          {testimonials.map((t, i) => (
            <div key={i} className="landing-testimonial-card">
              <p className="landing-testimonial-quote">&ldquo;{t.quote}&rdquo;</p>
              <p className="landing-testimonial-author">— {t.author}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
