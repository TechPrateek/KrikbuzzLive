import { useMatchFeed } from '../useMatchFeed';
import Scoreboard from './Scoreboard';
import BallFeed from './BallFeed';
import Predictions from './Predictions';
import Leaderboard from './Leaderboard';
import FanChat from './FanChat';
import AskMatch from './AskMatch';

const STATUS_META = {
  live: { label: 'Live', className: 'status-live' },
  reconnecting: { label: 'Reconnecting...', className: 'status-reconnecting' },
  offline: { label: 'Offline', className: 'status-offline' },
};

export default function MatchScreen({ user, token, onLogout, installState }) {
  const {
    balls,
    match,
    innings,
    leaderboard,
    myPredictions,
    chatMessages,
    status,
    isOffline,
    isCachedView,
    snapshotUpdatedAt,
    loading,
    error,
    retry,
    refreshMyPredictions,
    appendLocalPrediction,
    appendLocalChatMessage,
  } = useMatchFeed('demo', token, { onSessionExpired: onLogout });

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
            {installState?.canInstall && (
              <button
                type="button"
                className="btn-secondary btn-small"
                onClick={installState.promptInstall}
              >
                Install App
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={onLogout}>
              Log out
            </button>
          </div>
        </div>
        <p className="signed-in-text">
          Signed in as <strong>{user.name}</strong> ({user.role})
        </p>
        {installState?.showIosTip && (
          <div className="ios-install-tip" role="note">
            <span>To install on iPhone/iPad: tap Share, then Add to Home Screen.</span>
            <button
              type="button"
              className="btn-link"
              onClick={installState.dismissIosTip}
            >
              Dismiss
            </button>
          </div>
        )}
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
              <Scoreboard
                innings={innings}
                loading={loading}
                isOffline={isOffline}
                isCachedView={isCachedView}
                status={status}
                snapshotUpdatedAt={snapshotUpdatedAt}
              />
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
                isOffline={isOffline}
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
                isOffline={isOffline}
                onMessageSent={appendLocalChatMessage}
              />
            </div>

            <div className="dashboard-footer-slot">
              <AskMatch matchId="demo" isOffline={isOffline} />
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
