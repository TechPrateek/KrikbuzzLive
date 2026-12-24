import { useEffect, useRef, useState } from 'react';
import { askMatch } from '../api';
import {
  DEFAULT_SPEECH_LANG,
  MAX_QUESTION_LENGTH,
  createSpeechSynthesisController,
  isSpeechSynthesisSupported,
} from '../speech';
import { useSpeechRecognition } from '../useSpeechRecognition';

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
  const [speakingId, setSpeakingId] = useState(null);

  const listRef = useRef(null);
  const nextIdRef = useRef(1);
  // Guard synchronously against rapid double clicks or Enter + click races.
  const inFlightRef = useRef(false);
  const synthesisRef = useRef(null);
  const ttsSupported = isSpeechSynthesisSupported();

  const speech = useSpeechRecognition({
    lang: DEFAULT_SPEECH_LANG,
    maxLength: MAX_QUESTION_LENGTH,
    isOffline,
    onTranscript: (transcript) => {
      // Populate input only so the fan can review/edit before pressing Ask.
      setQuestion(transcript);
      if (error) {
        setError('');
        setRetryQuestion('');
      }
    },
  });

  useEffect(() => {
    const controller = createSpeechSynthesisController({
      lang: DEFAULT_SPEECH_LANG,
      onStateChange: ({ speakingId: nextId }) => setSpeakingId(nextId),
    });
    synthesisRef.current = controller;
    return () => {
      controller.destroy();
      synthesisRef.current = null;
    };
  }, []);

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

    if (speech.isListening) {
      speech.cancel();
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
    void sendQuestion(question);
  }

  function handleClear() {
    if (submitting) return;
    synthesisRef.current?.stop();
    speech.cancel();
    setMessages([]);
    setError('');
    setRetryQuestion('');
  }

  function handleMicToggle() {
    if (isOffline || submitting || !speech.supported) {
      return;
    }
    if (speech.isListening) {
      speech.stop();
    } else {
      synthesisRef.current?.stop();
      speech.start();
    }
  }

  function handleSpeakToggle(msg) {
    if (!synthesisRef.current) return;
    if (speakingId === msg.id) {
      synthesisRef.current.stop();
    } else {
      synthesisRef.current.speak(msg.id, msg.text);
    }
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
              <div className="ask-bubble-head">
                <span className="ask-role-label">
                  {msg.role === 'user' ? 'You' : 'Match Assistant'}
                </span>
                {msg.role === 'assistant' && ttsSupported && (
                  <button
                    type="button"
                    className={`listen-btn${speakingId === msg.id ? ' listen-btn--active' : ''}`}
                    aria-pressed={speakingId === msg.id}
                    aria-label={speakingId === msg.id ? 'Stop speaking answer' : 'Listen to answer'}
                    onClick={() => handleSpeakToggle(msg)}
                  >
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      {speakingId === msg.id ? (
                        <rect x="6" y="6" width="12" height="12" rx="2" />
                      ) : (
                        <>
                          <path d="M11 5L6 9H2v6h4l5 4V5z" />
                          <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                          <path d="M18.5 5.5a9 9 0 0 1 0 13" />
                        </>
                      )}
                    </svg>
                    <span>{speakingId === msg.id ? 'Stop' : 'Listen'}</span>
                  </button>
                )}
              </div>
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
        <div className="chat-input-row ask-input-row">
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
            type="button"
            className={`mic-btn${speech.isListening ? ' mic-btn--listening' : ''}`}
            disabled={!speech.supported || isOffline || submitting}
            aria-pressed={speech.isListening}
            aria-label={speech.isListening ? 'Stop voice input' : 'Start voice input'}
            title={
              !speech.supported
                ? 'Speech recognition is unavailable in this browser'
                : speech.isListening
                  ? 'Stop listening'
                  : 'Ask with your voice'
            }
            onClick={handleMicToggle}
          >
            {speech.isListening ? (
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0" />
                <path d="M12 18v3" />
                <path d="M9 21h6" />
              </svg>
            )}
          </button>
          <button
            type="submit"
            className="btn-primary chat-send-btn"
            disabled={isOffline || submitting || !question.trim()}
          >
            {submitting ? 'Asking...' : 'Ask'}
          </button>
        </div>

        <div className="voice-status-row" role="status" aria-live="polite">
          <span className={`voice-status voice-status--${speech.status}`}>
            {speech.status === 'listening' && <span className="voice-pulse-dot" aria-hidden="true" />}
            {speech.statusMessage}
          </span>
          {speech.isListening && (
            <button
              type="button"
              className="btn-link voice-cancel-btn"
              onClick={speech.cancel}
            >
              Cancel
            </button>
          )}
        </div>

        <p className="voice-privacy-note">
          Voice uses your browser&apos;s built-in speech recognition (which may use its remote
          service). Audio is never uploaded to Krikbuzz Live, and transcripts are editable before
          sending.
        </p>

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
