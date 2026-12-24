const {
  getNextProviderReset,
  markProviderDailyExhausted,
  reconcileAiUsage,
  reserveAiBudget,
} = require('./aiQuota');
const {
  callCloudflareModel,
  estimateMaxNeurons,
  getCloudflareModelForCategory,
  isCloudflareConfigured,
} = require('./providers/cloudflare');

const DEFAULT_TIMEOUT_MS = 5000;
const RATE_LIMIT_COOLDOWN_MS = 60000;
const MAX_COOLDOWN_MS = 120000;
const AUTH_DISABLE_MS = 15 * 60 * 1000;

const DEFAULT_MODELS = {
  groq: 'llama-3.1-8b-instant',
  gemini: 'gemini-3.5-flash-lite',
  cloudflare: '@cf/meta/llama-3.1-8b-instruct-fast',
};

// Optional test hook so unit and integration tests can mock LLM replies without network calls.
let testAiHandler = null;
let interactiveInFlight = 0;

// Independent per-provider transient cooldown & auth-disable maps so one provider failure never blocks another.
const providerCooldownUntil = new Map();
const providerAuthDisabledUntil = new Map();

function setAiTestHandler(handler) {
  testAiHandler = typeof handler === 'function' ? handler : null;
}

function resetAiQuotaState() {
  interactiveInFlight = 0;
  providerCooldownUntil.clear();
  providerAuthDisabledUntil.clear();
}

function isInteractivePriorityActive() {
  return interactiveInFlight > 0;
}

function getProviderCooldownRemainingMs(provider, now = Date.now()) {
  const until = providerCooldownUntil.get(provider) || 0;
  return Math.max(0, until - now);
}

function getProviderAuthDisabledRemainingMs(provider, now = Date.now()) {
  const until = providerAuthDisabledUntil.get(provider) || 0;
  return Math.max(0, until - now);
}

function getRateLimitRemainingMs(now = Date.now(), category = 'commentary') {
  const candidates = resolveProviderOrder(category);
  if (candidates.length === 0) return 0;
  const remaining = candidates.map((p) => getProviderCooldownRemainingMs(p, now));
  // Only report global cooldown if every available provider for this task is currently cooling down.
  return remaining.every((ms) => ms > 0) ? Math.min(...remaining) : 0;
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
  const fallbackEnabled = process.env.AI_FALLBACK_ENABLED !== 'false';
  const apiKey = (process.env.AI_API_KEY || '').trim();
  const model = (process.env.AI_MODEL || DEFAULT_MODELS[provider] || DEFAULT_MODELS.gemini).trim();
  const parsedTimeout = Number(process.env.AI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;

  return { enabled, provider, fallbackEnabled, apiKey, model, timeoutMs };
}

function isProviderConfigured(provider) {
  if (provider === 'cloudflare') {
    return isCloudflareConfigured();
  }
  if (provider === 'gemini' || provider === 'groq') {
    return Boolean((process.env.AI_API_KEY || '').trim()) || Boolean(testAiHandler);
  }
  return false;
}

function getModelForProvider(provider, category = 'ask') {
  if (provider === 'cloudflare') {
    return getCloudflareModelForCategory(category);
  }
  if (provider === 'gemini') {
    return (process.env.AI_MODEL || DEFAULT_MODELS.gemini).trim();
  }
  if (provider === 'groq') {
    return (process.env.AI_MODEL || DEFAULT_MODELS.groq).trim();
  }
  return DEFAULT_MODELS.gemini;
}

function parseProviderList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p === 'gemini' || p === 'cloudflare' || p === 'groq');
}

function resolveProviderOrder(category = 'ask', explicitProviders = null) {
  const { provider, fallbackEnabled } = getAiConfig();

  let requested = [];
  if (Array.isArray(explicitProviders) && explicitProviders.length > 0) {
    requested = explicitProviders.map((p) => String(p).trim().toLowerCase());
  } else {
    const taskEnv =
      category === 'commentary'
        ? process.env.AI_COMMENTARY_PROVIDERS
        : category === 'moderation'
          ? process.env.AI_MODERATION_PROVIDERS
          : process.env.AI_ASK_PROVIDERS;

    requested = parseProviderList(taskEnv);
  }

  if (requested.length === 0) {
    if (provider === 'auto') {
      requested = ['cloudflare', 'gemini'];
    } else if (provider === 'cloudflare') {
      requested = fallbackEnabled ? ['cloudflare', 'gemini'] : ['cloudflare'];
    } else if (provider === 'groq') {
      requested = fallbackEnabled ? ['groq', 'cloudflare'] : ['groq'];
    } else {
      requested = fallbackEnabled ? ['gemini', 'cloudflare'] : ['gemini'];
    }
  }

  const unique = [];
  for (const p of requested) {
    if (!unique.includes(p)) {
      unique.push(p);
    }
  }

  // Keep unconfigured providers out unless test handler is installed and matches, or keep primary so missing-key error surfaces cleanly.
  const configured = unique.filter((p) => isProviderConfigured(p));
  if (configured.length > 0) {
    return configured;
  }
  return unique.length > 0 ? [unique[0]] : ['gemini'];
}

function parseRetryDurationMs(rawMsg, retryAfterHeader) {
  const headerSec = Number(retryAfterHeader);
  if (Number.isFinite(headerSec) && headerSec > 0) {
    return Math.ceil(headerSec * 1000);
  }

  // Parse formats such as "17h23m50.08s", "2m30s", or "32.5s" from provider error messages.
  const hmsMatch = String(rawMsg || '').match(/retry\s+in\s+(?:(\d+)h)?(?:(\d+)m)?([\d.]+)s/i);
  if (hmsMatch) {
    const hours = Number(hmsMatch[1] || 0);
    const mins = Number(hmsMatch[2] || 0);
    const secs = Number(hmsMatch[3] || 0);
    const totalMs = Math.ceil((hours * 3600 + mins * 60 + secs) * 1000);
    if (totalMs > 0) return totalMs;
  }

  return null;
}

async function callGeminiOrGroq({
  provider,
  model,
  apiKey,
  systemPrompt,
  userPrompt,
  jsonMode,
  maxTokens,
  temperature,
  timeoutMs,
  fetchImpl,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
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

    const latencyMs = Date.now() - startedAt;

    if (res.status === 401 || res.status === 403) {
      throw createAiError(
        'AI_AUTH_ERROR',
        `${provider} authentication failed (HTTP ${res.status})`,
        res.status
      );
    }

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

      const err = createAiError(
        isDailyExhaustion ? 'AI_DAILY_QUOTA_EXCEEDED' : 'AI_RATE_LIMIT',
        isDailyExhaustion ? 'AI provider daily quota exceeded' : 'AI provider rate limit exceeded',
        429
      );
      err.retryDurationMs = retryDurationMs;
      err.violationSummary = violationSummary;
      err.shortMsg = shortMsg;
      throw err;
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

    const usageMeta = data?.usageMetadata || data?.usage || {};
    return {
      provider,
      model,
      text: text.trim(),
      usage: {
        promptTokens: Number(usageMeta.promptTokenCount ?? usageMeta.prompt_tokens ?? 0) || 0,
        completionTokens:
          Number(usageMeta.candidatesTokenCount ?? usageMeta.completion_tokens ?? 0) || 0,
        totalTokens: Number(usageMeta.totalTokenCount ?? usageMeta.total_tokens ?? 0) || 0,
        neurons: null,
      },
      latencyMs,
    };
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
  }
}

async function attemptSingleProvider({
  provider,
  systemPrompt,
  userPrompt,
  jsonMode,
  maxTokens,
  temperature,
  priority,
  category,
  timeoutMs,
  enforceQuota,
  skipQuota,
  targetPool,
  fetchImpl,
}) {
  if (getProviderAuthDisabledRemainingMs(provider) > 0) {
    throw createAiError('AI_AUTH_ERROR', `${provider} authentication temporarily disabled`);
  }
  if (!priority || priority !== 'interactive') {
    if (getProviderCooldownRemainingMs(provider) > 0) {
      throw createAiError(
        'AI_RATE_LIMIT_COOLDOWN',
        `${provider} cooling down after rate limit`,
        429
      );
    }
  }

  const model = getModelForProvider(provider, category);
  const { apiKey } = getAiConfig();

  if (!testAiHandler && !isProviderConfigured(provider)) {
    throw createAiError('AI_NOT_CONFIGURED', `${provider} credentials are not configured`);
  }

  const estimatedUnits =
    provider === 'cloudflare'
      ? estimateMaxNeurons(model, systemPrompt, userPrompt, maxTokens)
      : 1;

  const shouldEnforceQuota =
    !skipQuota &&
    (enforceQuota === true ||
      (enforceQuota !== false && !testAiHandler && isProviderConfigured(provider)));

  let reservation = null;
  if (shouldEnforceQuota) {
    reservation = await reserveAiBudget(category, {
      provider,
      estimatedUnits,
      targetPool,
    });
    if (!reservation.allowed) {
      const errCode =
        reservation.reason === 'provider_daily_exhausted' ||
        reservation.reason === 'daily_limit_reached'
          ? 'AI_DAILY_QUOTA_EXCEEDED'
          : 'AI_BUDGET_EXHAUSTED';
      throw createAiError(
        errCode,
        `${provider} request blocked (${reservation.reason})`,
        429
      );
    }
  }

  try {
    let result;
    if (testAiHandler) {
      const startedAt = Date.now();
      const raw = await testAiHandler({
        systemPrompt,
        userPrompt,
        jsonMode,
        maxTokens,
        temperature,
        priority,
        category,
        provider,
        model,
      });
      if (typeof raw !== 'string' || !raw.trim()) {
        throw createAiError('AI_INVALID_RESPONSE', 'Test handler returned empty response');
      }
      result = {
        provider,
        model,
        text: raw.trim(),
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, neurons: null },
        latencyMs: Date.now() - startedAt,
      };
    } else if (provider === 'cloudflare') {
      result = await callCloudflareModel({
        systemPrompt,
        userPrompt,
        maxTokens,
        temperature,
        category,
        model,
        timeoutMs,
        fetchImpl,
      });
    } else {
      result = await callGeminiOrGroq({
        provider,
        model,
        apiKey,
        systemPrompt,
        userPrompt,
        jsonMode,
        maxTokens,
        temperature,
        timeoutMs,
        fetchImpl,
      });
    }

    // Reconcile conservative pre-reserved neurons with actual provider usage when available.
    if (
      reservation?.allowed &&
      provider === 'cloudflare' &&
      Number.isFinite(result.usage?.neurons)
    ) {
      await reconcileAiUsage(category, {
        provider: 'cloudflare',
        quotaDate: reservation.quotaDate,
        reservedUnits: reservation.reservedUnits,
        actualUnits: result.usage.neurons,
        targetPool,
      }).catch(() => {});
    }

    return result;
  } catch (err) {
    if (err.code === 'AI_AUTH_ERROR') {
      providerAuthDisabledUntil.set(provider, Date.now() + AUTH_DISABLE_MS);
      console.error(`AI auth error for ${provider}; temporarily disabling ${provider} for 15m.`);
    } else if (err.code === 'AI_DAILY_QUOTA_EXCEEDED' && err.status === 429 && !skipQuota) {
      const retryUntil = err.retryDurationMs
        ? new Date(Date.now() + err.retryDurationMs)
        : getNextProviderReset(provider);
      await markProviderDailyExhausted({ provider, retryUntil, targetPool }).catch(() => {});
      console.warn(
        `AI 429 daily quota exhausted for ${provider} (pause until ${retryUntil.toISOString()})${
          err.violationSummary ? ` [${err.violationSummary}]` : ''
        }${err.shortMsg ? `: ${err.shortMsg}` : ''}`
      );
    } else if (err.code === 'AI_RATE_LIMIT') {
      const cooldownMs =
        err.retryDurationMs !== null && err.retryDurationMs !== undefined
          ? Math.min(MAX_COOLDOWN_MS, Math.max(15000, err.retryDurationMs))
          : RATE_LIMIT_COOLDOWN_MS;
      providerCooldownUntil.set(provider, Date.now() + cooldownMs);
      console.warn(
        `AI 429 rate limit for ${provider} (cooldown ${Math.round(cooldownMs / 1000)}s)${
          err.violationSummary ? ` [${err.violationSummary}]` : ''
        }`
      );
    }
    throw err;
  }
}

async function requestCompletionWithMeta({
  systemPrompt,
  userPrompt,
  jsonMode = false,
  maxTokens = 80,
  temperature = 0.3,
  priority = 'background',
  category = null,
  providers = null,
  validateResponse = null,
  enforceQuota,
  skipQuota = false,
  targetPool,
  fetchImpl = fetch,
}) {
  const isInteractive = priority === 'interactive';
  const resolvedCategory = category || (isInteractive ? 'ask' : 'commentary');

  // Background commentary yields immediately when chat moderation or Ask the Match is active.
  if (!isInteractive && interactiveInFlight > 0) {
    throw createAiError(
      'AI_YIELDED_PRIORITY',
      'Background AI request yielded to interactive traffic',
      503
    );
  }

  const { enabled, timeoutMs } = getAiConfig();
  if (!enabled) {
    throw createAiError('AI_DISABLED', 'AI features are disabled');
  }

  const candidateProviders = resolveProviderOrder(resolvedCategory, providers);
  if (!isInteractive && getRateLimitRemainingMs(Date.now(), resolvedCategory) > 0) {
    throw createAiError(
      'AI_RATE_LIMIT_COOLDOWN',
      'AI provider cooling down after rate limit',
      429
    );
  }

  if (isInteractive) {
    interactiveInFlight += 1;
  }

  const totalBudgetMs = Math.max(timeoutMs * Math.max(1, candidateProviders.length), timeoutMs) + 50;
  const deadline = Date.now() + totalBudgetMs;
  const attempted = [];
  let lastError = null;

  try {
    for (const provider of candidateProviders) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        break;
      }

      attempted.push(provider);
      try {
        const result = await attemptSingleProvider({
          provider,
          systemPrompt,
          userPrompt,
          jsonMode,
          maxTokens,
          temperature,
          priority,
          category: resolvedCategory,
          timeoutMs: Math.min(timeoutMs, remainingMs),
          enforceQuota,
          skipQuota,
          targetPool,
          fetchImpl,
        });

        if (typeof validateResponse === 'function') {
          const check = validateResponse(result.text, result);
          if (!check || !check.valid) {
            lastError = createAiError(
              check?.errorCode || 'AI_INVALID_RESPONSE',
              check?.reason || `${provider} returned invalid task output`
            );
            console.warn(
              `AI failover: ${provider} output invalid (${lastError.message}); trying next provider if available.`
            );
            continue;
          }
          return { ...result, validated: check.value, attempted };
        }

        return { ...result, attempted };
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || createAiError('AI_PROVIDER_ERROR', 'All AI providers failed');
  } finally {
    if (isInteractive) {
      interactiveInFlight = Math.max(0, interactiveInFlight - 1);
    }
  }
}

async function requestCompletion(options) {
  const result = await requestCompletionWithMeta(options);
  return result.text;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MODELS,
  getAiConfig,
  isProviderConfigured,
  getModelForProvider,
  resolveProviderOrder,
  parseRetryDurationMs,
  requestCompletionWithMeta,
  requestCompletion,
  setAiTestHandler,
  resetAiQuotaState,
  isInteractivePriorityActive,
  getRateLimitRemainingMs,
};
