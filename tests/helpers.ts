import type { Server } from 'node:http';
import { loadConfig, type AppConfig } from '../src/config.js';
import { ApiKeyAuthenticator } from '../src/gateway/auth.js';
import { MemoryRateLimiter } from '../src/gateway/rateLimit.js';
import { createStaticHandler } from '../src/gateway/static.js';
import { SqliteLedgerStore } from '../src/ledger/sqliteStore.js';
import { createJsonLogger } from '../src/logger.js';
import { createMcpHandler } from '../src/mcp/server.js';
import { MockProvider, type MockProviderOptions } from '../src/providers/mock.js';
import { ModelRouter } from '../src/router/router.js';
import { createGatewayServer, type CustomRouteHandler } from '../src/server.js';
import { formatCycleKey, type Clock, type UsageAlert } from '../src/types.js';

export class TestClock implements Clock {
  private currentMs: number;

  constructor(isoDate = '2026-12-15T12:00:00Z') {
    this.currentMs = Date.parse(isoDate);
  }

  nowMs(): number {
    return this.currentMs;
  }

  cycleKey(): string {
    return formatCycleKey(this.currentMs);
  }

  advanceMs(deltaMs: number): void {
    this.currentMs += deltaMs;
  }

  setIso(isoDate: string): void {
    this.currentMs = Date.parse(isoDate);
  }
}

export interface TestGatewayOptions {
  configOverrides?: Partial<AppConfig>;
  primaryOptions?: Partial<MockProviderOptions>;
  fallbackOptions?: Partial<MockProviderOptions>;
  failureThreshold?: number;
  resetTimeoutMs?: number;
  initialBalanceMinor?: number;
  monthlyAllowanceMinor?: number;
  extraAccounts?: Array<{
    id: string;
    apiKey: string;
    balanceMinor: number;
    monthlyAllowanceMinor?: number;
  }>;
  mcpHandler?: CustomRouteHandler;
  staticHandler?: CustomRouteHandler;
}

export interface TestGatewayHarness {
  baseUrl: string;
  server: Server;
  ledger: SqliteLedgerStore;
  router: ModelRouter;
  primary: MockProvider;
  fallback: MockProvider;
  clock: TestClock;
  config: AppConfig;
  apiKey: string;
  accountId: string;
  alerts: UsageAlert[];
  close(): Promise<void>;
}

export async function startTestGateway(
  options: TestGatewayOptions = {},
): Promise<TestGatewayHarness> {
  const clock = new TestClock();
  const baseConfig = loadConfig({
    NODE_ENV: 'test',
    DB_PATH: ':memory:',
    WEBHOOK_SECRET: 'whsec_test_secret_12345',
    REQUEST_TIMEOUT_MS: '150',
  });
  const config: AppConfig = {
    ...baseConfig,
    attemptTimeoutMs: 150,
    totalRouterTimeoutMs: 400,
    holdTtlMs: 30_000,
    ...options.configOverrides,
  };

  const alerts: UsageAlert[] = [];
  const ledger = new SqliteLedgerStore({
    dbPath: ':memory:',
    clock,
    onUsageAlert: (a) => alerts.push(a),
  });

  const accountId = config.demoAccountId;
  const apiKey = config.demoApiKey || 'tp_test_key_default';

  await ledger.ensureAccount({
    id: accountId,
    planTier: 'test-plan',
    initialBalanceMinor: options.initialBalanceMinor ?? 5_000_000,
    monthlyAllowanceMinor: options.monthlyAllowanceMinor ?? 5_000_000,
  });

  const authenticator = new ApiKeyAuthenticator([{ apiKey, accountId }]);
  for (const extra of options.extraAccounts ?? []) {
    await ledger.ensureAccount({
      id: extra.id,
      planTier: 'test-plan',
      initialBalanceMinor: extra.balanceMinor,
      monthlyAllowanceMinor: extra.monthlyAllowanceMinor ?? 5_000_000,
    });
    authenticator.register(extra.apiKey, extra.id);
  }

  const primary = new MockProvider({
    id: 'mock-primary',
    defaultModel: 'mock-fast',
    allowFaultHint: !config.isProduction,
    ...options.primaryOptions,
  });

  const fallback = new MockProvider({
    id: 'mock-fallback',
    defaultModel: 'mock-fallback',
    allowFaultHint: !config.isProduction,
    ...options.fallbackOptions,
  });

  const router = new ModelRouter({
    candidates: [
      {
        provider: primary,
        breakerOptions: {
          failureThreshold: options.failureThreshold ?? 2,
          resetTimeoutMs: options.resetTimeoutMs ?? 5_000,
        },
      },
      {
        provider: fallback,
        modelOverride: 'mock-fallback',
        breakerOptions: {
          failureThreshold: options.failureThreshold ?? 2,
          resetTimeoutMs: options.resetTimeoutMs ?? 5_000,
        },
      },
    ],
    attemptTimeoutMs: config.attemptTimeoutMs,
    totalTimeoutMs: config.totalRouterTimeoutMs,
    clock,
  });

  const rateLimiter = new MemoryRateLimiter({ clock });
  const logger = createJsonLogger({ silent: true });

  const mcpHandler =
    options.mcpHandler ??
    createMcpHandler({
      config,
      ledger,
      authenticator,
      rateLimiter,
    });
  const staticHandler = options.staticHandler ?? createStaticHandler(config);

  const server = createGatewayServer({
    config,
    ledger,
    router,
    authenticator,
    rateLimiter,
    logger,
    clock,
    mcpHandler,
    staticHandler,
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral test port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    server,
    ledger,
    router,
    primary,
    fallback,
    clock,
    config,
    apiKey,
    accountId,
    alerts,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await ledger.close();
    },
  };
}
