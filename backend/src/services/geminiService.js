import AppError from '../utils/AppError.js';

const API_BASE =
  'https://generativelanguage.googleapis.com/v1beta/models';

const DEFAULT_MODEL = 'gemini-2.5-flash';
const TIMEOUT_MS = 25000;
const MAX_ATTEMPTS = 3;

// Only letters, digits, dot, underscore and hyphen. No slashes, no spaces.
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const safeCode = (value) =>
  typeof value === 'string' && /^[A-Z0-9_]{1,80}$/i.test(value)
    ? value
    : 'UNKNOWN';

// Provider error text is what tells FAILED_PRECONDITION causes apart
// (region, billing, unsupported feature), so keep it in the logs.
const safeMessage = (value) =>
  typeof value === 'string'
    ? value.replace(/\s+/g, ' ').slice(0, 300)
    : undefined;

const retryableStatus = (status) =>
  [408, 500, 502, 503, 504].includes(status);

// Accepts "gemini-2.5-flash", " gemini-2.5-flash ", '"gemini-2.5-flash"'
// and "models/gemini-2.5-flash" (the form returned by the ListModels API).
const normalizeModelName = (value) => {
  if (typeof value !== 'string') return '';

  return value
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim()
    .replace(/^\/?models\//i, '');
};

const isGemmaModel = (model) => model.toLowerCase().startsWith('gemma-');

// Gemini 2.5 Flash "thinks" by default and thinking tokens count against
// maxOutputTokens, which can truncate the JSON. Turn thinking off for it.
const isGemini25Flash = (model) =>
  model.toLowerCase().startsWith('gemini-2.5-flash');

const stripMarkdownJsonFences = (raw) => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  return trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
};

function buildRequestBody(
  model,
  systemInstruction,
  input,
  responseSchema
) {
  const inputText =
    typeof input === 'string' ? input : JSON.stringify(input);

  if (isGemmaModel(model)) {
    const schemaHint = responseSchema
      ? `\nExpected JSON schema:\n${JSON.stringify(responseSchema)}`
      : '';

    return {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `${systemInstruction.trim()}\n\nReturn ONLY valid raw JSON (no markdown code fences or extra explanation).${schemaHint}\n\nInput:\n${inputText}`,
            },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: 2048,
      },
    };
  }

  const generationConfig = {
    maxOutputTokens: 2048,
    responseMimeType: 'application/json',
  };

  if (responseSchema) {
    generationConfig.responseSchema = responseSchema;
  }

  if (isGemini25Flash(model)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  return {
    systemInstruction: {
      parts: [{ text: systemInstruction }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: inputText }],
      },
    ],
    generationConfig,
  };
}

async function callModel(model, apiKey, requestBody) {
  // `model` is already normalized and validated by the caller, so it is
  // safe to place in the path as-is. Do NOT use encodeURIComponent here:
  // a "models/..." value would become "models%2F..." and return 404.
  const endpoint = `${API_BASE}/${model}:generateContent`;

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
          'x-goog-api-key': apiKey,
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

      console.error('[Gemini AI Search] Network retry', {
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

export const generateAIJson = async ({
  systemInstruction,
  input,
  responseSchema,
}) => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  const primaryModel =
    normalizeModelName(process.env.GEMINI_MODEL) || DEFAULT_MODEL;
  const fallbackModel = normalizeModelName(
    process.env.GEMINI_FALLBACK_MODEL
  );

  if (!apiKey) {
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

    console.error('[Gemini AI Search] Ignoring invalid model name', {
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

  for (const model of models) {
    const requestBody = buildRequestBody(
      model,
      systemInstruction,
      input,
      responseSchema
    );

    let response;

    try {
      response = await callModel(model, apiKey, requestBody);
    } catch (error) {
      console.error('[Gemini AI Search] Model request failed', {
        model,
        statusCode: error?.statusCode || 503,
      });
      continue;
    }

    let payload;

    try {
      payload = await response.json();
    } catch {
      console.error('[Gemini AI Search] Invalid provider response', {
        model,
        httpStatus: response.status,
      });
      continue;
    }

    if (!response.ok) {
      console.error('[Gemini AI Search] Provider error', {
        model,
        path: `models/${model}:generateContent`,
        httpStatus: response.status,
        providerStatus: safeCode(payload?.error?.status),
        providerMessage: safeMessage(payload?.error?.message),
      });

      if (response.status === 429) {
        throw new AppError(
          'AI usage limit reached. Please try later.',
          429
        );
      }

      if ([401, 403].includes(response.status)) {
        throw new AppError(
          'AI API access was denied. Check your API configuration.',
          503
        );
      }

      // Retryable (already retried), 400 and 404 are all model-specific
      // here, so move on to the fallback model instead of giving up.
      continue;
    }

    const candidate = payload?.candidates?.[0];

    if (
      payload?.promptFeedback?.blockReason ||
      !candidate ||
      (candidate.finishReason &&
        !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason))
    ) {
      console.error('[Gemini AI Search] Incomplete response', {
        model,
        finishReason: safeCode(candidate?.finishReason),
      });
      continue;
    }

    const rawText = (candidate.content?.parts || [])
      .filter(
        (part) =>
          part.thought !== true &&
          typeof part.text === 'string'
      )
      .map((part) => part.text)
      .join('')
      .trim();

    const text = stripMarkdownJsonFences(rawText);

    if (!text) {
      console.error('[Gemini AI Search] Empty model output', {
        model,
        finishReason: safeCode(candidate.finishReason),
      });
      continue;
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

      console.info('[Gemini AI Search] Success', { model });
      return result;
    } catch {
      console.error('[Gemini AI Search] Invalid JSON output', {
        model,
        finishReason: safeCode(candidate.finishReason),
      });
    }
  }

  throw new AppError(
    'AI search is temporarily unavailable. Please use regular search.',
    503
  );
};

export default generateAIJson;