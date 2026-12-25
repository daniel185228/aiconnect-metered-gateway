import {
  ProviderError,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
} from '../router/router.js';

export type MockMode = 'ok' | 'error' | 'timeout' | 'bad_request';

export interface MockProviderOptions {
  id: string;
  defaultModel: string;
  latencyMs?: number;
  mode?: MockMode;
  allowFaultHint?: boolean;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitUntilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error('Mock provider timed out'), { name: 'AbortError' }));
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        reject(Object.assign(new Error('Mock provider timed out'), { name: 'AbortError' }));
      },
      { once: true },
    );
  });
}

function resolveFaultMode(
  providerId: string,
  baseMode: MockMode,
  faultHint: string | undefined,
  allowFaultHint: boolean,
): MockMode {
  if (!allowFaultHint || !faultHint) {
    return baseMode;
  }
  const normalized = faultHint.trim().toLowerCase();
  if (normalized === 'all-timeout') return 'timeout';
  if (normalized === 'all-error') return 'error';
  if (normalized === `${providerId}:timeout`) return 'timeout';
  if (normalized === `${providerId}:error`) return 'error';
  if (normalized === `${providerId}:bad_request`) return 'bad_request';
  if (normalized === 'primary-timeout' && providerId.includes('primary')) return 'timeout';
  if (normalized === 'primary-error' && providerId.includes('primary')) return 'error';
  return baseMode;
}

export class MockProvider implements ModelProvider {
  readonly id: string;
  readonly defaultModel: string;
  private latencyMs: number;
  private mode: MockMode;
  private readonly allowFaultHint: boolean;

  constructor(options: MockProviderOptions) {
    this.id = options.id;
    this.defaultModel = options.defaultModel;
    this.latencyMs = options.latencyMs ?? 0;
    this.mode = options.mode ?? 'ok';
    this.allowFaultHint = options.allowFaultHint ?? false;
  }

  setMode(mode: MockMode): void {
    this.mode = mode;
  }

  setLatencyMs(latencyMs: number): void {
    this.latencyMs = latencyMs;
  }

  async complete(
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<ProviderResponse> {
    const effectiveMode = resolveFaultMode(
      this.id,
      this.mode,
      request.faultHint,
      this.allowFaultHint,
    );

    if (effectiveMode === 'timeout') {
      await waitUntilAborted(signal);
    }

    if (this.latencyMs > 0) {
      await sleepAbortable(this.latencyMs, signal);
    }

    if (effectiveMode === 'error') {
      throw new ProviderError(`Mock provider ${this.id} simulated 503 failure`, {
        retryable: true,
        statusCode: 503,
      });
    }

    if (effectiveMode === 'bad_request') {
      throw new ProviderError(`Mock provider ${this.id} rejected prompt (400)`, {
        retryable: false,
        statusCode: 400,
      });
    }

    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    const preview = (lastUser?.content ?? '').trim().slice(0, 140);
    const content = `[${this.id}/${request.model}] Metered fallback response for: "${preview}"`;

    // Deterministic token counts strictly bounded by conservative reservation estimates.
    const rawBytes = request.messages.reduce(
      (sum, m) => sum + Buffer.byteLength(m.content, 'utf8'),
      0,
    );
    const inputTokens = Math.max(4, Math.ceil(rawBytes / 4) + request.messages.length * 2);
    const outputTokens = Math.min(
      request.maxTokens,
      Math.max(8, Math.ceil(Buffer.byteLength(content, 'utf8') / 4)),
    );

    return {
      content,
      inputTokens,
      outputTokens,
      model: request.model || this.defaultModel,
    };
  }
}
