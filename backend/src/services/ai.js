const {
  getNextPacificMidnight,
  markProviderDailyExhausted,
  reserveAiBudget,
} = require('./aiQuota');

const DEFAULT_TIMEOUT_MS = 5000;
const RATE_LIMIT_COOLDOWN_MS = 60000;
const MAX_COOLDOWN_MS = 120000;
const DEFAULT_MODELS = {
  groq: 'llama-3.1-8b-instant',
  gemini: 'gemini-3.5-flash-lite',
};

// Optional test hook so unit and integration tests can mock LLM replies without network calls.
let testAiHandler = null;
let interactiveInFlight = 0;
let sharedRateLimitUntil = 0;

function setAiTestHandler(handler) {
  testAiHandler = typeof handler === 'function' ? handler : null;
}

function resetAiQuotaState() {
  interactiveInFlight = 0;
  sharedRateLimitUntil = 0;
}

function isInteractivePriorityActive() {
  return interactiveInFlight > 0;
}

function getRateLimitRemainingMs(now = Date.now()) {
  return Math.max(0, sharedRateLimitUntil - now);
}

function createAiError(code, message, status = 503) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function getAiConfig() {
  const enabled = process.env.AI_ENABLED !== 'false';
  const provider = (process.env.AI_PROVIDER || 'gemini').trim().toLowerCase();
  const apiKey = (process.env.AI_API_KEY || '').trim();
  const model = (process.env.AI_MODEL || DEFAULT_MODELS[provider] || DEFAULT_MODELS.groq).trim();
  const parsedTimeout = Number(process.env.AI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;

  return { enabled, provider, apiKey, model, timeoutMs };
}

function parseRetryDurationMs(rawMsg, retryAfterHeader) {
  const headerSec = Number(retryAfterHeader);
  if (Number.isFinite(headerSec) && headerSec > 0) {
    return Math.ceil(headerSec * 1000);
  }

  // Parse formats such as "17h23m50.08s", "2m30s", or "32.5s" from provider error messages.
  const hmsMatch = rawMsg.match(/retry\s+in\s+(?:(\d+)h)?(?:(\d+)m)?([\d.]+)s/i);
  if (hmsMatch) {
    const hours = Number(hmsMatch[1] || 0);
    const mins = Number(hmsMatch[2] || 0);
    const secs = Number(hmsMatch[3] || 0);
    const totalMs = Math.ceil((hours * 3600 + mins * 60 + secs) * 1000);
    if (totalMs > 0) return totalMs;
  }

  return null;
}

async function requestCompletion({
  systemPrompt,
  userPrompt,
  jsonMode = false,
  maxTokens = 80,
  temperature = 0.3,
  priority = 'background',
  category = null,
  enforceQuota,
  skipQuota = false,
  targetPool,
  fetchImpl = fetch,
}) {
  const isInteractive = priority === 'interactive';
  const resolvedCategory = category || (isInteractive ? 'ask' : 'commentary');

  // Background commentary yields immediately when chat moderation or Ask the Match is active
  // or while the shared temporary RPM cooldown is in effect.
  if (!isInteractive) {
    if (interactiveInFlight > 0) {
      throw createAiError(
        'AI_YIELDED_PRIORITY',
        'Background AI request yielded to interactive traffic',
        503
      );
    }
    if (Date.now() < sharedRateLimitUntil) {
      throw createAiError(
        'AI_RATE_LIMIT_COOLDOWN',
        'AI provider cooling down after rate limit',
        429
      );
    }
  }

  if (isInteractive) {
    interactiveInFlight += 1;
  }

  const controller = new AbortController();
  const { enabled, provider, apiKey, model, timeoutMs } = getAiConfig();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (!enabled) {
      throw createAiError('AI_DISABLED', 'AI features are disabled');
    }

    const shouldEnforceQuota =
      !skipQuota &&
      (enforceQuota === true ||
        (enforceQuota !== false && !testAiHandler && Boolean(apiKey)));

    if (!testAiHandler && !apiKey) {
      throw createAiError('AI_NOT_CONFIGURED', 'AI API key is not configured');
    }

    if (shouldEnforceQuota) {
      const reservation = await reserveAiBudget(resolvedCategory, { targetPool });
      if (!reservation.allowed) {
        const errCode =
          reservation.reason === 'provider_daily_exhausted' ||
          reservation.reason === 'daily_limit_reached'
            ? 'AI_DAILY_QUOTA_EXCEEDED'
            : 'AI_BUDGET_EXHAUSTED';
        throw createAiError(errCode, `AI request blocked (${reservation.reason})`, 429);
      }
    }

    if (testAiHandler) {
      return await testAiHandler({
        systemPrompt,
        userPrompt,
        jsonMode,
        maxTokens,
        temperature,
        priority,
        category: resolvedCategory,
      });
    }

    let url;
    let headers;
    let body;

    if (provider === 'groq') {
      url = 'https://api.groq.com/openai/v1/chat/completions';
      headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      };
      body = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        max_tokens: maxTokens,
        temperature,
        ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      };
    } else if (provider === 'gemini') {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent`;
      headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      };
      body = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          temperature,
          // Keep latency low for real-time commentary, moderation, and Ask the Match.
          ...(model.startsWith('gemini-3')
            ? { thinkingConfig: { thinkingLevel: 'minimal' } }
            : model.startsWith('gemini-2.5')
              ? { thinkingConfig: { thinkingBudget: 0 } }
              : {}),
          ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
        },
      };
    } else {
      throw createAiError('AI_UNSUPPORTED_PROVIDER', `Unsupported AI provider: ${provider}`);
    }

    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (res.status === 429) {
      const errBody = await res.json().catch(() => null);
      const rawMsg = typeof errBody?.error?.message === 'string' ? errBody.error.message : '';
      const shortMsg = rawMsg.replace(/\s+/g, ' ').trim().slice(0, 600);
      const details = Array.isArray(errBody?.error?.details) ? errBody.error.details : [];
      const quotaDetail = details.find((d) => Array.isArray(d.violations));
      const violationSummary = quotaDetail
        ? quotaDetail.violations
            .map((v) => `${v.quotaId || ''}:${v.quotaMetric || ''}`)
            .filter(Boolean)
            .join(', ')
        : '';

      const retryDurationMs = parseRetryDurationMs(rawMsg, res.headers?.get?.('retry-after'));
      const isDailyExhaustion =
        /per_day|PerDay|free_tier_requests|daily/i.test(`${violationSummary} ${rawMsg}`) ||
        (retryDurationMs !== null && retryDurationMs >= 5 * 60 * 1000);

      if (isDailyExhaustion) {
        const retryUntil = retryDurationMs
          ? new Date(Date.now() + retryDurationMs)
          : getNextPacificMidnight();
        if (!skipQuota) {
          await markProviderDailyExhausted({ retryUntil, targetPool }).catch(() => {});
        }
        console.warn(
          `AI 429 daily quota exhausted (pause until ${retryUntil.toISOString()})${
            violationSummary ? ` [${violationSummary}]` : ''
          }${shortMsg ? `: ${shortMsg}` : ''}`
        );
        throw createAiError('AI_DAILY_QUOTA_EXCEEDED', 'AI provider daily quota exceeded', 429);
      }

      // Temporary RPM cooldown (clamped 15s..120s).
      const cooldownMs =
        retryDurationMs !== null
          ? Math.min(MAX_COOLDOWN_MS, Math.max(15000, retryDurationMs))
          : RATE_LIMIT_COOLDOWN_MS;

      sharedRateLimitUntil = Date.now() + cooldownMs;
      console.warn(
        `AI 429 rate limit (cooldown ${Math.round(cooldownMs / 1000)}s)${
          violationSummary ? ` [${violationSummary}]` : ''
        }${shortMsg ? `: ${shortMsg}` : ''}`
      );
      throw createAiError('AI_RATE_LIMIT', 'AI provider rate limit exceeded', 429);
    }
    if (!res.ok) {
      throw createAiError('AI_PROVIDER_ERROR', `AI provider returned HTTP ${res.status}`);
    }

    const data = await res.json().catch(() => null);
    const text =
      provider === 'groq'
        ? data?.choices?.[0]?.message?.content
        : data?.candidates?.[0]?.content?.parts?.[0]?.text;

    if (typeof text !== 'string' || !text.trim()) {
      throw createAiError('AI_INVALID_RESPONSE', 'AI provider returned empty or invalid payload');
    }

    return text.trim();
  } catch (err) {
    if (err.name === 'AbortError') {
      throw createAiError('AI_TIMEOUT', `AI request timed out after ${timeoutMs}ms`);
    }
    if (err.code && err.code.startsWith('AI_')) {
      throw err;
    }
    throw createAiError('AI_NETWORK_ERROR', 'AI provider request failed');
  } finally {
    clearTimeout(timer);
    if (isInteractive) {
      interactiveInFlight = Math.max(0, interactiveInFlight - 1);
    }
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MODELS,
  getAiConfig,
  parseRetryDurationMs,
  requestCompletion,
  setAiTestHandler,
  resetAiQuotaState,
  isInteractivePriorityActive,
  getRateLimitRemainingMs,
};
