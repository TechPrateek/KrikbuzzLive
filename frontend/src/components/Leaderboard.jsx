export default function Leaderboard({ leaderboard, currentUser, loading }) {
  if (loading) {
    return (
      <section id="section-leaderboard" className="card" aria-label="Leaderboard">
        <h2 className="section-title">Leaderboard</h2>
        <div className="skeleton skeleton-row" />
        <div className="skeleton skeleton-row" />
      </section>
    );
  }

  return (
    <section id="section-leaderboard" className="card" aria-label="Leaderboard">
      <div className="section-header">
        <div>
          <p className="section-eyebrow">Standings</p>
          <h2 className="section-title">Leaderboard</h2>
        </div>
        <span className="count-pill">{leaderboard.length} ranked</span>
      </div>

      {leaderboard.length === 0 ? (
        <p className="empty-state-compact">
          No predictions have been scored yet. Predict the next over to climb the board!
        </p>
      ) : (
        <ol className="leaderboard-list">
          {leaderboard.map((entry) => {
            const isMe = currentUser && entry.userId === currentUser.id;
            const rankClass =
              entry.rank === 1
                ? ' lb-rank-badge--1'
                : entry.rank === 2
                  ? ' lb-rank-badge--2'
                  : entry.rank === 3
                    ? ' lb-rank-badge--3'
                    : '';
            return (
              <li
                key={entry.userId}
                className={`lb-row${entry.rank <= 3 ? ' lb-row--top' : ''}${isMe ? ' lb-row--me' : ''}`}
              >
                <span className={`lb-rank lb-rank-badge${rankClass}`} aria-label={`Rank ${entry.rank}`}>
                  {entry.rank}
                </span>

                <div className="lb-name-wrap">
                  <span className="lb-name">{entry.name}</span>
                  {isMe && <span className="you-pill">You</span>}
                </div>

                <div className="lb-stats">
                  <strong className="lb-points">{entry.totalPoints} pts</strong>
                  <span className="lb-correct">
                    {entry.correctPredictions} exact
                  </span>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
