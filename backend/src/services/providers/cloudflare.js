// Cloudflare Workers AI REST adapter. Keep credentials strictly on the backend.
const DEFAULT_CLOUDFLARE_MODELS = {
  commentary: '@cf/meta/llama-3.1-8b-instruct-fast',
  moderation: '@cf/meta/llama-3.1-8b-instruct-fast',
  ask: '@cf/openai/gpt-oss-20b',
};

// Official Workers AI per-million token-to-neuron rates used when API usage.neurons is absent.
const MODEL_NEURON_RATES_PER_M = {
  '@cf/ibm-granite/granite-4.0-h-micro': { input: 1542, output: 10158 },
  '@cf/openai/gpt-oss-20b': { input: 18182, output: 27273 },
  '@cf/meta/llama-guard-3-8b': { input: 44003, output: 2730 },
  '@cf/meta/llama-3.1-8b-instruct-fast': { input: 4110, output: 34800 },
};

const DEFAULT_FALLBACK_RATES = { input: 10000, output: 35000 };
let warnedLlamaGuardSwap = false;
let warnedGraniteSwap = false;

function getCloudflareCredentials() {
  return {
    accountId: (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim(),
    apiToken: (process.env.CLOUDFLARE_API_TOKEN || '').trim(),
  };
}

function isCloudflareConfigured() {
  const { accountId, apiToken } = getCloudflareCredentials();
  return Boolean(accountId && apiToken);
}

function getCloudflareModelForCategory(category = 'ask') {
  if (category === 'commentary') {
    const configured = (process.env.CLOUDFLARE_COMMENTARY_MODEL || '').trim();
    // Granite 4.0 H Micro invented "is out" on dot balls and "caught by" on wickets; prefer Llama 3.1 8B Fast.
    if (
      configured === '@cf/ibm-granite/granite-4.0-h-micro' &&
      process.env.CLOUDFLARE_ALLOW_GRANITE !== 'true'
    ) {
      if (!warnedGraniteSwap) {
        warnedGraniteSwap = true;
        console.info(
          'Cloudflare commentary: routing to @cf/meta/llama-3.1-8b-instruct-fast instead of @cf/ibm-granite/granite-4.0-h-micro for factual accuracy and lower latency.'
        );
      }
      return DEFAULT_CLOUDFLARE_MODELS.commentary;
    }
    return configured || DEFAULT_CLOUDFLARE_MODELS.commentary;
  }
  if (category === 'moderation') {
    const configured = (process.env.CLOUDFLARE_MODERATION_MODEL || '').trim();
    // Llama Guard 3 8B missed disguised cricket insults (e.g. tr4sh, id10t) in benchmark testing.
    if (
      configured === '@cf/meta/llama-guard-3-8b' &&
      process.env.CLOUDFLARE_ALLOW_LLAMA_GUARD !== 'true'
    ) {
      if (!warnedLlamaGuardSwap) {
        warnedLlamaGuardSwap = true;
        console.info(
          'Cloudflare moderation: routing to @cf/meta/llama-3.1-8b-instruct-fast instead of @cf/meta/llama-guard-3-8b for reliable disguised-abuse detection.'
        );
      }
      return DEFAULT_CLOUDFLARE_MODELS.moderation;
    }
    return configured || DEFAULT_CLOUDFLARE_MODELS.moderation;
  }
  return (process.env.CLOUDFLARE_ASK_MODEL || '').trim() || DEFAULT_CLOUDFLARE_MODELS.ask;
}

function computeNeuronsFromTokens(model, inputTokens = 0, outputTokens = 0) {
  const rates = MODEL_NEURON_RATES_PER_M[model] || DEFAULT_FALLBACK_RATES;
  const inNeurons = (Math.max(0, Number(inputTokens) || 0) / 1_000_000) * rates.input;
  const outNeurons = (Math.max(0, Number(outputTokens) || 0) / 1_000_000) * rates.output;
  return Number((inNeurons + outNeurons).toFixed(4));
}

// Reserve a conservative ceiling before sending the HTTP request so concurrent calls stay within budget.
function estimateMaxNeurons(model, systemPrompt = '', userPrompt = '', maxTokens = 120) {
  const approxInputTokens = Math.ceil((String(systemPrompt).length + String(userPrompt).length) / 3) + 64;
  const cappedOutputTokens = Math.max(60, Number(maxTokens) || 120);
  const raw = computeNeuronsFromTokens(model, approxInputTokens, cappedOutputTokens);
  return Math.max(2, Number((raw * 1.5).toFixed(2)));
}

function parseLlamaGuardOutput(rawText) {
  if (typeof rawText !== 'string') return null;
  const lines = rawText
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const first = lines[0].toLowerCase();
  if (first === 'safe') {
    return JSON.stringify({ allowed: true, reason: 'safe' });
  }
  if (first === 'unsafe') {
    const code = lines[1] ? `unsafe:${lines[1]}` : 'unsafe';
    return JSON.stringify({ allowed: false, reason: code });
  }
  return null;
}

function buildCloudflarePayload(model, { systemPrompt, userPrompt, maxTokens, temperature }) {
  if (model.includes('gpt-oss')) {
    return {
      input: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      reasoning: { effort: 'low' },
      max_output_tokens: Math.max(400, (Number(maxTokens) || 120) * 3),
    };
  }

  if (model === '@cf/meta/llama-guard-3-8b') {
    return {
      messages: [{ role: 'user', content: userPrompt }],
    };
  }

  return {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    max_tokens: maxTokens,
    temperature,
  };
}

function extractCloudflareText(data, model) {
  const result = data?.result ?? data;
  if (!result || typeof result !== 'object') {
    return null;
  }

  // OpenAI-compatible choices array (Granite & Llama instruct models return choices[0].message.content).
  const choiceContent = result.choices?.[0]?.message?.content;
  if (typeof choiceContent === 'string' && choiceContent.trim()) {
    return choiceContent.trim();
  }

  // OpenAI Responses API structure used by @cf/openai/gpt-oss-20b.
  if (Array.isArray(result.output)) {
    const msgItem = result.output.find((item) => item && item.type === 'message');
    const textPart = Array.isArray(msgItem?.content)
      ? msgItem.content.find((c) => c && typeof c.text === 'string' && c.text.trim())
      : null;
    if (textPart) {
      return textPart.text.trim();
    }
  }

  // Cloudflare native result.response (may arrive pre-parsed as object/array when JSON is returned).
  if (result.response !== undefined && result.response !== null) {
    if (typeof result.response === 'string') {
      if (model === '@cf/meta/llama-guard-3-8b') {
        return parseLlamaGuardOutput(result.response) || result.response.trim();
      }
      return result.response.trim() || null;
    }
    if (typeof result.response === 'object') {
      return JSON.stringify(result.response);
    }
  }

  return null;
}

function extractCloudflareUsage(data, model) {
  const rawUsage = data?.result?.usage || data?.usage || null;
  if (!rawUsage || typeof rawUsage !== 'object') {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0, neurons: null };
  }

  const promptTokens = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0) || 0;
  const completionTokens = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0) || 0;
  const totalTokens = Number(rawUsage.total_tokens ?? promptTokens + completionTokens) || 0;

  let neurons = null;
  if (Number.isFinite(Number(rawUsage.neurons)) && Number(rawUsage.neurons) > 0) {
    neurons = Number(Number(rawUsage.neurons).toFixed(4));
  } else if (promptTokens > 0 || completionTokens > 0) {
    neurons = computeNeuronsFromTokens(model, promptTokens, completionTokens);
  }

  return { promptTokens, completionTokens, totalTokens, neurons };
}

function createProviderError(code, message, status = 503) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

async function callCloudflareModel({
  systemPrompt,
  userPrompt,
  maxTokens = 120,
  temperature = 0.2,
  category = 'ask',
  model,
  timeoutMs = 5000,
  fetchImpl = fetch,
}) {
  const { accountId, apiToken } = getCloudflareCredentials();
  if (!accountId || !apiToken) {
    throw createProviderError('AI_NOT_CONFIGURED', 'Cloudflare credentials are not configured');
  }

  const resolvedModel = model || getCloudflareModelForCategory(category);
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    accountId
  )}/ai/run/${resolvedModel}`;

  const payload = buildCloudflarePayload(resolvedModel, {
    systemPrompt,
    userPrompt,
    maxTokens,
    temperature,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;

    if (res.status === 401 || res.status === 403) {
      throw createProviderError(
        'AI_AUTH_ERROR',
        `Cloudflare authentication failed (HTTP ${res.status})`,
        res.status
      );
    }

    if (res.status === 429) {
      const errJson = await res.json().catch(() => null);
      const rawMsg =
        (Array.isArray(errJson?.errors) && errJson.errors[0]?.message) ||
        errJson?.error?.message ||
        '';
      const isDaily = /daily|neuron|quota|per\s*day/i.test(rawMsg);
      const retryHeader = Number(res.headers?.get?.('retry-after'));
      const err = createProviderError(
        isDaily ? 'AI_DAILY_QUOTA_EXCEEDED' : 'AI_RATE_LIMIT',
        rawMsg ? `Cloudflare rate limit: ${rawMsg.slice(0, 200)}` : 'Cloudflare rate limit exceeded',
        429
      );
      if (Number.isFinite(retryHeader) && retryHeader > 0) {
        err.retryDurationMs = Math.ceil(retryHeader * 1000);
      }
      throw err;
    }

    if (!res.ok) {
      throw createProviderError(
        'AI_PROVIDER_ERROR',
        `Cloudflare Workers AI returned HTTP ${res.status}`,
        res.status >= 500 ? 503 : res.status
      );
    }

    const data = await res.json().catch(() => null);
    if (data && data.success === false) {
      const errMsg = data?.errors?.[0]?.message || 'Cloudflare API returned success=false';
      if (/neuron|quota|daily/i.test(errMsg)) {
        throw createProviderError('AI_DAILY_QUOTA_EXCEEDED', errMsg.slice(0, 200), 429);
      }
      throw createProviderError('AI_PROVIDER_ERROR', errMsg.slice(0, 200), 503);
    }

    const text = extractCloudflareText(data, resolvedModel);
    if (!text) {
      throw createProviderError(
        'AI_INVALID_RESPONSE',
        'Cloudflare Workers AI returned empty or malformed payload'
      );
    }

    const usage = extractCloudflareUsage(data, resolvedModel);
    return {
      provider: 'cloudflare',
      model: resolvedModel,
      text,
      usage,
      latencyMs,
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      throw createProviderError('AI_TIMEOUT', `Cloudflare request timed out after ${timeoutMs}ms`);
    }
    if (err.code && err.code.startsWith('AI_')) {
      throw err;
    }
    throw createProviderError('AI_NETWORK_ERROR', 'Cloudflare Workers AI network failure');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_CLOUDFLARE_MODELS,
  MODEL_NEURON_RATES_PER_M,
  isCloudflareConfigured,
  getCloudflareModelForCategory,
  computeNeuronsFromTokens,
  estimateMaxNeurons,
  parseLlamaGuardOutput,
  buildCloudflarePayload,
  extractCloudflareText,
  extractCloudflareUsage,
  callCloudflareModel,
};
