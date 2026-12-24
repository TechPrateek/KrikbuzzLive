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

async function requestCompletion({
  systemPrompt,
  userPrompt,
  jsonMode = false,
  maxTokens = 80,
  temperature = 0.3,
  priority = 'background',
  fetchImpl = fetch,
}) {
  const isInteractive = priority === 'interactive';

  // Background commentary yields immediately when chat moderation or Ask the Match is active
  // or while the shared quota cooldown is in effect after a provider 429.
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
    if (testAiHandler) {
      return await testAiHandler({
        systemPrompt,
        userPrompt,
        jsonMode,
        maxTokens,
        temperature,
        priority,
      });
    }

    if (!enabled) {
      throw createAiError('AI_DISABLED', 'AI features are disabled');
    }
    if (!apiKey) {
      throw createAiError('AI_NOT_CONFIGURED', 'AI API key is not configured');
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

      // Respect Retry-After header or "retry in Xs" guidance (clamped 15s..120s) to stop RPM loops.
      let cooldownMs = RATE_LIMIT_COOLDOWN_MS;
      const retryAfterSec = Number(res.headers?.get?.('retry-after'));
      const msgSecMatch = rawMsg.match(/retry\s+in\s+([\d.]+)s/i);
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        cooldownMs = Math.min(MAX_COOLDOWN_MS, Math.max(15000, Math.ceil(retryAfterSec * 1000)));
      } else if (msgSecMatch) {
        const sec = Number(msgSecMatch[1]);
        if (Number.isFinite(sec) && sec > 0) {
          cooldownMs = Math.min(MAX_COOLDOWN_MS, Math.max(15000, Math.ceil(sec * 1000)));
        }
      }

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
  requestCompletion,
  setAiTestHandler,
  resetAiQuotaState,
  isInteractivePriorityActive,
  getRateLimitRemainingMs,
};
