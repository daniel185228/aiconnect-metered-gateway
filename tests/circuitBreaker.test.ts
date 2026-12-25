import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../src/errors.js';
import { MockProvider } from '../src/providers/mock.js';
import { CircuitBreaker } from '../src/router/circuitBreaker.js';
import {
  ModelRouter,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
} from '../src/router/router.js';
import { TestClock } from './helpers.js';

function sampleRequest(id = 'req_1'): ProviderRequest {
  return {
    model: 'mock-fast',
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 64,
    requestId: id,
  };
}

describe('CircuitBreaker and ModelRouter Failover', () => {
  it('stays CLOSED below failure threshold and resets consecutive failures on success', () => {
    const clock = new TestClock();
    const breaker = new CircuitBreaker({
      failureThreshold: 3,
      resetTimeoutMs: 5_000,
      clock,
    });

    breaker.recordFailure(false);
    breaker.recordFailure(false);
    assert.equal(breaker.snapshot().state, 'CLOSED');
    assert.equal(breaker.snapshot().consecutiveFailures, 2);

    breaker.recordSuccess(false);
    assert.equal(breaker.snapshot().state, 'CLOSED');
    assert.equal(breaker.snapshot().consecutiveFailures, 0);
  });

  it('opens after failureThreshold and skips OPEN primary straight to fallback', async () => {
    const clock = new TestClock();
    let primaryCalls = 0;

    const primaryInner = new MockProvider({
      id: 'primary',
      defaultModel: 'mock-fast',
      mode: 'error',
    });
    const countingPrimary: ModelProvider = {
      id: 'primary',
      defaultModel: 'mock-fast',
      async complete(req, signal) {
        primaryCalls += 1;
        return primaryInner.complete(req, signal);
      },
    };
    const fallback = new MockProvider({
      id: 'fallback',
      defaultModel: 'mock-fallback',
    });

    const router = new ModelRouter({
      candidates: [
        {
          provider: countingPrimary,
          breakerOptions: { failureThreshold: 2, resetTimeoutMs: 10_000 },
        },
        {
          provider: fallback,
          modelOverride: 'mock-fallback',
          breakerOptions: { failureThreshold: 2, resetTimeoutMs: 10_000 },
        },
      ],
      attemptTimeoutMs: 200,
      clock,
    });

    // Two failing primary calls fail over to fallback and trip the breaker to OPEN.
    const r1 = await router.complete(sampleRequest('r1'));
    const r2 = await router.complete(sampleRequest('r2'));
    assert.equal(r1.providerId, 'fallback');
    assert.equal(r1.failoverUsed, true);
    assert.equal(r2.providerId, 'fallback');
    assert.equal(primaryCalls, 2);
    assert.equal(router.getHealthSnapshot().primary?.state, 'OPEN');

    // Third call skips OPEN primary without invoking it at all.
    const r3 = await router.complete(sampleRequest('r3'));
    assert.equal(r3.providerId, 'fallback');
    assert.equal(primaryCalls, 2);
    assert.equal(r3.attempts[0]?.outcome, 'skipped_open');
  });

  it('transitions OPEN -> HALF_OPEN after resetTimeoutMs cooldown', () => {
    const clock = new TestClock();
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      clock,
    });

    breaker.recordFailure(false);
    breaker.recordFailure(false);
    assert.equal(breaker.canAttempt().allowed, false);
    assert.equal(breaker.snapshot().state, 'OPEN');

    clock.advanceMs(5_000);
    assert.equal(breaker.snapshot().state, 'HALF_OPEN');

    const probe = breaker.canAttempt();
    assert.equal(probe.allowed, true);
    assert.equal(probe.isProbe, true);
    assert.equal(probe.state, 'HALF_OPEN');
  });

  it('bounds HALF_OPEN to a single concurrent probe and routes concurrent traffic to fallback', async () => {
    const clock = new TestClock();
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });
    let primaryProbeCalls = 0;
    let shouldFail = true;

    const primary: ModelProvider = {
      id: 'primary',
      defaultModel: 'mock-fast',
      async complete(req): Promise<ProviderResponse> {
        if (shouldFail) {
          throw new Error('primary down');
        }
        primaryProbeCalls += 1;
        await probeGate;
        return {
          content: 'recovered',
          inputTokens: 8,
          outputTokens: 8,
          model: req.model,
        };
      },
    };
    const fallback = new MockProvider({
      id: 'fallback',
      defaultModel: 'mock-fallback',
    });

    const router = new ModelRouter({
      candidates: [
        {
          provider: primary,
          breakerOptions: {
            failureThreshold: 1,
            resetTimeoutMs: 5_000,
            halfOpenMaxInFlight: 1,
          },
        },
        { provider: fallback, modelOverride: 'mock-fallback' },
      ],
      attemptTimeoutMs: 500,
      clock,
    });

    // Trip primary to OPEN
    await router.complete(sampleRequest('trip'));
    assert.equal(router.getHealthSnapshot().primary?.state, 'OPEN');

    // Advance past cooldown and let primary recover slowly
    shouldFail = false;
    clock.advanceMs(5_000);

    const probePromise = router.complete(sampleRequest('probe'));
    // Second concurrent request arrives while probe is still in flight -> must route to fallback!
    const concurrentResult = await router.complete(sampleRequest('concurrent'));
    assert.equal(concurrentResult.providerId, 'fallback');
    assert.equal(concurrentResult.attempts[0]?.outcome, 'skipped_open');
    assert.equal(primaryProbeCalls, 1);

    // Let probe finish -> circuit closes back to CLOSED
    releaseProbe();
    const probeResult = await probePromise;
    assert.equal(probeResult.providerId, 'primary');
    assert.equal(router.getHealthSnapshot().primary?.state, 'CLOSED');
  });

  it('closes back to CLOSED on HALF_OPEN probe success', async () => {
    const clock = new TestClock();
    const primary = new MockProvider({
      id: 'primary',
      defaultModel: 'mock-fast',
      mode: 'error',
    });
    const fallback = new MockProvider({
      id: 'fallback',
      defaultModel: 'mock-fallback',
    });

    const router = new ModelRouter({
      candidates: [
        {
          provider: primary,
          breakerOptions: { failureThreshold: 1, resetTimeoutMs: 2_000 },
        },
        { provider: fallback, modelOverride: 'mock-fallback' },
      ],
      attemptTimeoutMs: 200,
      clock,
    });

    await router.complete(sampleRequest('r1'));
    assert.equal(router.getHealthSnapshot().primary?.state, 'OPEN');

    primary.setMode('ok');
    clock.advanceMs(2_000);

    const recovered = await router.complete(sampleRequest('r2'));
    assert.equal(recovered.providerId, 'primary');
    assert.equal(recovered.failoverUsed, false);
    assert.equal(router.getHealthSnapshot().primary?.state, 'CLOSED');
  });

  it('re-opens immediately when a HALF_OPEN probe fails', async () => {
    const clock = new TestClock();
    const primary = new MockProvider({
      id: 'primary',
      defaultModel: 'mock-fast',
      mode: 'error',
    });
    const fallback = new MockProvider({
      id: 'fallback',
      defaultModel: 'mock-fallback',
    });

    const router = new ModelRouter({
      candidates: [
        {
          provider: primary,
          breakerOptions: { failureThreshold: 1, resetTimeoutMs: 2_000 },
        },
        { provider: fallback, modelOverride: 'mock-fallback' },
      ],
      attemptTimeoutMs: 200,
      clock,
    });

    await router.complete(sampleRequest('r1'));
    clock.advanceMs(2_000);
    assert.equal(router.getHealthSnapshot().primary?.state, 'HALF_OPEN');

    // Probe fails again -> must re-open with fresh openedAt timestamp
    const res = await router.complete(sampleRequest('r2'));
    assert.equal(res.providerId, 'fallback');
    assert.equal(router.getHealthSnapshot().primary?.state, 'OPEN');
    assert.equal(router.getHealthSnapshot().primary?.openedAt, clock.nowMs());
  });

  it('does not trip circuit breaker on non-retryable client 400 errors', async () => {
    const clock = new TestClock();
    const primary = new MockProvider({
      id: 'primary',
      defaultModel: 'mock-fast',
      mode: 'bad_request',
    });
    const fallback = new MockProvider({
      id: 'fallback',
      defaultModel: 'mock-fallback',
    });

    const router = new ModelRouter({
      candidates: [
        {
          provider: primary,
          breakerOptions: { failureThreshold: 1, resetTimeoutMs: 5_000 },
        },
        { provider: fallback, modelOverride: 'mock-fallback' },
      ],
      attemptTimeoutMs: 200,
      clock,
    });

    await assert.rejects(
      () => router.complete(sampleRequest('bad_prompt')),
      ValidationError,
    );
    assert.equal(router.getHealthSnapshot().primary?.state, 'CLOSED');
    assert.equal(router.getHealthSnapshot().primary?.consecutiveFailures, 0);
  });
});
