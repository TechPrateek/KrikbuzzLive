import { formatSnapshotTime } from '../offlineScorecard';

const MAX_RECENT_STRIP = 10;

function hasInningsActivity(sc) {
  return sc && (sc.legalBalls > 0 || sc.runs > 0 || sc.wickets > 0);
}

function getTeamCode(name, fallback) {
  if (!name || typeof name !== 'string') return fallback;
  const clean = name.trim();
  if (!clean) return fallback;
  return clean.slice(0, 3).toUpperCase();
}

function formatStripDelivery(ball) {
  if (ball.is_wicket) {
    return { badge: 'W', tone: 'wicket', text: `${ball.over}.${ball.ball_in_over} Wicket` };
  }
  if (ball.extra_type === 'wide') {
    return {
      badge: 'Wd',
      tone: 'extra',
      text: `${ball.over}.${ball.ball_in_over} Wide +${ball.extra_runs || 1}`,
    };
  }
  if (ball.extra_type === 'noball') {
    return {
      badge: 'Nb',
      tone: 'extra',
      text: `${ball.over}.${ball.ball_in_over} No-ball +${ball.extra_runs || 1}`,
    };
  }
  if (ball.runs === 6) {
    return { badge: '6', tone: 'six', text: `${ball.over}.${ball.ball_in_over} Six` };
  }
  if (ball.runs === 4) {
    return { badge: '4', tone: 'four', text: `${ball.over}.${ball.ball_in_over} Four` };
  }
  if (ball.runs === 0) {
    return { badge: '0', tone: 'dot', text: `${ball.over}.${ball.ball_in_over} Dot ball` };
  }
  return {
    badge: String(ball.runs),
    tone: 'run',
    text: `${ball.over}.${ball.ball_in_over} ${ball.runs} run${ball.runs === 1 ? '' : 's'}`,
  };
}

export default function Scoreboard({
  match,
  innings,
  balls = [],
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

  const teamA = match?.team_a || 'India';
  const teamB = match?.team_b || 'Australia';
  const teamACode = getTeamCode(teamA, 'IND');
  const teamBCode = getTeamCode(teamB, 'AUS');

  const innings1 = innings?.[0] || {
    innings: 1,
    runs: 0,
    wickets: 0,
    overs: '0.0',
    runRate: 0,
    legalBalls: 0,
    topScorer: null,
  };
  const innings2 = innings?.[1];

  const showingSecond = hasInningsActivity(innings2);
  const active = showingSecond ? innings2 : innings1;
  const inningsLabel = active.innings === 2 ? '2nd Innings' : '1st Innings';
  const battingTeam = active.innings === 2 ? teamB : teamA;
  const battingCode = active.innings === 2 ? teamBCode : teamACode;

  const target = showingSecond ? Number(innings1.runs || 0) + 1 : null;
  const requiredRuns = showingSecond ? Math.max(0, target - Number(active.runs || 0)) : null;

  const currentCycle = balls.length
    ? Math.max(...balls.map((b) => Number(b.cycle || 1)))
    : 1;
  const activeInningsBalls = balls.filter(
    (b) => Number(b.cycle || 1) === currentCycle && Number(b.innings || 1) === active.innings
  );
  const recentDeliveries = activeInningsBalls
    .slice(0, MAX_RECENT_STRIP)
    .reverse();
  const latestBall = activeInningsBalls[0] || null;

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

      <div className="score-header-row">
        <div className="teams-bar">
          <span className={`team-chip${active.innings === 1 ? ' team-chip--batting' : ''}`}>
            <strong>{teamACode}</strong>
            <span className="team-full">{teamA}</span>
          </span>
          <span className="vs-divider" aria-hidden="true">vs</span>
          <span className={`team-chip${active.innings === 2 ? ' team-chip--batting' : ''}`}>
            <strong>{teamBCode}</strong>
            <span className="team-full">{teamB}</span>
          </span>
        </div>

        <div className="score-context-pills">
          {matchTitle ? <span className="innings-pill">{matchTitle}</span> : null}
          <span className="innings-pill">
            {battingTeam} batting &bull; {inningsLabel}
          </span>
        </div>
      </div>

      <div className="score-hero-grid">
        <div className="score-main-wrap">
          <div className="score-main">
            <span className="batting-code-badge">{battingCode}</span>
            <p className="score-total">
              {active.runs}/{active.wickets}
            </p>
            <p className="score-overs">{active.overs} ov</p>
          </div>

          {showingSecond ? (
            <p className="chase-summary">
              1st Inn <strong>{innings1.runs}/{innings1.wickets}</strong> ({innings1.overs})
              {' '}&bull; Target <strong>{target}</strong> &bull;{' '}
              {requiredRuns === 0
                ? 'Target reached'
                : `${requiredRuns} needed`}
            </p>
          ) : (
            <p className="chase-summary">
              Cycle {currentCycle} &bull; 20-over simulated innings
            </p>
          )}

          {latestBall && (
            <p className="crease-line">
              <span>
                Last ball: <strong>{latestBall.batter}</strong>
              </span>
              <span aria-hidden="true">&bull;</span>
              <span>
                Bowling: <strong>{latestBall.bowler}</strong>
              </span>
            </p>
          )}
        </div>

        <div className="score-stats">
          <div className="score-stat-box">
            <span className="stat-label">Run Rate</span>
            <strong className="stat-value">{Number(active.runRate || 0).toFixed(2)}</strong>
          </div>
          <div className="score-stat-box">
            <span className="stat-label">Legal Balls</span>
            <strong className="stat-value">{Number(active.legalBalls || 0)}</strong>
          </div>
          <div className="score-stat-box score-stat-box--scorer">
            <span className="stat-label">Top Scorer</span>
            <strong className="stat-value">
              {active.topScorer
                ? `${active.topScorer.name} (${active.topScorer.runs})`
                : '—'}
            </strong>
          </div>
        </div>
      </div>

      <div className="recent-strip-row">
        <span className="stat-label">Recent balls</span>
        {recentDeliveries.length === 0 ? (
          <span className="muted-text recent-empty">Waiting for deliveries...</span>
        ) : (
          <div className="recent-balls-strip" role="list" aria-label="Recent deliveries">
            {recentDeliveries.map((ball) => {
              const info = formatStripDelivery(ball);
              return (
                <span
                  key={ball.seq}
                  role="listitem"
                  title={info.text}
                  aria-label={info.text}
                  className={`outcome-chip outcome-badge--${info.tone}`}
                >
                  {info.badge}
                </span>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
