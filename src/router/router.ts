import {
  AllProvidersUnavailableError,
  UpstreamTimeoutError,
  ValidationError,
} from '../errors.js';
import { systemClock, type ChatMessage, type Clock } from '../types.js';
import {
  CircuitBreaker,
  type CircuitBreakerOptions,
  type CircuitBreakerSnapshot,
} from './circuitBreaker.js';

export interface ProviderRequest {
  model: string;
  messages: readonly ChatMessage[];
  maxTokens: number;
  requestId: string;
  faultHint?: string;
}

export interface ProviderResponse {
  content: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly isTimeout: boolean;
  readonly statusCode?: number;

  constructor(
    message: string,
    options: { retryable: boolean; isTimeout?: boolean; statusCode?: number },
  ) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = options.retryable;
    this.isTimeout = options.isTimeout ?? false;
    this.statusCode = options.statusCode;
  }
}

export interface ModelProvider {
  readonly id: string;
  readonly defaultModel: string;
  complete(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse>;
}

export interface RouteCandidateInput {
  provider: ModelProvider;
  modelOverride?: string;
  breakerOptions?: CircuitBreakerOptions;
}

export interface ModelRouterOptions {
  candidates: readonly RouteCandidateInput[];
  attemptTimeoutMs: number;
  totalTimeoutMs?: number;
  clock?: Clock;
}

export interface AttemptTrace {
  providerId: string;
  model: string;
  outcome: 'ok' | 'skipped_open' | 'timeout' | 'error';
  latencyMs: number;
}

export interface RoutedCompletionResult {
  content: string;
  inputTokens: number;
  outputTokens: number;
  providerId: string;
  model: string;
  latencyMs: number;
  failoverUsed: boolean;
  attempts: AttemptTrace[];
}

interface InternalCandidate {
  provider: ModelProvider;
  modelOverride?: string;
  breaker: CircuitBreaker;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

export class ModelRouter {
  private readonly candidates: readonly InternalCandidate[];
  private readonly attemptTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly clock: Clock;

  constructor(options: ModelRouterOptions) {
    if (options.candidates.length === 0) {
      throw new Error('ModelRouter requires at least one candidate provider');
    }
    this.clock = options.clock ?? systemClock;
    this.attemptTimeoutMs = options.attemptTimeoutMs;
    this.totalTimeoutMs =
      options.totalTimeoutMs ?? options.attemptTimeoutMs * options.candidates.length;
    this.candidates = options.candidates.map((c) => ({
      provider: c.provider,
      modelOverride: c.modelOverride,
      breaker: new CircuitBreaker({
        clock: this.clock,
        ...c.breakerOptions,
      }),
    }));
  }

  async complete(
    request: ProviderRequest,
    parentSignal?: AbortSignal,
  ): Promise<RoutedCompletionResult> {
    const startedAt = this.clock.nowMs();
    const deadlineAt = startedAt + this.totalTimeoutMs;
    const attempts: AttemptTrace[] = [];
    let sawTimeout = false;

    for (let index = 0; index < this.candidates.length; index += 1) {
      const candidate = this.candidates[index]!;
      const model = candidate.modelOverride ?? request.model ?? candidate.provider.defaultModel;

      if (parentSignal?.aborted) {
        throw new UpstreamTimeoutError('Request aborted by caller');
      }

      const remainingTotal = deadlineAt - this.clock.nowMs();
      if (remainingTotal <= 0) {
        sawTimeout = true;
        break;
      }

      const decision = candidate.breaker.canAttempt();
      if (!decision.allowed) {
        attempts.push({
          providerId: candidate.provider.id,
          model,
          outcome: 'skipped_open',
          latencyMs: 0,
        });
        continue;
      }

      const attemptBudgetMs = Math.min(this.attemptTimeoutMs, remainingTotal);
      const attemptController = new AbortController();
      let timedOut = false;

      const onParentAbort = () => {
        attemptController.abort(parentSignal?.reason ?? new Error('caller_aborted'));
      };
      if (parentSignal) {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        attemptController.abort(new Error('attempt_timeout'));
      }, attemptBudgetMs);

      const attemptStart = this.clock.nowMs();

      try {
        const response = await candidate.provider.complete(
          { ...request, model },
          attemptController.signal,
        );

        candidate.breaker.recordSuccess(decision.isProbe);
        const attemptLatency = Math.max(0, this.clock.nowMs() - attemptStart);
        attempts.push({
          providerId: candidate.provider.id,
          model: response.model,
          outcome: 'ok',
          latencyMs: attemptLatency,
        });

        return {
          content: response.content,
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          providerId: candidate.provider.id,
          model: response.model,
          latencyMs: Math.max(0, this.clock.nowMs() - startedAt),
          failoverUsed: index > 0,
          attempts,
        };
      } catch (err) {
        const attemptLatency = Math.max(0, this.clock.nowMs() - attemptStart);

        if (parentSignal?.aborted && !timedOut) {
          candidate.breaker.recordCancelled(decision.isProbe);
          throw new UpstreamTimeoutError('Request aborted by caller');
        }

        if (err instanceof ProviderError && !err.retryable) {
          candidate.breaker.recordCancelled(decision.isProbe);
          throw new ValidationError(err.message, {
            providerId: candidate.provider.id,
            upstreamStatus: err.statusCode,
          });
        }

        const isTimeout =
          timedOut ||
          (err instanceof ProviderError && err.isTimeout) ||
          isAbortError(err);

        candidate.breaker.recordFailure(decision.isProbe);
        if (isTimeout) {
          sawTimeout = true;
        }
        attempts.push({
          providerId: candidate.provider.id,
          model,
          outcome: isTimeout ? 'timeout' : 'error',
          latencyMs: attemptLatency,
        });
      } finally {
        clearTimeout(timer);
        if (parentSignal) {
          parentSignal.removeEventListener('abort', onParentAbort);
        }
      }
    }

    if (sawTimeout) {
      throw new UpstreamTimeoutError(
        'Upstream model provider timed out across available routes',
      );
    }
    throw new AllProvidersUnavailableError();
  }

  getHealthSnapshot(): Record<string, CircuitBreakerSnapshot> {
    const out: Record<string, CircuitBreakerSnapshot> = {};
    for (const candidate of this.candidates) {
      out[candidate.provider.id] = candidate.breaker.snapshot();
    }
    return out;
  }
}
