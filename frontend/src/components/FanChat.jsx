import { useEffect, useRef, useState } from 'react';
import { postChatMessage } from '../api';

const MAX_LENGTH = 300;

function formatTime(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function FanChat({
  matchId,
  token,
  currentUser,
  messages,
  loading,
  isOffline = false,
  onMessageSent,
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [retryText, setRetryText] = useState('');

  const listRef = useRef(null);
  const isNearBottomRef = useRef(true);

  function handleScroll() {
    const el = listRef.current;
    if (!el) return;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  }

  useEffect(() => {
    const el = listRef.current;
    if (!el || !isNearBottomRef.current) {
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  async function sendText(messageText) {
    const trimmed = messageText.trim();
    if (isOffline || !trimmed || sending) {
      return;
    }
    if (trimmed.length > MAX_LENGTH) {
      setError(`Message must be ${MAX_LENGTH} characters or fewer.`);
      return;
    }

    setSending(true);
    setError('');
    setRetryText('');

    try {
      const data = await postChatMessage(matchId, token, trimmed);
      onMessageSent(data.message);
      setText('');
      isNearBottomRef.current = true;
    } catch (err) {
      if (err.status === 401) {
        setError('Session expired.');
      } else if (err.status === 422) {
        setError('Message blocked by moderation.');
      } else if (err.status === 429) {
        setError('Too many messages. Please try again shortly.');
      } else if (err.status === 503) {
        setError('Moderation is temporarily unavailable. Please try again shortly.');
        setRetryText(trimmed);
      } else if (!err.status) {
        // Network failure: expose a manual Retry button instead of auto-retrying duplicates.
        setError('Network error. Message was not sent.');
        setRetryText(trimmed);
      } else {
        setError(err.message || 'Could not send message.');
      }
    } finally {
      setSending(false);
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    void sendText(text);
  }

  function handleRetry() {
    if (retryText) {
      void sendText(retryText);
    }
  }

  if (loading) {
    return (
      <section id="section-chat" className="card" aria-label="Fan chat">
        <h2 className="section-title">Fan Chat</h2>
        <div className="skeleton skeleton-row" />
        <div className="skeleton skeleton-row" />
      </section>
    );
  }

  return (
    <section id="section-chat" className="card chat-card" aria-label="Fan chat">
      <div className="section-header">
        <div>
          <p className="section-eyebrow">Community Room</p>
          <h2 className="section-title">Fan Chat</h2>
        </div>
        <span className="count-pill">Latest {messages.length}</span>
      </div>

      <div
        ref={listRef}
        onScroll={handleScroll}
        className="chat-messages"
        role="log"
        aria-live="off"
      >
        {messages.length === 0 ? (
          <p className="empty-state-compact">No chat messages yet. Say hello!</p>
        ) : (
          messages.map((msg) => {
            const isOwn = currentUser && msg.user_id === currentUser.id;
            return (
              <div
                key={msg.id}
                className={`chat-msg${isOwn ? ' chat-msg--own' : ''}`}
              >
                <div className="chat-msg-meta">
                  <span className="chat-sender">
                    {msg.user_name}
                    {isOwn ? ' (You)' : ''}
                  </span>
                  <time className="chat-time" dateTime={msg.created_at}>
                    {formatTime(msg.created_at)}
                  </time>
                </div>
                <p className="chat-text">{msg.text}</p>
              </div>
            );
          })
        )}
      </div>

      {isOffline && (
        <p className="offline-notice" role="status">
          Internet connection required to send chat messages.
        </p>
      )}

      <form onSubmit={handleSubmit} className="chat-form">
        <label htmlFor="fan-chat-input" className="chat-label">
          Message
        </label>
        <div className="chat-input-row">
          <input
            id="fan-chat-input"
            type="text"
            maxLength={MAX_LENGTH}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (error) {
                setError('');
                setRetryText('');
              }
            }}
            placeholder={isOffline ? 'Chat paused while offline' : 'Cheer for your team...'}
            disabled={isOffline || sending}
          />
          <button
            type="submit"
            className="btn-primary chat-send-btn"
            disabled={isOffline || sending || !text.trim()}
          >
            {sending ? 'Sending...' : 'Send'}
          </button>
        </div>

        <div className="chat-footer-row">
          <span className="char-counter">{text.length}/{MAX_LENGTH}</span>
        </div>

        {error && (
          <div className="error-banner chat-error" role="alert">
            <span>{error}</span>
            {retryText && (
              <button type="button" className="btn-secondary btn-small" onClick={handleRetry}>
                Retry
              </button>
            )}
          </div>
        )}
      </form>
    </section>
  );
}
