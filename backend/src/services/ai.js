const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MODELS = {
  groq: 'llama-3.1-8b-instant',
  gemini: 'gemini-3.5-flash-lite',
};

// Optional test hook so unit and integration tests can mock LLM replies without network calls.
let testAiHandler = null;

function setAiTestHandler(handler) {
  testAiHandler = typeof handler === 'function' ? handler : null;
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
  fetchImpl = fetch,
}) {
  if (testAiHandler) {
    return testAiHandler({ systemPrompt, userPrompt, jsonMode, maxTokens, temperature });
  }

  const { enabled, provider, apiKey, model, timeoutMs } = getAiConfig();
  if (!enabled) {
    throw createAiError('AI_DISABLED', 'AI features are disabled');
  }
  if (!apiKey) {
    throw createAiError('AI_NOT_CONFIGURED', 'AI API key is not configured');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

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
          // Keep latency under 1s for real-time commentary and moderation.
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
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MODELS,
  getAiConfig,
  requestCompletion,
  setAiTestHandler,
};
