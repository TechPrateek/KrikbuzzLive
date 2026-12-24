import { formatSnapshotTime } from '../offlineScorecard';

function hasInningsActivity(sc) {
  return sc && (sc.legalBalls > 0 || sc.runs > 0 || sc.wickets > 0);
}

export default function Scoreboard({
  innings,
  loading,
  isOffline = false,
  isCachedView = false,
  status = 'live',
  snapshotUpdatedAt = null,
  matchTitle = '',
}) {
  if (loading) {
    return (
      <section className="card scoreboard-card" aria-label="Scoreboard">
        <div className="skeleton skeleton-title" />
        <div className="skeleton skeleton-score" />
        <div className="skeleton skeleton-meta" />
      </section>
    );
  }

  const innings1 = innings?.[0] || {
    innings: 1,
    runs: 0,
    wickets: 0,
    overs: '0.0',
    runRate: 0,
    topScorer: null,
  };
  const innings2 = innings?.[1];

  const showingSecond = hasInningsActivity(innings2);
  const active = showingSecond ? innings2 : innings1;
  const inningsLabel = active.innings === 2 ? '2nd Innings' : '1st Innings';
  const showCachedBanner = isOffline || isCachedView;
  const statusHeading = status === 'offline' ? 'OFFLINE' : 'RECONNECTING';
  const formattedTime = formatSnapshotTime(snapshotUpdatedAt);

  return (
    <section
      className="card scoreboard-card"
      aria-label="Scoreboard"
      aria-live="polite"
      aria-atomic="true"
    >
      {showCachedBanner && (
        <div className="offline-score-banner" role="status">
          <div className="offline-score-top">
            <span className="offline-pill">{statusHeading}</span>
            {formattedTime && (
              <span className="offline-timestamp">Last updated: {formattedTime}</span>
            )}
          </div>
          <p className="offline-banner-text">
            Showing the last saved scorecard. Live updates will resume when you reconnect.
          </p>
        </div>
      )}

      <div className="score-top-row">
        <span className="innings-pill">
          {matchTitle ? `${matchTitle} • ${inningsLabel}` : inningsLabel}
        </span>
        {showingSecond && (
          <span className="prev-innings-text">
            1st Inn: {innings1.runs}/{innings1.wickets} ({innings1.overs})
          </span>
        )}
      </div>

      <div className="score-main">
        <p className="score-total">
          {active.runs}/{active.wickets}
        </p>
        <p className="score-overs">{active.overs} ov</p>
      </div>

      <div className="score-stats">
        <div>
          <span className="stat-label">Run Rate</span>
          <strong className="stat-value">{Number(active.runRate || 0).toFixed(2)}</strong>
        </div>
        <div>
          <span className="stat-label">Top Scorer</span>
          <strong className="stat-value">
            {active.topScorer
              ? `${active.topScorer.name} (${active.topScorer.runs})`
              : '—'}
          </strong>
        </div>
      </div>
    </section>
  );
}
