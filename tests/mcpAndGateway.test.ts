import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LOCAL_CONNECT_SOURCES } from '@tensorpass/aiconnect/local-connection';
import { McpToolSource } from '@tensorpass/aiconnect/mcp';
import { startTestGateway } from './helpers.js';

describe('Path A MCP Server & Path B Gateway End-to-End', () => {
  it('handles MCP initialize, notifications/initialized (202), and tools/list via JSON-RPC 2.0', async () => {
    const gw = await startTestGateway();
    try {
      const initRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '0.1.0' },
          },
        }),
      });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      assert.equal(initJson.result.protocolVersion, '2025-03-26');
      assert.equal(initJson.result.serverInfo.name, 'aiconnect-metered-gateway');

      const notifRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      });
      assert.equal(notifRes.status, 202);

      const listRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }),
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(
        listJson.result.tools.map((t) => t.name),
        ['check_plan_usage', 'estimate_model_cost'],
      );
    } finally {
      await gw.close();
    }
  });

  it('works end-to-end with real @tensorpass/aiconnect McpToolSource client', async () => {
    const gw = await startTestGateway({ initialBalanceMinor: 2_500_000 });
    try {
      const source = new McpToolSource(`${gw.baseUrl}/api/mcp`, 'gateway-e2e', {
        announce: false,
      });

      const tools = await source.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ['check_plan_usage', 'estimate_model_cost'],
      );

      const usageRaw = await source.callTool('check_plan_usage', {});
      assert.equal(typeof usageRaw, 'string');
      const usage = JSON.parse(usageRaw as string) as {
        accountId: string;
        balanceMinor: number;
        availableMinor: number;
      };
      assert.equal(usage.accountId, gw.accountId);
      assert.equal(usage.balanceMinor, 2_500_000);
      assert.equal(usage.availableMinor, 2_500_000);

      const estRaw = await source.callTool('estimate_model_cost', {
        model: 'mock-fast',
        inputTokens: 1_000,
        maxOutputTokens: 500,
      });
      assert.equal(typeof estRaw, 'string');
      const est = JSON.parse(estRaw as string) as {
        model: string;
        estimatedCostMinor: number;
      };
      assert.equal(est.model, 'mock-fast');
      // 1000 * 150_000 / 1_000_000 + 500 * 600_000 / 1_000_000 = 150 + 300 = 450
      assert.equal(est.estimatedCostMinor, 450);
    } finally {
      await gw.close();
    }
  });

  it('prevents cross-account reads via check_plan_usage MCP tool', async () => {
    const gw = await startTestGateway({
      extraAccounts: [
        { id: 'acct_private', apiKey: 'key_private', balanceMinor: 9_000_000 },
      ],
    });
    try {
      // Unauthenticated call requesting another account is rejected
      const unauthRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'check_plan_usage',
            arguments: { accountId: 'acct_private' },
          },
        }),
      });
      const unauthJson = (await unauthRes.json()) as { error?: { code: number } };
      assert.equal(unauthJson.error?.code, -32602);

      // Authenticated with demo key requesting private account is also rejected
      const wrongKeyRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'check_plan_usage',
            arguments: { accountId: 'acct_private' },
          },
        }),
      });
      const wrongKeyJson = (await wrongKeyRes.json()) as { error?: { code: number } };
      assert.equal(wrongKeyJson.error?.code, -32602);

      // Authenticated with private key succeeds
      const okRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer key_private',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'check_plan_usage',
            arguments: { accountId: 'acct_private' },
          },
        }),
      });
      const okJson = (await okRes.json()) as {
        result?: { structuredContent: { accountId: string; balanceMinor: number } };
      };
      assert.equal(okJson.result?.structuredContent.accountId, 'acct_private');
      assert.equal(okJson.result?.structuredContent.balanceMinor, 9_000_000);
    } finally {
      await gw.close();
    }
  });

  it('returns standard JSON-RPC errors for invalid JSON, unknown method, and bad tool params', async () => {
    const gw = await startTestGateway();
    try {
      const badJsonRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      });
      const badJson = (await badJsonRes.json()) as { error: { code: number } };
      assert.equal(badJson.error.code, -32700);

      const unknownMethodRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'resources/nope' }),
      });
      const unknownMethod = (await unknownMethodRes.json()) as { error: { code: number } };
      assert.equal(unknownMethod.error.code, -32601);

      const unknownToolRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'delete_database', arguments: {} },
        }),
      });
      const unknownTool = (await unknownToolRes.json()) as { error: { code: number } };
      assert.equal(unknownTool.error.code, -32602);

      const badModelRes = await fetch(`${gw.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'estimate_model_cost',
            arguments: { model: 'unknown-model' },
          },
        }),
      });
      const badModel = (await badModelRes.json()) as { error: { code: number } };
      assert.equal(badModel.error.code, -32602);
    } finally {
      await gw.close();
    }
  });

  it('auto-releases reserved hold on Path B upstream timeout leaving zero stuck credits', async () => {
    const gw = await startTestGateway({
      initialBalanceMinor: 1_000_000,
      primaryOptions: { mode: 'timeout' },
      fallbackOptions: { mode: 'timeout' },
      configOverrides: { attemptTimeoutMs: 40, totalRouterTimeoutMs: 100 },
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
          messages: [{ role: 'user', content: 'timeout check' }],
        }),
      });
      assert.equal(res.status, 504);

      const acct = await gw.ledger.getAccount(gw.accountId);
      assert.equal(acct?.balanceMinor, 1_000_000);
      assert.equal(acct?.reservedMinor, 0);

      const entries = (await gw.ledger.listLedgerEntries(gw.accountId)).reverse();
      assert.deepEqual(
        entries.map((e) => e.entryType),
        ['TOP_UP', 'RESERVE', 'RELEASE'],
      );
    } finally {
      await gw.close();
    }
  });

  it('routes Path B failover on primary error and releases hold on all-providers-down (503)', async () => {
    const gw = await startTestGateway({
      initialBalanceMinor: 1_000_000,
      primaryOptions: { mode: 'error' },
      fallbackOptions: { mode: 'ok' },
    });
    try {
      const failoverRes = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
        },
        body: JSON.stringify({
          model: 'mock-fast',
          messages: [{ role: 'user', content: 'failover check' }],
        }),
      });
      assert.equal(failoverRes.status, 200);
      const failoverBody = (await failoverRes.json()) as {
        provider: string;
        failoverUsed: boolean;
        ledger: { settledMinor: number; availableMinor: number };
      };
      assert.equal(failoverBody.provider, 'mock-fallback');
      assert.equal(failoverBody.failoverUsed, true);
      assert.ok(failoverBody.ledger.settledMinor > 0);

      const balanceBeforeOutage = failoverBody.ledger.availableMinor;

      // Both providers down -> 503 and hold auto-released
      gw.fallback.setMode('error');
      const downRes = await fetch(`${gw.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
        },
        body: JSON.stringify({
          model: 'mock-fast',
          messages: [{ role: 'user', content: 'outage check' }],
        }),
      });
      assert.equal(downRes.status, 503);

      const acctAfterOutage = await gw.ledger.getAccount(gw.accountId);
      assert.equal(acctAfterOutage?.balanceMinor, balanceBeforeOutage);
      assert.equal(acctAfterOutage?.reservedMinor, 0);
    } finally {
      await gw.close();
    }
  });

  it('serves /healthz, account-scoped /usage, static client with SDK CSP, and blocks vendor traversal', async () => {
    const gw = await startTestGateway({
      extraAccounts: [
        { id: 'acct_other', apiKey: 'key_other', balanceMinor: 100_000 },
      ],
    });
    try {
      const healthRes = await fetch(`${gw.baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { status: string; db: string };
      assert.equal(health.status, 'ok');
      assert.equal(health.db, 'ok');

      // Usage endpoint enforces account ownership
      const ownUsage = await fetch(
        `${gw.baseUrl}/api/v1/accounts/${gw.accountId}/usage`,
        { headers: { Authorization: `Bearer ${gw.apiKey}` } },
      );
      assert.equal(ownUsage.status, 200);

      const otherUsage = await fetch(
        `${gw.baseUrl}/api/v1/accounts/acct_other/usage`,
        { headers: { Authorization: `Bearer ${gw.apiKey}` } },
      );
      assert.equal(otherUsage.status, 403);

      // Home page serves import map + CSP containing SDK LOCAL_CONNECT_SOURCES
      const homeRes = await fetch(`${gw.baseUrl}/`);
      assert.equal(homeRes.status, 200);
      const csp = homeRes.headers.get('content-security-policy') ?? '';
      assert.ok(csp.includes(LOCAL_CONNECT_SOURCES[0]!));
      assert.ok(!csp.includes("'unsafe-inline'"));
      const html = await homeRes.text();
      assert.ok(html.includes('"@tensorpass/aiconnect":"/vendor/aiconnect/client.js"'));

      // Real installed SDK entry is served from /vendor/aiconnect/client.js
      const sdkRes = await fetch(`${gw.baseUrl}/vendor/aiconnect/client.js`);
      assert.equal(sdkRes.status, 200);

      // Path traversal outside vendor dist is blocked
      const traversalRes = await fetch(
        `${gw.baseUrl}/vendor/aiconnect/../../package.json`,
      );
      assert.equal(traversalRes.status, 404);
    } finally {
      await gw.close();
    }
  });
});
