import { useEffect, useState } from 'react';

const CATEGORY_META = {
  batting: { label: 'Batting', className: 'summary-cat--batting' },
  bowling: { label: 'Bowling', className: 'summary-cat--bowling' },
  scoring: { label: 'Total', className: 'summary-cat--scoring' },
  extras: { label: 'Extras', className: 'summary-cat--extras' },
  momentum: { label: 'Momentum', className: 'summary-cat--momentum' },
  result: { label: 'Result', className: 'summary-cat--result' },
};

function CategoryIcon({ category }) {
  if (category === 'batting') {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M5 19L19 5" />
        <path d="M14 5h5v5" />
        <path d="M4 15l5 5" />
      </svg>
    );
  }
  if (category === 'bowling') {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="12" cy="12" r="8" />
        <path d="M9 6.5c1.6 2.8 1.6 8.2 0 11" />
        <path d="M15 6.5c-1.6 2.8-1.6 8.2 0 11" />
      </svg>
    );
  }
  if (category === 'momentum') {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
      </svg>
    );
  }
  if (category === 'result') {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M6 4h12v4a6 6 0 0 1-12 0V4z" />
        <path d="M9 20h6" />
        <path d="M12 14v6" />
      </svg>
    );
  }
  if (category === 'extras') {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 8v8" />
        <path d="M8 12h8" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M4 19h16" />
      <path d="M7 15V9" />
      <path d="M12 15V5" />
      <path d="M17 15v-4" />
    </svg>
  );
}

function getSourceMeta(summary) {
  if (summary.source === 'ai') {
    const providerName = summary.provider
      ? summary.provider.charAt(0).toUpperCase() + summary.provider.slice(1)
      : 'AI';
    return {
      label: `AI-assisted (${providerName})`,
      className: 'summary-source--ai',
    };
  }
  return {
    label: 'Database fallback',
    className: 'summary-source--fallback',
  };
}

function formatSummaryKey(item) {
  return `${item.match_id || 'demo'}:${item.cycle}:${item.innings}`;
}

export default function InningsSummary({ summaries = [], currentCycle = 1, loading = false }) {
  const [selectedKey, setSelectedKey] = useState('');

  useEffect(() => {
    if (summaries.length === 0) {
      setSelectedKey('');
      return;
    }
    const keys = summaries.map(formatSummaryKey);
    if (!selectedKey || !keys.includes(selectedKey)) {
      setSelectedKey(keys[0]);
    }
  }, [summaries, selectedKey]);

  if (loading) {
    return (
      <section id="section-summary" className="card summary-card" aria-label="Innings Summary">
        <div className="section-header">
          <div>
            <p className="section-eyebrow">Completed Innings</p>
            <h2 className="section-title">Innings Summary</h2>
          </div>
        </div>
        <div className="skeleton skeleton-row" />
      </section>
    );
  }

  const active =
    summaries.find((item) => formatSummaryKey(item) === selectedKey) || summaries[0] || null;

  return (
    <section id="section-summary" className="card summary-card" aria-label="Innings Summary">
      <div className="section-header">
        <div>
          <p className="section-eyebrow">Completed Innings</p>
          <h2 className="section-title">Innings Summary</h2>
        </div>

        {active && (
          <span className={`summary-source-pill ${getSourceMeta(active).className}`}>
            {getSourceMeta(active).label}
          </span>
        )}
      </div>

      {!active ? (
        <p className="empty-state">
          No completed innings yet. Three verified highlights will appear here automatically when
          an innings ends.
        </p>
      ) : (
        <>
          {summaries.length > 1 && (
            <div className="summary-tabs" role="tablist" aria-label="Recent completed innings">
              {summaries.slice(0, 4).map((item) => {
                const key = formatSummaryKey(item);
                const isSelected = key === formatSummaryKey(active);
                const isPrevCycle = Number(item.cycle) < Number(currentCycle);
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`summary-tab${isSelected ? ' summary-tab--active' : ''}`}
                    onClick={() => setSelectedKey(key)}
                  >
                    C{item.cycle} &bull; Inn {item.innings}
                    {isPrevCycle ? ' (Prev)' : ''}
                  </button>
                );
              })}
            </div>
          )}

          <div className="summary-hero">
            <div className="summary-hero-left">
              <div className="summary-badge-row">
                <span className="innings-pill">
                  {Number(active.innings) === 2 ? '2nd Innings' : '1st Innings'} Completed
                </span>
                {Number(active.cycle) < Number(currentCycle) ? (
                  <span className="summary-prev-cycle">Previous Cycle (C{active.cycle})</span>
                ) : (
                  <span className="sim-pill">Cycle {active.cycle}</span>
                )}
              </div>
              <p className="summary-team-line">
                <strong>{active.batting_team}</strong> vs {active.bowling_team}
              </p>
              {active.result_text && <p className="summary-result">{active.result_text}</p>}
            </div>

            <div className="summary-hero-score">
              <span className="summary-score-total">
                {active.runs}/{active.wickets}
              </span>
              <span className="summary-score-meta">
                {active.overs} ov &bull; RR {Number(active.run_rate || 0).toFixed(2)}
              </span>
            </div>
          </div>

          <div className="summary-highlights-grid">
            {(Array.isArray(active.highlights) ? active.highlights : []).slice(0, 3).map((hl, idx) => {
              const meta = CATEGORY_META[hl.category] || CATEGORY_META.scoring;
              return (
                <article
                  key={`${formatSummaryKey(active)}-hl-${idx}`}
                  className="summary-highlight-card"
                >
                  <div className="summary-highlight-top">
                    <span className={`summary-cat-badge ${meta.className}`}>
                      <CategoryIcon category={hl.category} />
                      <span>{meta.label}</span>
                    </span>
                    <span className="summary-hl-index">#{idx + 1}</span>
                  </div>
                  <h3 className="summary-hl-title">{hl.title}</h3>
                  <p className="summary-hl-text">{hl.text}</p>
                </article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
