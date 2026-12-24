import { useState } from 'react';
import { submitPrediction } from '../api';

const BUCKETS = ['0-5', '6-10', '11+'];

function isInningsComplete(sc) {
  return Boolean(sc && (sc.legalBalls >= 120 || sc.wickets >= 10));
}

function getNextAvailableOver(balls, innings) {
  const currentCycle = balls.length
    ? Math.max(...balls.map((b) => Number(b.cycle || 1)))
    : 1;
  const cycleBalls = balls.filter((b) => Number(b.cycle || 1) === currentCycle);

  const innings1 = innings?.[0];
  const innings2 = innings?.[1];

  // After innings 2 finishes, the next predictable over is cycle + 1, innings 1, over 0 (Over 1).
  if (isInningsComplete(innings2)) {
    return { cycle: currentCycle + 1, innings: 1, over: 0, available: true };
  }

  const innings2Started =
    isInningsComplete(innings1) ||
    cycleBalls.some((b) => b.innings === 2) ||
    Boolean(innings2 && (innings2.legalBalls > 0 || innings2.runs > 0 || innings2.wickets > 0));

  if (innings2Started) {
    const inn2Balls = cycleBalls.filter((b) => b.innings === 2);
    if (inn2Balls.length === 0 && (!innings2 || innings2.legalBalls === 0)) {
      return { cycle: currentCycle, innings: 2, over: 0, available: true };
    }

    const maxBallOver = inn2Balls.reduce((max, b) => Math.max(max, b.over), -1);
    const minFromLegal =
      innings2 && innings2.legalBalls > 0 ? Math.floor((innings2.legalBalls - 1) / 6) : -1;
    const highestStarted = Math.max(maxBallOver, minFromLegal);
    const nextOver = highestStarted + 1;

    if (nextOver >= 20) {
      return { cycle: currentCycle, innings: 2, over: null, available: false };
    }
    return { cycle: currentCycle, innings: 2, over: nextOver, available: true };
  }

  const inn1Balls = cycleBalls.filter((b) => b.innings === 1);
  if (inn1Balls.length === 0 && (!innings1 || innings1.legalBalls === 0)) {
    return { cycle: currentCycle, innings: 1, over: 0, available: true };
  }

  const maxBallOver = inn1Balls.reduce((max, b) => Math.max(max, b.over), -1);
  const minFromLegal =
    innings1 && innings1.legalBalls > 0 ? Math.floor((innings1.legalBalls - 1) / 6) : -1;
  const highestStarted = Math.max(maxBallOver, minFromLegal);
  const nextOver = highestStarted + 1;

  if (nextOver >= 20) {
    return { cycle: currentCycle, innings: 2, over: 0, available: true };
  }
  return { cycle: currentCycle, innings: 1, over: nextOver, available: true };
}

function formatStatus(pred) {
  if (pred.scored || pred.status === 'scored') return 'Scored';
  if (pred.status === 'locked') return 'Locked';
  return 'Pending';
}

export default function Predictions({
  matchId,
  token,
  balls,
  innings,
  myPredictions,
  loading,
  isOffline = false,
  onPredictionCreated,
  onRefreshPredictions,
}) {
  const [selectedBucket, setSelectedBucket] = useState('6-10');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const target = getNextAvailableOver(balls, innings);

  async function handleSubmit(event) {
    event.preventDefault();
    if (isOffline || !target.available || !selectedBucket || submitting) {
      return;
    }

    setSubmitting(true);
    setFeedback(null);

    try {
      const data = await submitPrediction(matchId, token, {
        innings: target.innings,
        over: target.over,
        bucket: selectedBucket,
      });
      setFeedback({ type: 'success', text: 'Prediction submitted' });
      onPredictionCreated(data.prediction);
      onRefreshPredictions();
    } catch (err) {
      if (err.status === 409) {
        setFeedback({
          type: 'error',
          text: 'Prediction already exists for this over or the over has already started.',
        });
        onRefreshPredictions();
      } else if (err.status === 401) {
        setFeedback({ type: 'error', text: 'Session expired. Please log in again.' });
      } else {
        setFeedback({ type: 'error', text: err.message || 'Could not submit prediction.' });
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <section className="card" aria-label="Over predictions">
        <h2 className="section-title">Over Predictions</h2>
        <div className="skeleton skeleton-meta" />
        <div className="skeleton skeleton-row" />
      </section>
    );
  }

  return (
    <section className="card predictions-card" aria-label="Over predictions">
      <div className="section-header">
        <h2 className="section-title">Over Predictions</h2>
        {target.available ? (
          <span className="target-pill">
            Innings {target.innings} &bull; Over {target.over + 1}
          </span>
        ) : (
          <span className="target-pill">Waiting for next cycle</span>
        )}
      </div>

      <p className="rules-text">
        Predict total runs in the upcoming over. Correct = 10 points, adjacent = 3 points,
        incorrect = 0 points.
      </p>

      {isOffline && (
        <p className="offline-notice" role="status">
          Internet connection required to submit over predictions.
        </p>
      )}

      {target.available ? (
        <form onSubmit={handleSubmit} className="prediction-form">
          <div className="bucket-group" role="group" aria-label="Run range buckets">
            {BUCKETS.map((bucket) => (
              <button
                key={bucket}
                type="button"
                className={`bucket-btn${selectedBucket === bucket ? ' bucket-btn--active' : ''}`}
                aria-pressed={selectedBucket === bucket}
                disabled={isOffline || submitting}
                onClick={() => setSelectedBucket(bucket)}
              >
                {bucket} runs
              </button>
            ))}
          </div>

          <button
            type="submit"
            className="btn-primary"
            disabled={isOffline || submitting || !selectedBucket}
          >
            {isOffline
              ? 'Offline (Internet required)'
              : submitting
                ? 'Submitting...'
                : 'Submit Prediction'}
          </button>
        </form>
      ) : (
        <p className="muted-text">
          Final over of the match is in progress. Next over opens when the new cycle begins.
        </p>
      )}

      {feedback && (
        <p
          className={feedback.type === 'success' ? 'success-banner' : 'error-banner'}
          role={feedback.type === 'error' ? 'alert' : 'status'}
        >
          {feedback.text}
        </p>
      )}

      <div className="prediction-history">
        <h3 className="subsection-title">Your Predictions</h3>
        {myPredictions.length === 0 ? (
          <p className="empty-state-compact">No predictions yet. Pick a bucket above!</p>
        ) : (
          <ul className="prediction-list">
            {myPredictions.slice(0, 10).map((pred) => {
              const statusLabel = formatStatus(pred);
              return (
                <li key={pred.id} className="prediction-item">
                  <div>
                    <strong>
                      Innings {pred.innings} &bull; Over {pred.over + 1}
                    </strong>
                    <span className="pred-bucket">Bucket: {pred.bucket}</span>
                  </div>
                  <div className="pred-right">
                    <span className={`pred-status pred-status--${statusLabel.toLowerCase()}`}>
                      {statusLabel}
                    </span>
                    <span className="pred-points">
                      {pred.scored ? `${pred.points} pts` : '—'}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
