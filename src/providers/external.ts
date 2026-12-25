import {
  ProviderError,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
} from '../router/router.js';

interface OpenAIChatResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

function classifyHttpStatus(providerName: string, status: number): ProviderError {
  const retryable = status === 429 || status >= 500 || status === 408;
  return new ProviderError(`${providerName} returned HTTP ${status}`, {
    retryable,
    isTimeout: status === 408 || status === 504,
    statusCode: status,
  });
}

/**
 * Optional OpenAI adapter. Off by default unless OPENAI_API_KEY is supplied via process.env.
 */
export class OpenAIProvider implements ModelProvider {
  readonly id = 'openai';
  readonly defaultModel = 'gpt-4o-mini';
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(apiKey: string, baseUrl = 'https://api.openai.com/v1') {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async complete(
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<ProviderResponse> {
    const model = request.model || this.defaultModel;
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: request.messages,
        max_tokens: request.maxTokens,
      }),
      signal,
    });

    if (!response.ok) {
      throw classifyHttpStatus('OpenAI', response.status);
    }

    const data = (await response.json()) as OpenAIChatResponse;
    const content = data.choices?.[0]?.message?.content ?? '';
    const inputTokens = Math.max(0, Math.trunc(data.usage?.prompt_tokens ?? 0));
    const outputTokens = Math.max(0, Math.trunc(data.usage?.completion_tokens ?? 0));

    return {
      content,
      inputTokens,
      outputTokens,
      model: data.model ?? model,
    };
  }
}

/**
 * Optional Gemini adapter. Off by default unless GEMINI_API_KEY is supplied via process.env.
 */
export class GeminiProvider implements ModelProvider {
  readonly id = 'gemini';
  readonly defaultModel = 'gemini-2.5-flash';
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(
    apiKey: string,
    baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
  ) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async complete(
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<ProviderResponse> {
    const model = request.model || this.defaultModel;
    const contents = request.messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      body: JSON.stringify({
        contents,
        generationConfig: { maxOutputTokens: request.maxTokens },
      }),
      signal,
    });

    if (!response.ok) {
      throw classifyHttpStatus('Gemini', response.status);
    }

    const data = (await response.json()) as GeminiGenerateResponse;
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const content = parts.map((p) => p.text ?? '').join('');
    const inputTokens = Math.max(
      0,
      Math.trunc(data.usageMetadata?.promptTokenCount ?? 0),
    );
    const outputTokens = Math.max(
      0,
      Math.trunc(data.usageMetadata?.candidatesTokenCount ?? 0),
    );

    return {
      content,
      inputTokens,
      outputTokens,
      model,
    };
  }
}
