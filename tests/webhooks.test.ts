import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { signWebhookPayload } from '../src/gateway/webhooks.js';
import { startTestGateway } from './helpers.js';

describe('Billing & Subscription Webhooks (HMAC-SHA256 + Replay Guard + Dedup)', () => {
  it('credits account atomically on valid HMAC-SHA256 plan.top_up webhook', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 100_000 });
    try {
      const rawBody = JSON.stringify({
        event_id: 'evt_topup_001',
        type: 'plan.top_up',
        account_id: gw.accountId,
        amount_minor: 500_000,
      });
      const ts = Math.floor(gw.clock.nowMs() / 1000);
      const sig = signWebhookPayload(rawBody, ts, gw.config.webhookSecret);

      const res = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': sig,
        },
        body: rawBody,
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        status: string;
        account: { balanceMinor: number };
      };
      assert.equal(json.status, 'applied');
      assert.equal(json.account.balanceMinor, 600_000);
    } finally {
      await gw.close();
    }
  });

  it('enforces subscription.cancelled webhook and blocks subsequent chat requests with 403', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 1_000_000 });
    try {
      const rawBody = JSON.stringify({
        event_id: 'evt_cancel_001',
        type: 'subscription.cancelled',
        account_id: gw.accountId,
      });
      const ts = Math.floor(gw.clock.nowMs() / 1000);
      const sig = signWebhookPayload(rawBody, ts, gw.config.webhookSecret);

      const whRes = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': sig,
        },
        body: rawBody,
      });
      assert.equal(whRes.status, 200);

      const chatRes = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
        },
        body: JSON.stringify({
          model: 'mock-fast',
          messages: [{ role: 'user', content: 'after cancellation' }],
        }),
      });
      assert.equal(chatRes.status, 403);
      const body = (await chatRes.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'ACCOUNT_INACTIVE');
    } finally {
      await gw.close();
    }
  });

  it('rejects forged HMAC-SHA256 signatures with 401', async () => {
    const gw = await startTestGateway();
    try {
      const rawBody = JSON.stringify({
        event_id: 'evt_forged',
        type: 'plan.top_up',
        account_id: gw.accountId,
        amount_minor: 999_999,
      });
      const ts = Math.floor(gw.clock.nowMs() / 1000);
      const forgedSig = signWebhookPayload(rawBody, ts, 'wrong_secret_key');

      const res = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': forgedSig,
        },
        body: rawBody,
      });
      assert.equal(res.status, 401);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'INVALID_WEBHOOK_SIGNATURE');
    } finally {
      await gw.close();
    }
  });

  it('safely rejects malformed, non-hex, or short signatures with 401', async () => {
    const gw = await startTestGateway();
    try {
      const rawBody = JSON.stringify({
        event_id: 'evt_malformed',
        type: 'plan.top_up',
        account_id: gw.accountId,
        amount_minor: 100,
      });
      const ts = Math.floor(gw.clock.nowMs() / 1000);

      const badHeaders = [
        undefined,
        `t=${ts},v1=not-hex-at-all`,
        `t=${ts},v1=${'z'.repeat(64)}`,
        `t=${ts},v1=deadbeef`,
        `t=abc,v1=${'a'.repeat(64)}`,
      ];

      for (const bad of badHeaders) {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (bad !== undefined) {
          headers['X-Webhook-Signature'] = bad;
        }
        const res = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
          method: 'POST',
          headers,
          body: rawBody,
        });
        assert.equal(res.status, 401);
      }
    } finally {
      await gw.close();
    }
  });

  it('rejects stale and future-skewed timestamps outside replay window with 401', async () => {
    const gw = await startTestGateway({
      configOverrides: { webhookToleranceSeconds: 300 },
    });
    try {
      const rawBody = JSON.stringify({
        event_id: 'evt_replay_window',
        type: 'plan.top_up',
        account_id: gw.accountId,
        amount_minor: 100,
      });
      const nowSec = Math.floor(gw.clock.nowMs() / 1000);

      // 301 seconds in the past
      const staleSig = signWebhookPayload(
        rawBody,
        nowSec - 301,
        gw.config.webhookSecret,
      );
      const staleRes = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': staleSig,
        },
        body: rawBody,
      });
      assert.equal(staleRes.status, 401);

      // 301 seconds in the future
      const futureSig = signWebhookPayload(
        rawBody,
        nowSec + 301,
        gw.config.webhookSecret,
      );
      const futureRes = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': futureSig,
        },
        body: rawBody,
      });
      assert.equal(futureRes.status, 401);
    } finally {
      await gw.close();
    }
  });

  it('deduplicates identical replayed event_id without double-crediting', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 100_000 });
    try {
      const rawBody = JSON.stringify({
        event_id: 'evt_dedup_001',
        type: 'plan.top_up',
        account_id: gw.accountId,
        amount_minor: 250_000,
      });
      const ts = Math.floor(gw.clock.nowMs() / 1000);
      const sig = signWebhookPayload(rawBody, ts, gw.config.webhookSecret);

      const first = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': sig,
        },
        body: rawBody,
      });
      assert.equal(first.status, 200);
      const firstJson = (await first.json()) as { status: string };
      assert.equal(firstJson.status, 'applied');

      const second = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': sig,
        },
        body: rawBody,
      });
      assert.equal(second.status, 200);
      const secondJson = (await second.json()) as {
        status: string;
        account: { balanceMinor: number };
      };
      assert.equal(secondJson.status, 'duplicate');
      assert.equal(secondJson.account.balanceMinor, 350_000);
    } finally {
      await gw.close();
    }
  });

  it('returns 409 Conflict if an existing event_id is replayed with a mutated payload', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 100_000 });
    try {
      const ts = Math.floor(gw.clock.nowMs() / 1000);
      const body1 = JSON.stringify({
        event_id: 'evt_mutated_001',
        type: 'plan.top_up',
        account_id: gw.accountId,
        amount_minor: 100_000,
      });
      const res1 = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': signWebhookPayload(
            body1,
            ts,
            gw.config.webhookSecret,
          ),
        },
        body: body1,
      });
      assert.equal(res1.status, 200);

      const body2 = JSON.stringify({
        event_id: 'evt_mutated_001',
        type: 'plan.top_up',
        account_id: gw.accountId,
        amount_minor: 999_000,
      });
      const res2 = await fetch(`${gw.baseUrl}/api/v1/billing/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': signWebhookPayload(
            body2,
            ts,
            gw.config.webhookSecret,
          ),
        },
        body: body2,
      });
      assert.equal(res2.status, 409);
      const errJson = (await res2.json()) as { error: { code: string } };
      assert.equal(errJson.error.code, 'WEBHOOK_CONFLICT');
    } finally {
      await gw.close();
    }
  });
});
