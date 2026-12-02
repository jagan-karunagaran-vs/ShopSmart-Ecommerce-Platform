import AppError from '../utils/AppError.js';

// Provider-agnostic client for any OpenAI-compatible chat API
// (Groq by default; OpenRouter works by changing AI_BASE_URL).
const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'openai/gpt-oss-20b';
const TIMEOUT_MS = 25000;
const MAX_ATTEMPTS = 3;
const MAX_OUTPUT_TOKENS = 2048;

// Letters, digits and . _ : / - (OpenRouter uses "vendor/model:free").
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const safeCode = (value) =>
  typeof value === 'string' && /^[A-Z0-9_]{1,80}$/i.test(value)
    ? value
    : 'UNKNOWN';

const safeMessage = (value) =>
  typeof value === 'string'
    ? value.replace(/\s+/g, ' ').slice(0, 300)
    : undefined;

const retryableStatus = (status) =>
  [408, 500, 502, 503, 504].includes(status);

// Removes whitespace and accidental quotes pasted into Render env values.
const cleanEnv = (value) =>
  typeof value === 'string'
    ? value.trim().replace(/^["']+|["']+$/g, '').trim()
    : '';

const stripMarkdownJsonFences = (raw) => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  return trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
};

// Converts the Gemini-style schema used by aiSearchService
// ({ type: 'OBJECT', nullable: true, ... }) to standard JSON Schema
// that satisfies strict structured-output rules:
// every property required, additionalProperties: false, nullable as a union.
const toJsonSchema = (node) => {
  if (!node || typeof node !== 'object') return node;

  const baseType = String(node.type || 'object').toLowerCase();
  const out = { type: node.nullable ? [baseType, 'null'] : baseType };

  if (node.properties) {
    out.properties = Object.fromEntries(
      Object.entries(node.properties).map(([key, value]) => [
        key,
        toJsonSchema(value),
      ])
    );
    out.required = Object.keys(node.properties);
    out.additionalProperties = false;
  }

  if (node.items) out.items = toJsonSchema(node.items);
  if (node.enum) out.enum = node.enum;

  return out;
};

function buildRequestBody({
  model,
  baseUrl,
  systemInstruction,
  input,
  responseSchema,
  mode,
}) {
  const inputText =
    typeof input === 'string' ? input : JSON.stringify(input);

  let system = systemInstruction.trim();

  const body = {
    model,
    temperature: 0,
    max_tokens: MAX_OUTPUT_TOKENS,
  };

  if (mode === 'json_schema' && responseSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: 'search_result',
        strict: true,
        schema: toJsonSchema(responseSchema),
      },
    };
  } else {
    // JSON object mode only guarantees valid JSON, so describe the shape.
    body.response_format = { type: 'json_object' };

    if (responseSchema) {
      system += `\n\nReturn ONLY a raw JSON object (no markdown) matching this schema:\n${JSON.stringify(
        toJsonSchema(responseSchema)
      )}`;
    } else {
      system += '\n\nReturn ONLY a raw JSON object (no markdown).';
    }
  }

  // Reasoning tokens count against max_tokens, so keep reasoning short.
  if (
    model.toLowerCase().startsWith('openai/gpt-oss') &&
    baseUrl.includes('groq.com')
  ) {
    body.reasoning_effort = 'low';
  }

  body.messages = [
    { role: 'system', content: system },
    { role: 'user', content: inputText },
  ];

  return body;
}

async function callProvider(endpoint, apiKey, model, requestBody) {
  let lastResponse;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      TIMEOUT_MS
    );

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      lastResponse = response;

      if (
        retryableStatus(response.status) &&
        attempt < MAX_ATTEMPTS
      ) {
        await response.body?.cancel().catch(() => {});
        await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }

      return response;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new AppError(
          'AI search timed out. Please try again.',
          504
        );
      }

      if (attempt === MAX_ATTEMPTS) {
        throw new AppError(
          'Could not connect to the AI service.',
          503
        );
      }

      console.error('[AI Search] Network retry', {
        attempt,
        model,
        code: safeCode(error?.cause?.code),
      });

      await sleep(1000 * 2 ** (attempt - 1));
    } finally {
      clearTimeout(timeout);
    }
  }

  return lastResponse;
}

// Returns { status: 'ok', result } | { status: 'schema_rejected' }
// | { status: 'failed', httpStatus }. Throws only for auth errors.
async function tryModel({
  endpoint,
  baseUrl,
  apiKey,
  model,
  mode,
  systemInstruction,
  input,
  responseSchema,
}) {
  const requestBody = buildRequestBody({
    model,
    baseUrl,
    systemInstruction,
    input,
    responseSchema,
    mode,
  });

  let response;

  try {
    response = await callProvider(
      endpoint,
      apiKey,
      model,
      requestBody
    );
  } catch (error) {
    console.error('[AI Search] Model request failed', {
      model,
      mode,
      statusCode: error?.statusCode || 503,
    });
    return { status: 'failed', httpStatus: error?.statusCode || 503 };
  }

  let payload;

  try {
    payload = await response.json();
  } catch {
    console.error('[AI Search] Invalid provider response', {
      model,
      mode,
      httpStatus: response.status,
    });
    return { status: 'failed', httpStatus: 502 };
  }

  if (!response.ok) {
    const providerError = payload?.error;

    console.error('[AI Search] Provider error', {
      model,
      mode,
      endpoint,
      httpStatus: response.status,
      providerStatus: safeCode(
        providerError?.code ?? providerError?.type
      ),
      providerMessage: safeMessage(providerError?.message),
    });

    if ([401, 403].includes(response.status)) {
      throw new AppError(
        'AI API access was denied. Check your API configuration.',
        503
      );
    }

    // 400 in json_schema mode usually means the model/provider does not
    // support strict schemas; the caller retries in json_object mode.
    if (response.status === 400 && mode === 'json_schema') {
      return { status: 'schema_rejected' };
    }

    return { status: 'failed', httpStatus: response.status };
  }

  const choice = payload?.choices?.[0];

  if (!choice || choice.finish_reason === 'content_filter') {
    console.error('[AI Search] Incomplete response', {
      model,
      mode,
      finishReason: safeCode(choice?.finish_reason),
    });
    return { status: 'failed', httpStatus: 502 };
  }

  const content =
    typeof choice.message?.content === 'string'
      ? choice.message.content
      : '';

  const text = stripMarkdownJsonFences(content);

  if (!text) {
    console.error('[AI Search] Empty model output', {
      model,
      mode,
      finishReason: safeCode(choice.finish_reason),
      completionTokens: payload?.usage?.completion_tokens,
    });
    return { status: 'failed', httpStatus: 502 };
  }

  try {
    const result = JSON.parse(text);

    if (
      result === null ||
      typeof result !== 'object' ||
      Array.isArray(result)
    ) {
      throw new Error('Unexpected JSON structure');
    }

    console.info('[AI Search] Success', {
      model,
      mode,
      promptTokens: payload?.usage?.prompt_tokens,
      completionTokens: payload?.usage?.completion_tokens,
    });

    return { status: 'ok', result };
  } catch {
    console.error('[AI Search] Invalid JSON output', {
      model,
      mode,
      finishReason: safeCode(choice.finish_reason),
    });
    return { status: 'failed', httpStatus: 502 };
  }
}

export const generateAIJson = async ({
  systemInstruction,
  input,
  responseSchema,
}) => {
  const apiKey = cleanEnv(process.env.AI_API_KEY);
  const baseUrl = (
    cleanEnv(process.env.AI_BASE_URL) || DEFAULT_BASE_URL
  ).replace(/\/+$/, '');

  const primaryModel =
    cleanEnv(process.env.AI_MODEL) || DEFAULT_MODEL;
  const fallbackModel = cleanEnv(process.env.AI_FALLBACK_MODEL);

  if (!apiKey || !baseUrl.startsWith('https://')) {
    throw new AppError(
      'AI search is not configured. Please use regular search.',
      503
    );
  }

  if (
    typeof systemInstruction !== 'string' ||
    !systemInstruction.trim() ||
    input == null
  ) {
    throw new AppError('Invalid AI search input.', 400);
  }

  const models = [
    ...new Set([primaryModel, fallbackModel].filter(Boolean)),
  ].filter((model) => {
    if (MODEL_NAME_PATTERN.test(model)) return true;

    console.error('[AI Search] Ignoring invalid model name', {
      model,
    });
    return false;
  });

  if (models.length === 0) {
    throw new AppError(
      'AI search is not configured. Please use regular search.',
      503
    );
  }

  const endpoint = `${baseUrl}/chat/completions`;
  const modes = responseSchema
    ? ['json_schema', 'json_object']
    : ['json_object'];

  let lastStatus = 503;

  for (const model of models) {
    for (const mode of modes) {
      const outcome = await tryModel({
        endpoint,
        baseUrl,
        apiKey,
        model,
        mode,
        systemInstruction,
        input,
        responseSchema,
      });

      if (outcome.status === 'ok') {
        return outcome.result;
      }

      if (outcome.status === 'schema_rejected') {
        continue; // retry same model in json_object mode
      }

      lastStatus = outcome.httpStatus;
      break; // move on to the fallback model
    }
  }

  if (lastStatus === 429) {
    throw new AppError(
      'AI usage limit reached. Please try later.',
      429
    );
  }

  throw new AppError(
    'AI search is temporarily unavailable. Please use regular search.',
    503
  );
};

export default generateAIJson;