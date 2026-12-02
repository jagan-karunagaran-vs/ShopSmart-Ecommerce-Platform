import AppError from '../utils/AppError.js';

const API_BASE =
  'https://generativelanguage.googleapis.com/v1beta/models';

const TIMEOUT_MS = 25000;
const MAX_ATTEMPTS = 3;

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const safeCode = (value) =>
  typeof value === 'string' && /^[A-Z0-9_]{1,80}$/i.test(value)
    ? value
    : 'UNKNOWN';

const retryableStatus = (status) =>
  [408, 500, 502, 503, 504].includes(status);

const isGemmaModel = (model) =>
  typeof model === 'string' &&
  model.trim().toLowerCase().startsWith('gemma-');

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
  const cleanModel = String(model || '').trim();
  const cleanBase = API_BASE.trim().replace(/\/+$/, '');
  const endpoint = `${cleanBase}/${encodeURIComponent(cleanModel)}:generateContent`;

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
        model: cleanModel,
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
    process.env.GEMINI_MODEL?.trim() || 'gemma-4-26b-a4b-it';

  const fallbackModel = process.env.GEMINI_FALLBACK_MODEL?.trim();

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
  ];
  let lastStatus = 503;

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

      lastStatus = error?.statusCode || 503;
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

      lastStatus = 502;
      continue;
    }

    if (!response.ok) {
      lastStatus = response.status;

      console.error('[Gemini AI Search] Provider error', {
        model,
        httpStatus: response.status,
        providerStatus: safeCode(payload?.error?.status),
      });

      if (retryableStatus(response.status)) {
        continue;
      }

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

      if (response.status === 404) {
        continue;
      }

      throw new AppError(
        'AI search could not process the request.',
        502
      );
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

      lastStatus = 502;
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
      lastStatus = 502;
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
      });

      lastStatus = 502;
    }
  }

  throw new AppError(
    'AI search is temporarily unavailable. Please use regular search.',
    lastStatus >= 500 ? 503 : lastStatus
  );
};

export default generateAIJson;