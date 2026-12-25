import { loadConfig, type AppConfig } from './config.js';
import { ApiKeyAuthenticator } from './gateway/auth.js';
import { MemoryRateLimiter } from './gateway/rateLimit.js';
import { createStaticHandler } from './gateway/static.js';
import { SqliteLedgerStore } from './ledger/sqliteStore.js';
import { createJsonLogger } from './logger.js';
import { createMcpHandler } from './mcp/server.js';
import { GeminiProvider, OpenAIProvider } from './providers/external.js';
import { MockProvider } from './providers/mock.js';
import { ModelRouter, type RouteCandidateInput } from './router/router.js';
import { createGatewayServer } from './server.js';

function buildRouterCandidates(config: AppConfig): RouteCandidateInput[] {
  const candidates: RouteCandidateInput[] = [];

  if (config.openaiApiKey) {
    candidates.push({
      provider: new OpenAIProvider(config.openaiApiKey),
      breakerOptions: { failureThreshold: 3, resetTimeoutMs: 15_000 },
    });
  }

  if (config.geminiApiKey) {
    candidates.push({
      provider: new GeminiProvider(config.geminiApiKey),
      breakerOptions: { failureThreshold: 3, resetTimeoutMs: 15_000 },
    });
  }

  // Deterministic $0 local providers are primary + fallback when no paid keys are configured.
  candidates.push(
    {
      provider: new MockProvider({
        id: 'mock-primary',
        defaultModel: 'mock-fast',
        allowFaultHint: !config.isProduction,
      }),
      breakerOptions: { failureThreshold: 3, resetTimeoutMs: 15_000 },
    },
    {
      provider: new MockProvider({
        id: 'mock-fallback',
        defaultModel: 'mock-fallback',
        allowFaultHint: !config.isProduction,
      }),
      modelOverride: 'mock-fallback',
      breakerOptions: { failureThreshold: 3, resetTimeoutMs: 15_000 },
    },
  );

  return candidates;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createJsonLogger();

  const ledger = new SqliteLedgerStore({
    dbPath: config.dbPath,
    onUsageAlert: (alert) => {
      logger.warn('usage_alert_triggered', {
        accountId: alert.accountId,
        cycleKey: alert.cycleKey,
        thresholdPct: alert.thresholdPct,
        spentMinor: alert.spentMinor,
        allowanceMinor: alert.allowanceMinor,
      });
    },
  });

  const authenticator = new ApiKeyAuthenticator();
  if (config.demoApiKey) {
    await ledger.ensureAccount({
      id: config.demoAccountId,
      planTier: 'tensorpass-plan-demo',
      initialBalanceMinor: config.demoInitialBalanceMinor,
      monthlyAllowanceMinor: config.demoMonthlyAllowanceMinor,
    });
    authenticator.register(config.demoApiKey, config.demoAccountId);
  }

  const router = new ModelRouter({
    candidates: buildRouterCandidates(config),
    attemptTimeoutMs: config.attemptTimeoutMs,
    totalTimeoutMs: config.totalRouterTimeoutMs,
  });

  const rateLimiter = new MemoryRateLimiter();
  const mcpHandler = createMcpHandler({
    config,
    ledger,
    authenticator,
    rateLimiter,
  });
  const staticHandler = createStaticHandler(config);

  const server = createGatewayServer({
    config,
    ledger,
    router,
    authenticator,
    rateLimiter,
    logger,
    mcpHandler,
    staticHandler,
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => resolve());
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
  logger.info('gateway_started', {
    url: `http://${config.host}:${boundPort}`,
    nodeEnv: config.nodeEnv,
    dbPath: config.dbPath,
    demoAccountId: config.demoApiKey ? config.demoAccountId : null,
    externalProvidersEnabled: [
      ...(config.openaiApiKey ? ['openai'] : []),
      ...(config.geminiApiKey ? ['gemini'] : []),
    ],
  });

  let shuttingDown = false;
  const shutdown = (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('gateway_shutting_down', { signal });

    const forceTimer = setTimeout(() => {
      logger.error('gateway_shutdown_forced', { signal });
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.closeIdleConnections?.();
    server.close(async () => {
      try {
        await ledger.close();
      } catch (closeErr) {
        logger.error('ledger_close_failed', {
          error: closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
      process.exit(exitCode);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled_rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (err) => {
    logger.error('uncaught_exception', { error: err.message });
    shutdown('uncaughtException', 1);
  });
}

main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'startup_failed', error: err instanceof Error ? err.message : String(err) })}\n`,
  );
  process.exit(1);
});
