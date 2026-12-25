import { systemClock, type Clock } from '../types.js';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  resetTimeoutMs?: number;
  halfOpenMaxInFlight?: number;
  halfOpenSuccessThreshold?: number;
  clock?: Clock;
}

export interface CircuitAttemptDecision {
  allowed: boolean;
  isProbe: boolean;
  state: CircuitState;
}

export interface CircuitBreakerSnapshot {
  state: CircuitState;
  consecutiveFailures: number;
  halfOpenInFlight: number;
  openedAt: number | null;
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxInFlight: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly clock: Clock;

  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private halfOpenInFlight = 0;
  private halfOpenSuccesses = 0;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 15_000;
    this.halfOpenMaxInFlight = options.halfOpenMaxInFlight ?? 1;
    this.halfOpenSuccessThreshold = options.halfOpenSuccessThreshold ?? 1;
    this.clock = options.clock ?? systemClock;
  }

  canAttempt(): CircuitAttemptDecision {
    if (this.state === 'CLOSED') {
      return { allowed: true, isProbe: false, state: 'CLOSED' };
    }

    if (this.state === 'OPEN') {
      const elapsed = this.clock.nowMs() - (this.openedAt ?? 0);
      if (elapsed >= this.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      } else {
        return { allowed: false, isProbe: false, state: 'OPEN' };
      }
    }

    // HALF_OPEN: bound concurrent probes to avoid thundering herd on recovery.
    if (this.halfOpenInFlight < this.halfOpenMaxInFlight) {
      this.halfOpenInFlight += 1;
      return { allowed: true, isProbe: true, state: 'HALF_OPEN' };
    }

    return { allowed: false, isProbe: false, state: 'HALF_OPEN' };
  }

  recordSuccess(isProbe: boolean): void {
    if (isProbe) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
    }

    if (this.state === 'HALF_OPEN') {
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.state = 'CLOSED';
        this.consecutiveFailures = 0;
        this.openedAt = null;
        this.halfOpenInFlight = 0;
        this.halfOpenSuccesses = 0;
      }
      return;
    }

    if (this.state === 'CLOSED') {
      this.consecutiveFailures = 0;
    }
  }

  recordFailure(isProbe: boolean): void {
    if (isProbe) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
    }

    if (this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
      this.openedAt = this.clock.nowMs();
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
      return;
    }

    if (this.state === 'CLOSED') {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.state = 'OPEN';
        this.openedAt = this.clock.nowMs();
      }
    }
  }

  /**
   * Releases a HALF_OPEN probe slot on caller abort or non-retryable client 400
   * without counting the event as a provider failure.
   */
  recordCancelled(isProbe: boolean): void {
    if (isProbe) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
    }
  }

  snapshot(): CircuitBreakerSnapshot {
    // Reflect cooldown readiness without mutating probe counters.
    let effectiveState = this.state;
    if (
      this.state === 'OPEN' &&
      this.openedAt !== null &&
      this.clock.nowMs() - this.openedAt >= this.resetTimeoutMs
    ) {
      effectiveState = 'HALF_OPEN';
    }
    return {
      state: effectiveState,
      consecutiveFailures: this.consecutiveFailures,
      halfOpenInFlight: this.halfOpenInFlight,
      openedAt: this.openedAt,
    };
  }
}
