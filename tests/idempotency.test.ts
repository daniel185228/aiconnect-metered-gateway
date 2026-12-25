import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startTestGateway } from './helpers.js';

describe('HTTP Idempotency-Key Deduplication', () => {
  it('replays cached response on identical retry without charging twice', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 1_000_000 });
    try {
      const payload = JSON.stringify({
        model: 'mock-fast',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Estimate my credits' }],
      });

      const res1 = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-repeat-1',
        },
        body: payload,
      });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('x-tensorpass-path'), 'plan-fallback');
      assert.equal(res1.headers.get('idempotent-replay'), null);
      const body1 = (await res1.json()) as {
        id: string;
        ledger: { settledMinor: number; balanceMinor: number };
      };

      const res2 = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-repeat-1',
        },
        body: payload,
      });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get('idempotent-replay'), 'true');
      const body2 = (await res2.json()) as {
        id: string;
        ledger: { settledMinor: number; balanceMinor: number };
      };

      assert.equal(body2.id, body1.id);
      assert.equal(body2.ledger.balanceMinor, body1.ledger.balanceMinor);

      const acct = await gw.ledger.getAccount(gw.accountId);
      assert.equal(acct?.balanceMinor, 1_000_000 - body1.ledger.settledMinor);
      assert.equal(acct?.reservedMinor, 0);
    } finally {
      await gw.close();
    }
  });

  it('treats reordered JSON keys as the same canonical payload on retry', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 1_000_000 });
    try {
      const res1 = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-canonical',
        },
        body: JSON.stringify({
          model: 'mock-fast',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'Canonical key order test' }],
        }),
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { id: string };

      const res2 = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-canonical',
        },
        body: JSON.stringify({
          messages: [{ content: 'Canonical key order test', role: 'user' }],
          max_tokens: 64,
          model: 'mock-fast',
        }),
      });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get('idempotent-replay'), 'true');
      const body2 = (await res2.json()) as { id: string };
      assert.equal(body2.id, body1.id);
    } finally {
      await gw.close();
    }
  });

  it('returns 409 Conflict when same Idempotency-Key is reused with a different payload', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 1_000_000 });
    try {
      const res1 = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-conflict',
        },
        body: JSON.stringify({
          model: 'mock-fast',
          messages: [{ role: 'user', content: 'First prompt' }],
        }),
      });
      assert.equal(res1.status, 200);

      const res2 = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-conflict',
        },
        body: JSON.stringify({
          model: 'mock-fast',
          messages: [{ role: 'user', content: 'Mutated second prompt' }],
        }),
      });
      assert.equal(res2.status, 409);
      const errBody = (await res2.json()) as { error: { code: string } };
      assert.equal(errBody.error.code, 'IDEMPOTENCY_CONFLICT');
    } finally {
      await gw.close();
    }
  });

  it('rejects concurrent in-flight duplicate with 409 IDEMPOTENCY_IN_PROGRESS', async () => {
    const gw = await startTestGateway({
      initialBalanceMinor: 1_000_000,
      primaryOptions: { latencyMs: 60 },
    });
    try {
      const payload = JSON.stringify({
        model: 'mock-fast',
        messages: [{ role: 'user', content: 'In-flight race' }],
      });

      const [r1, r2] = await Promise.all([
        fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${gw.apiKey}`,
            'Idempotency-Key': 'idem-inflight',
          },
          body: payload,
        }),
        fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${gw.apiKey}`,
            'Idempotency-Key': 'idem-inflight',
          },
          body: payload,
        }),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);

      const conflictRes = r1.status === 409 ? r1 : r2;
      const conflictJson = (await conflictRes.json()) as { error: { code: string } };
      assert.equal(conflictJson.error.code, 'IDEMPOTENCY_IN_PROGRESS');
    } finally {
      await gw.close();
    }
  });

  it('releases hold and aborts idempotency lock on timeout so retry succeeds once recovered', async () => {
    const gw = await startTestGateway({
      initialBalanceMinor: 1_000_000,
      primaryOptions: { mode: 'timeout' },
      fallbackOptions: { mode: 'timeout' },
      configOverrides: { attemptTimeoutMs: 40, totalRouterTimeoutMs: 100 },
    });
    try {
      const payload = JSON.stringify({
        model: 'mock-fast',
        messages: [{ role: 'user', content: 'Recover after timeout' }],
      });

      const failed = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-timeout-retry',
        },
        body: payload,
      });
      assert.equal(failed.status, 504);

      const afterTimeout = await gw.ledger.getAccount(gw.accountId);
      assert.equal(afterTimeout?.balanceMinor, 1_000_000);
      assert.equal(afterTimeout?.reservedMinor, 0);

      // Recover fallback provider and retry with the exact same Idempotency-Key
      gw.fallback.setMode('ok');
      const retried = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'Idempotency-Key': 'idem-timeout-retry',
        },
        body: payload,
      });
      assert.equal(retried.status, 200);
    } finally {
      await gw.close();
    }
  });
});
