import { useMatchFeed } from '../useMatchFeed';
import Scoreboard from './Scoreboard';
import BallFeed from './BallFeed';
import Predictions from './Predictions';
import Leaderboard from './Leaderboard';
import FanChat from './FanChat';
import ComingSoonCards from './ComingSoonCards';

const STATUS_META = {
  live: { label: 'Live', className: 'status-live' },
  reconnecting: { label: 'Reconnecting...', className: 'status-reconnecting' },
  offline: { label: 'Offline', className: 'status-offline' },
};

export default function MatchScreen({ user, token, onLogout }) {
  const {
    balls,
    match,
    innings,
    leaderboard,
    myPredictions,
    chatMessages,
    status,
    loading,
    error,
    retry,
    refreshMyPredictions,
    appendLocalPrediction,
    appendLocalChatMessage,
  } = useMatchFeed('demo', token);

  const statusInfo = STATUS_META[status] || STATUS_META.reconnecting;
  const title = match ? `${match.team_a} vs ${match.team_b}` : 'India vs Australia';

  return (
    <div className="page-shell">
      <header className="match-header card">
        <div className="header-top">
          <div>
            <p className="brand-tag">Krikbuzz Live</p>
            <h1 className="match-title">{title}</h1>
          </div>
          <div className="header-actions">
            <span className={`status-badge ${statusInfo.className}`}>
              <span className="status-dot" aria-hidden="true" />
              {statusInfo.label}
            </span>
            <button type="button" className="btn-secondary" onClick={onLogout}>
              Log out
            </button>
          </div>
        </div>
        <p className="signed-in-text">
          Signed in as <strong>{user.name}</strong> ({user.role})
        </p>
      </header>

      <main className="match-main">
        {error ? (
          <section className="card error-state" role="alert">
            <h2>Could not load match</h2>
            <p className="muted-text">{error}</p>
            <button type="button" className="btn-primary" onClick={retry}>
              Retry
            </button>
          </section>
        ) : (
          <div className="dashboard-grid">
            <div className="dashboard-primary">
              <Scoreboard innings={innings} loading={loading} />
              <BallFeed balls={balls} loading={loading} />
            </div>

            <div className="dashboard-secondary">
              <Predictions
                matchId="demo"
                token={token}
                balls={balls}
                innings={innings}
                myPredictions={myPredictions}
                loading={loading}
                onPredictionCreated={appendLocalPrediction}
                onRefreshPredictions={refreshMyPredictions}
              />
              <Leaderboard
                leaderboard={leaderboard}
                currentUser={user}
                loading={loading}
              />
              <FanChat
                matchId="demo"
                token={token}
                currentUser={user}
                messages={chatMessages}
                loading={loading}
                onMessageSent={appendLocalChatMessage}
              />
            </div>

            <div className="dashboard-footer-slot">
              <ComingSoonCards />
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
