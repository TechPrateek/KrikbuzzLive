function formatOutcome(ball) {
  if (ball.is_wicket) {
    return {
      badge: 'W',
      label: 'Wicket',
      tone: 'wicket',
    };
  }
  if (ball.extra_type === 'wide') {
    return {
      badge: 'Wd',
      label: `Wide (+${ball.extra_runs})`,
      tone: 'extra',
    };
  }
  if (ball.extra_type === 'noball') {
    return {
      badge: 'Nb',
      label: `No-ball (+${ball.extra_runs})`,
      tone: 'extra',
    };
  }
  if (ball.runs === 6) {
    return {
      badge: '6',
      label: 'Six',
      tone: 'six',
    };
  }
  if (ball.runs === 4) {
    return {
      badge: '4',
      label: 'Four',
      tone: 'four',
    };
  }
  if (ball.runs === 0) {
    return {
      badge: '0',
      label: 'Dot ball',
      tone: 'dot',
    };
  }
  return {
    badge: String(ball.runs),
    label: `${ball.runs} run${ball.runs === 1 ? '' : 's'}`,
    tone: 'run',
  };
}

export default function BallFeed({ balls, loading }) {
  if (loading) {
    return (
      <section id="section-feed" className="card" aria-label="Ball-by-ball feed">
        <div className="section-header">
          <h2 className="section-title">Ball-by-Ball Commentary</h2>
        </div>
        <p className="muted-text">Loading match...</p>
        <div className="skeleton skeleton-row" />
        <div className="skeleton skeleton-row" />
        <div className="skeleton skeleton-row" />
      </section>
    );
  }

  return (
    <section id="section-feed" className="card feed-card" aria-label="Ball-by-ball feed">
      <div className="section-header">
        <div>
          <p className="section-eyebrow">Match Timeline</p>
          <h2 className="section-title">Ball-by-Ball Commentary</h2>
        </div>
        <span className="count-pill">Latest {balls.length}</span>
      </div>

      {balls.length === 0 ? (
        <p className="empty-state">No balls bowled yet. Waiting for the first delivery...</p>
      ) : (
        <ul className="ball-list">
          {balls.map((ball) => {
            const outcome = formatOutcome(ball);
            return (
              <li
                key={ball.seq}
                className={`ball-row ball-row--${outcome.tone}${ball.isNew ? ' ball-row--new' : ''}`}
              >
                <div className="ball-over-col">
                  <span className="ball-over">
                    {ball.over}.{ball.ball_in_over}
                  </span>
                  <span className="ball-seq">#{ball.seq}</span>
                </div>

                <span
                  className={`outcome-badge outcome-badge--${outcome.tone}`}
                  aria-label={outcome.label}
                >
                  {outcome.badge}
                </span>

                <div className="ball-details">
                  <div className="ball-headline">
                    <span className="ball-batter">
                      {ball.batter} <span className="ball-bowler-inline">b {ball.bowler}</span>
                    </span>
                    <span className={`ball-outcome-pill outcome-badge--${outcome.tone}`}>
                      {outcome.label}
                    </span>
                  </div>
                  {ball.commentary ? (
                    <p className="ball-commentary">{ball.commentary}</p>
                  ) : ball.commentaryPending ? (
                    <p className="ball-commentary ball-commentary--pending">
                      Preparing commentary...
                    </p>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
