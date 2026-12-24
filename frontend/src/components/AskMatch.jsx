import { useEffect, useRef, useState } from 'react';
import { askMatch } from '../api';

const MAX_QUESTION_LENGTH = 300;
const MAX_HISTORY_MESSAGES = 20;

const SUGGESTED_QUESTIONS = [
  'Who is the top scorer?',
  'What is the current score?',
  'What is the run rate?',
  'Summarize the last over.',
];

function appendMessage(list, item) {
  const next = [...list, item];
  return next.length > MAX_HISTORY_MESSAGES
    ? next.slice(next.length - MAX_HISTORY_MESSAGES)
    : next;
}

export default function AskMatch({ matchId = 'demo', isOffline = false }) {
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [retryQuestion, setRetryQuestion] = useState('');

  const listRef = useRef(null);
  const nextIdRef = useRef(1);
  // Guard synchronously against rapid double clicks or Enter + click races.
  const inFlightRef = useRef(false);

  useEffect(() => {
    const el = listRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, submitting]);

  async function sendQuestion(rawQuestion, { isRetry = false } = {}) {
    const trimmed = String(rawQuestion || '').trim();
    if (isOffline || !trimmed || inFlightRef.current) {
      return;
    }
    if (trimmed.length > MAX_QUESTION_LENGTH) {
      setError(`Questions must be ${MAX_QUESTION_LENGTH} characters or fewer.`);
      return;
    }

    inFlightRef.current = true;
    setSubmitting(true);
    setError('');
    setRetryQuestion('');

    if (!isRetry) {
      const userEntry = {
        id: `q-${nextIdRef.current++}`,
        role: 'user',
        text: trimmed,
      };
      setMessages((prev) => appendMessage(prev, userEntry));
      setQuestion('');
    }

    try {
      const data = await askMatch(matchId, trimmed);
      const assistantEntry = {
        id: `a-${nextIdRef.current++}`,
        role: 'assistant',
        text: data.answer,
      };
      setMessages((prev) => appendMessage(prev, assistantEntry));
    } catch (err) {
      setError(err.message || 'Could not get an answer right now.');
      setRetryQuestion(trimmed);
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    sendQuestion(question);
  }

  function handleClear() {
    if (submitting) return;
    setMessages([]);
    setError('');
    setRetryQuestion('');
  }

  return (
    <section id="section-ask" className="card ask-card" aria-label="Ask the Match">
      <div className="ask-header">
        <div className="ask-title-group">
          <span className="ask-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z" />
              <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
            </svg>
          </span>
          <div>
            <p className="section-eyebrow">Grounded Q&amp;A</p>
            <h2 className="section-title">Ask the Match</h2>
          </div>
        </div>

        <button
          type="button"
          className="btn-secondary btn-small"
          onClick={handleClear}
          disabled={submitting || (messages.length === 0 && !error)}
        >
          Clear conversation
        </button>
      </div>

      <p className="ask-note">
        Answers are grounded strictly in the simulated match&apos;s PostgreSQL data (with
        deterministic database fallback when AI quota is unavailable).
      </p>

      {isOffline && (
        <p className="offline-notice" role="status">
          Internet connection required to ask the match assistant.
        </p>
      )}

      <div className="ask-suggestions" role="group" aria-label="Suggested match questions">
        {SUGGESTED_QUESTIONS.map((item) => (
          <button
            key={item}
            type="button"
            className="suggestion-chip"
            disabled={isOffline || submitting}
            onClick={() => sendQuestion(item)}
          >
            {item}
          </button>
        ))}
      </div>

      <div
        ref={listRef}
        className="ask-messages"
        role="log"
        aria-live="polite"
        aria-label="Ask the Match conversation"
      >
        {messages.length === 0 && !submitting ? (
          <p className="empty-state-compact">
            Ask a question below or pick a suggestion above to inspect live match facts.
          </p>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`ask-bubble ${msg.role === 'user' ? 'ask-bubble--user' : 'ask-bubble--assistant'}`}
            >
              <span className="ask-role-label">
                {msg.role === 'user' ? 'You' : 'Match Assistant'}
              </span>
              <p className="ask-text">{msg.text}</p>
            </div>
          ))
        )}

        {submitting && (
          <div className="ask-bubble ask-bubble--assistant ask-bubble--loading">
            <span className="ask-role-label">Match Assistant</span>
            <p className="ask-text">Checking stored match facts...</p>
          </div>
        )}
      </div>

      <form className="ask-form" onSubmit={handleSubmit}>
        <label htmlFor="ask-match-input" className="chat-label">
          Ask about the live match
        </label>
        <div className="chat-input-row">
          <input
            id="ask-match-input"
            type="text"
            value={question}
            maxLength={MAX_QUESTION_LENGTH}
            placeholder={
              isOffline ? 'Ask the Match unavailable offline' : 'e.g. Who is the top scorer?'
            }
            disabled={isOffline || submitting}
            onChange={(e) => {
              setQuestion(e.target.value);
              if (error) {
                setError('');
                setRetryQuestion('');
              }
            }}
          />
          <button
            type="submit"
            className="btn-primary chat-send-btn"
            disabled={isOffline || submitting || !question.trim()}
          >
            {submitting ? 'Asking...' : 'Ask'}
          </button>
        </div>

        <div className="chat-footer-row">
          <span className="char-counter">
            {question.length}/{MAX_QUESTION_LENGTH}
          </span>
        </div>

        {error && (
          <div className="error-banner chat-error" role="alert">
            <span>{error}</span>
            {retryQuestion && (
              <button
                type="button"
                className="btn-secondary btn-small"
                disabled={submitting}
                onClick={() => sendQuestion(retryQuestion, { isRetry: true })}
              >
                Retry
              </button>
            )}
          </div>
        )}
      </form>
    </section>
  );
}
