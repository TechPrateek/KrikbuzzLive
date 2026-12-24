const MEDALS = {
  1: '🥇',
  2: '🥈',
  3: '🥉',
};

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
            const medal = MEDALS[entry.rank];
            return (
              <li
                key={entry.userId}
                className={`lb-row${entry.rank <= 3 ? ' lb-row--top' : ''}${isMe ? ' lb-row--me' : ''}`}
              >
                <span className="lb-rank">
                  {medal ? (
                    <span aria-hidden="true" className="lb-medal">
                      {medal}
                    </span>
                  ) : null}
                  <span>#{entry.rank}</span>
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
