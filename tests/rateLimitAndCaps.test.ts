import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { startTestGateway } from './helpers.js';

describe('Rate Limiting, Payload/Token Caps & Config Safety', () => {
  it('enforces per-account rate limits with 429 and Retry-After header', async () => {
    const gw = await startTestGateway({
      configOverrides: {
        rateLimitAccountPerMin: 2,
        rateLimitIpPerMin: 10,
      },
    });
    try {
      const makeReq = () =>
        fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${gw.apiKey}`,
          },
          body: JSON.stringify({
            model: 'mock-fast',
            messages: [{ role: 'user', content: 'rate limit test' }],
          }),
        });

      const r1 = await makeReq();
      const r2 = await makeReq();
      const r3 = await makeReq();

      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);
      const body = (await r3.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'RATE_LIMIT_EXCEEDED');

      // Advancing clock past 60s window re-allows requests
      gw.clock.advanceMs(61_000);
      const r4 = await makeReq();
      assert.equal(r4.status, 200);
    } finally {
      await gw.close();
    }
  });

  it('enforces per-IP limit across distinct accounts and ignores spoofed X-Forwarded-For by default', async () => {
    const gw = await startTestGateway({
      configOverrides: {
        trustProxy: false,
        rateLimitAccountPerMin: 10,
        rateLimitIpPerMin: 2,
      },
      extraAccounts: [
        { id: 'acct_2', apiKey: 'key_acct_2', balanceMinor: 5_000_000 },
        { id: 'acct_3', apiKey: 'key_acct_3', balanceMinor: 5_000_000 },
      ],
    });
    try {
      const postAs = (key: string, spoofIp: string) =>
        fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`,
            'X-Forwarded-For': spoofIp,
          },
          body: JSON.stringify({
            model: 'mock-fast',
            messages: [{ role: 'user', content: 'ip test' }],
          }),
        });

      const r1 = await postAs(gw.apiKey, '203.0.113.1');
      const r2 = await postAs('key_acct_2', '203.0.113.2');
      // Different account AND spoofed X-Forwarded-For must still hit shared loopback IP limit
      const r3 = await postAs('key_acct_3', '203.0.113.3');

      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
    } finally {
      await gw.close();
    }
  });

  it('rejects oversized bodies (declared and chunked) with 413 PAYLOAD_TOO_LARGE', async () => {
    const gw = await startTestGateway({
      configOverrides: { bodyLimitBytes: 256 },
    });
    try {
      const bigBody = JSON.stringify({
        model: 'mock-fast',
        messages: [{ role: 'user', content: 'x'.repeat(1024) }],
      });

      // Standard request with Content-Length header
      const resDeclared = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
        },
        body: bigBody,
      });
      assert.equal(resDeclared.status, 413);
      const err1 = (await resDeclared.json()) as { error: { code: string } };
      assert.equal(err1.error.code, 'PAYLOAD_TOO_LARGE');

      // Chunked transfer encoding without Content-Length header
      const parsedUrl = new URL(`${gw.baseUrl}/api/v1/chat/completions`);
      const chunkedStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port,
            path: parsedUrl.pathname,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${gw.apiKey}`,
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.write(bigBody.slice(0, 150));
        req.write(bigBody.slice(150));
        req.end();
      });
      assert.equal(chunkedStatus, 413);
    } finally {
      await gw.close();
    }
  });

  it('enforces max_tokens ceiling and production config fail-fast rules', async () => {
    const gw = await startTestGateway({
      configOverrides: { maxTokensCap: 128 },
    });
    try {
      const res = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
        },
        body: JSON.stringify({
          model: 'mock-fast',
          max_tokens: 512,
          messages: [{ role: 'user', content: 'over cap' }],
        }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'VALIDATION_ERROR');

      // Production mode refuses startup if WEBHOOK_SECRET is omitted or left at dev default
      assert.throws(
        () => loadConfig({ NODE_ENV: 'production' }),
        /WEBHOOK_SECRET/,
      );
      const prodCfg = loadConfig({
        NODE_ENV: 'production',
        WEBHOOK_SECRET: 'whsec_prod_strong_secret_value',
      });
      assert.equal(prodCfg.demoApiKey, '');
    } finally {
      await gw.close();
    }
  });
});
