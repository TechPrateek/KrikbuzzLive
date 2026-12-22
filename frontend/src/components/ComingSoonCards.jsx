const UPCOMING_FEATURES = [
  { title: 'Predictions', detail: 'Pick runs in the upcoming over' },
  { title: 'Leaderboard', detail: 'See top fan predictors' },
  { title: 'Fan chat', detail: 'Live reactions with other fans' },
  { title: 'Ask the match', detail: 'AI answers on match stats' },
];

export default function ComingSoonCards() {
  return (
    <section className="coming-soon-section" aria-label="Upcoming features">
      <h2 className="section-title">Match Centre Extras</h2>
      <div className="coming-soon-grid">
        {UPCOMING_FEATURES.map((item) => (
          <article key={item.title} className="card coming-soon-card" aria-disabled="true">
            <div className="coming-soon-top">
              <h3>{item.title}</h3>
              <span className="soon-pill">Coming soon</span>
            </div>
            <p className="muted-text">{item.detail}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
