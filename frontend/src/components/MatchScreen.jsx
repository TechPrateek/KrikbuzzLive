import { useMatchFeed } from '../useMatchFeed';
import Scoreboard from './Scoreboard';
import WicketAlerts from './WicketAlerts';
import BallFeed from './BallFeed';
import InningsSummary from './InningsSummary';
import Predictions from './Predictions';
import Leaderboard from './Leaderboard';
import FanChat from './FanChat';
import AskMatch from './AskMatch';

const STATUS_META = {
  live: { label: 'Live', className: 'status-live' },
  reconnecting: { label: 'Reconnecting...', className: 'status-reconnecting' },
  offline: { label: 'Offline', className: 'status-offline' },
};

const SECTION_LINKS = [
  { href: '#section-feed', label: 'Ball Feed' },
  { href: '#section-summary', label: 'Summary' },
  { href: '#section-predictions', label: 'Predictions' },
  { href: '#section-leaderboard', label: 'Leaderboard' },
  { href: '#section-chat', label: 'Fan Chat' },
  { href: '#section-ask', label: 'Ask Match' },
];

export default function MatchScreen({ user, token, onLogout, installState }) {
  const {
    balls,
    match,
    innings,
    leaderboard,
    myPredictions,
    chatMessages,
    inningsSummaries,
    currentCycle,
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
      <a href="#main-content" className="skip-link">
        Skip to match dashboard
      </a>

      <header className="match-header card">
        <div className="header-top">
          <div className="header-brand-group">
            <span className="brand-emblem" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="9" />
                <path d="M8.5 5.5c2.2 3.8 2.2 9.2 0 13" />
                <path d="M15.5 5.5c-2.2 3.8-2.2 9.2 0 13" />
              </svg>
            </span>
            <div>
              <div className="brand-meta-row">
                <p className="brand-tag">Krikbuzz Live</p>
                <span className="sim-pill">Simulated Match</span>
              </div>
              <h1 className="match-title">{title}</h1>
            </div>
          </div>

          <div className="header-actions">
            <span className={`status-badge ${statusInfo.className}`} role="status">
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

            <div className="user-chip" title={`Signed in as ${user.name} (${user.role})`}>
              <span className="user-name">{user.name}</span>
              <span className="user-role">{user.role}</span>
            </div>

            <button type="button" className="btn-secondary btn-small" onClick={onLogout}>
              Log out
            </button>
          </div>
        </div>

        <nav className="section-nav" aria-label="Dashboard sections">
          {SECTION_LINKS.map((item) => (
            <a key={item.href} href={item.href} className="section-nav-link">
              {item.label}
            </a>
          ))}
        </nav>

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

      <main id="main-content" className="match-main">
        {error ? (
          <section className="card error-state" role="alert">
            <h2>Could not load match</h2>
            <p className="muted-text">{error}</p>
            <button type="button" className="btn-primary" onClick={retry}>
              Retry
            </button>
          </section>
        ) : (
          <>
            <Scoreboard
              match={match}
              innings={innings}
              balls={balls}
              loading={loading}
              isOffline={isOffline}
              isCachedView={isCachedView}
              status={status}
              snapshotUpdatedAt={snapshotUpdatedAt}
            />

            <WicketAlerts matchId="demo" token={token} isOffline={isOffline} />

            <div className="dashboard-grid">
              <div className="dashboard-primary">
                <BallFeed balls={balls} loading={loading} />
                <InningsSummary
                  summaries={inningsSummaries}
                  currentCycle={currentCycle}
                  loading={loading}
                />
                <AskMatch matchId="demo" isOffline={isOffline} />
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
            </div>
          </>
        )}
      </main>
    </div>
  );
}
