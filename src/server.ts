import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { LOCAL_CONNECT_SOURCES } from '@tensorpass/aiconnect/local-connection';
import type { AppConfig } from './config.js';
import {
  AppError,
  PayloadTooLargeError,
  RateLimitError,
} from './errors.js';
import type { ApiKeyAuthenticator } from './gateway/auth.js';
import {
  calculateCostMinor,
  estimateMaxCostMinor,
} from './gateway/pricing.js';
import {
  extractClientIp,
  type RateLimiter,
  type RateLimitResult,
} from './gateway/rateLimit.js';
import {
  hashCanonicalChatRequest,
  parseJsonBody,
  readRawBody,
  validateChatCompletionRequest,
  validateIdempotencyKey,
} from './gateway/validation.js';
import { handleBillingWebhook } from './gateway/webhooks.js';
import type { LedgerStore, SettleResult } from './ledger/store.js';
import type { Logger } from './logger.js';
import type { ModelRouter, RoutedCompletionResult } from './router/router.js';
import { systemClock, type Clock } from './types.js';

export type CustomRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    requestId: string;
    clientIp: string;
    url: URL;
  },
) => Promise<boolean>;

export interface GatewayServerDeps {
  config: AppConfig;
  ledger: LedgerStore;
  router: ModelRouter;
  authenticator: ApiKeyAuthenticator;
  rateLimiter: RateLimiter;
  logger: Logger;
  clock?: Clock;
  mcpHandler?: CustomRouteHandler;
  staticHandler?: CustomRouteHandler;
}

const RATE_LIMIT_WINDOW_MS = 60_000;

export const CSP_CONNECT_SRC = `'self' ${LOCAL_CONNECT_SOURCES.join(' ')}`;

function applyBaseSecurityHeaders(res: ServerResponse, requestId: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Request-Id', requestId);
}

function applyRateLimitHeaders(res: ServerResponse, result: RateLimitResult): void {
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAtMs / 1000)));
}

function isSqliteBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  const msg = err.message.toLowerCase();
  return (
    code === 'SQLITE_BUSY' ||
    msg.includes('database is locked') ||
    msg.includes('database is busy')
  );
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const serialized = typeof body === 'string' ? body : JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(serialized);
}

function buildCompletionPayload(
  requestId: string,
  routed: RoutedCompletionResult,
  settle: SettleResult,
): Record<string, unknown> {
  return {
    id: requestId,
    object: 'chat.completion',
    path: 'plan-fallback',
    provider: routed.providerId,
    model: routed.model,
    failoverUsed: routed.failoverUsed,
    latencyMs: routed.latencyMs,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: routed.content },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: routed.inputTokens,
      completion_tokens: routed.outputTokens,
      total_tokens: routed.inputTokens + routed.outputTokens,
    },
    ledger: {
      unit: 'micro_usd',
      reservedMinor: settle.hold.amountMinor,
      settledMinor: settle.settledMinor,
      releasedMinor: settle.releasedMinor,
      overrunMinor: settle.overrunMinor,
      balanceMinor: settle.account.balanceMinor,
      availableMinor: settle.account.availableMinor,
      alertsTriggered: settle.alertsTriggered.map((a) => ({
        cycleKey: a.cycleKey,
        thresholdPct: a.thresholdPct,
        spentMinor: a.spentMinor,
        allowanceMinor: a.allowanceMinor,
      })),
    },
  };
}

export function createGatewayServer(deps: GatewayServerDeps): Server {
  const clock = deps.clock ?? systemClock;
  const { config, ledger, router, authenticator, rateLimiter, logger } = deps;

  const handleChatCompletions = async (
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    clientIp: string,
  ): Promise<void> => {
    const ipLimit = rateLimiter.check(
      `ip:${clientIp}`,
      config.rateLimitIpPerMin,
      RATE_LIMIT_WINDOW_MS,
    );
    applyRateLimitHeaders(res, ipLimit);
    if (!ipLimit.allowed) {
      throw new RateLimitError('ip', ipLimit.retryAfterSeconds);
    }

    const rawBody = await readRawBody(req, config.bodyLimitBytes);
    const principal = authenticator.authenticate(req.headers.authorization);

    const acctLimit = rateLimiter.check(
      `acct:${principal.accountId}`,
      config.rateLimitAccountPerMin,
      RATE_LIMIT_WINDOW_MS,
    );
    applyRateLimitHeaders(res, acctLimit);
    if (!acctLimit.allowed) {
      throw new RateLimitError('account', acctLimit.retryAfterSeconds);
    }

    const parsedBody = parseJsonBody(rawBody);
    const validated = validateChatCompletionRequest(parsedBody, {
      maxTokensCap: config.maxTokensCap,
      maxMessagesCount: config.maxMessagesCount,
      maxMessageChars: config.maxMessageChars,
    });

    const idempotencyKey = validateIdempotencyKey(req.headers['idempotency-key']);
    const estimate = estimateMaxCostMinor(
      validated.model,
      validated.messages,
      validated.maxTokens,
    );

    if (idempotencyKey !== null) {
      const requestHash = hashCanonicalChatRequest(validated);
      const claim = await ledger.claimIdempotencyAndReserve({
        accountId: principal.accountId,
        idempotencyKey,
        requestHash,
        requestId,
        maxCostMinor: estimate.maxCostMinor,
        holdTtlMs: config.holdTtlMs,
        keyTtlMs: config.idempotencyTtlMs,
        metadata: { model: validated.model, maxTokens: validated.maxTokens },
      });

      if (claim.kind === 'replay') {
        sendJson(res, claim.statusCode, claim.responseBody, {
          'X-TensorPass-Path': 'plan-fallback',
          'Idempotent-Replay': 'true',
          'X-Request-Id': claim.requestId,
        });
        return;
      }
    } else {
      await ledger.reserve({
        accountId: principal.accountId,
        requestId,
        maxCostMinor: estimate.maxCostMinor,
        ttlMs: config.holdTtlMs,
        metadata: { model: validated.model, maxTokens: validated.maxTokens },
      });
    }

    // Track true client disconnects via res.on('close') (Node 18+ req 'close' fires after body read).
    const disconnectController = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) {
        disconnectController.abort(new Error('client_disconnected'));
      }
    };
    res.on('close', onResClose);

    const rawFaultHint = req.headers['x-demo-fault'];
    const faultHint =
      !config.isProduction && typeof rawFaultHint === 'string'
        ? rawFaultHint
        : undefined;

    try {
      const routed = await router.complete(
        {
          model: validated.model,
          messages: validated.messages,
          maxTokens: validated.maxTokens,
          requestId,
          faultHint,
        },
        disconnectController.signal,
      );

      const actualCostMinor = calculateCostMinor(
        routed.model,
        routed.inputTokens,
        routed.outputTokens,
      );

      if (idempotencyKey !== null) {
        const settled = await ledger.settleAndCompleteIdempotency({
          accountId: principal.accountId,
          idempotencyKey,
          requestId,
          actualCostMinor,
          metadata: {
            providerId: routed.providerId,
            model: routed.model,
            inputTokens: routed.inputTokens,
            outputTokens: routed.outputTokens,
          },
          buildResponse: (settleResult) => ({
            statusCode: 200,
            responseBody: JSON.stringify(
              buildCompletionPayload(requestId, routed, settleResult),
            ),
          }),
        });

        sendJson(res, settled.statusCode, settled.responseBody, {
          'X-TensorPass-Path': 'plan-fallback',
        });
      } else {
        const settleResult = await ledger.settle({
          requestId,
          actualCostMinor,
          metadata: {
            providerId: routed.providerId,
            model: routed.model,
            inputTokens: routed.inputTokens,
            outputTokens: routed.outputTokens,
          },
        });

        sendJson(
          res,
          200,
          buildCompletionPayload(requestId, routed, settleResult),
          { 'X-TensorPass-Path': 'plan-fallback' },
        );
      }
    } catch (err) {
      const reason =
        err instanceof AppError ? err.code.toLowerCase() : 'upstream_error';
      try {
        if (idempotencyKey !== null) {
          await ledger.releaseAndAbortIdempotency({
            accountId: principal.accountId,
            idempotencyKey,
            requestId,
            reason,
          });
        } else {
          await ledger.release(requestId, reason);
        }
      } catch (releaseErr) {
        // Never mask the original upstream failure; emit a high-severity log for sweeper recovery.
        logger.error('hold_release_failed', {
          requestId,
          accountId: principal.accountId,
          originalError: err instanceof Error ? err.message : String(err),
          releaseError:
            releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
        });
      }
      throw err;
    } finally {
      res.off('close', onResClose);
    }
  };

  const handleAccountUsage = async (
    req: IncomingMessage,
    res: ServerResponse,
    accountId: string,
  ): Promise<void> => {
    const principal = authenticator.authenticate(req.headers.authorization);
    if (principal.accountId !== accountId) {
      throw new AppError(
        'FORBIDDEN',
        403,
        'API key is not authorized to access this account',
      );
    }

    const usage = await ledger.getUsageSummary(accountId);
    const recentEntries = await ledger.listLedgerEntries(accountId, 25);
    sendJson(res, 200, { usage, recentEntries });
  };

  const handleWebhookRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
  ): Promise<void> => {
    const ipLimit = rateLimiter.check(
      `webhook_ip:${clientIp}`,
      config.rateLimitIpPerMin,
      RATE_LIMIT_WINDOW_MS,
    );
    applyRateLimitHeaders(res, ipLimit);
    if (!ipLimit.allowed) {
      throw new RateLimitError('ip', ipLimit.retryAfterSeconds);
    }

    const rawBody = await readRawBody(req, config.bodyLimitBytes);
    const outcome = await handleBillingWebhook({
      rawBody,
      signatureHeader: req.headers['x-webhook-signature'],
      secret: config.webhookSecret,
      toleranceSeconds: config.webhookToleranceSeconds,
      ledger,
      clock,
    });

    sendJson(res, 200, outcome);
  };

  const server = createServer(async (req, res) => {
    const requestId = `req_${randomUUID().replace(/-/g, '')}`;
    const startedAt = clock.nowMs();
    const clientIp = extractClientIp(req, config.trustProxy);
    applyBaseSecurityHeaders(res, requestId);

    const method = req.method ?? 'GET';
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendJson(res, 400, {
        error: { code: 'VALIDATION_ERROR', message: 'Invalid request URL', requestId },
      });
      return;
    }

    try {
      if (method === 'GET' && url.pathname === '/healthz') {
        const dbOk = await ledger.ping();
        sendJson(res, dbOk ? 200 : 503, {
          status: dbOk ? 'ok' : 'degraded',
          db: dbOk ? 'ok' : 'error',
          providers: router.getHealthSnapshot(),
        });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/v1/chat/completions') {
        await handleChatCompletions(req, res, requestId, clientIp);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/v1/billing/webhooks') {
        await handleWebhookRoute(req, res, clientIp);
        return;
      }

      const usageMatch = /^\/api\/v1\/accounts\/([^/]+)\/usage$/.exec(url.pathname);
      if (method === 'GET' && usageMatch) {
        let accountId: string;
        try {
          accountId = decodeURIComponent(usageMatch[1]!);
        } catch {
          throw new AppError('VALIDATION_ERROR', 400, 'Malformed account ID in URL');
        }
        await handleAccountUsage(req, res, accountId);
        return;
      }

      if (url.pathname === '/api/mcp' && deps.mcpHandler) {
        const handled = await deps.mcpHandler(req, res, {
          requestId,
          clientIp,
          url,
        });
        if (handled) return;
      }

      if (deps.staticHandler) {
        const handled = await deps.staticHandler(req, res, {
          requestId,
          clientIp,
          url,
        });
        if (handled) return;
      }

      sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: `Route not found: ${method} ${url.pathname}`,
          requestId,
        },
      });
    } catch (err) {
      if (res.writableEnded) {
        return;
      }

      if (err instanceof PayloadTooLargeError) {
        res.setHeader('Connection', 'close');
        res.on('finish', () => {
          if (!req.readableEnded) {
            req.destroy();
          }
        });
      }

      if (err instanceof RateLimitError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
      }

      if (err instanceof AppError) {
        sendJson(res, err.httpStatus, {
          error: {
            code: err.code,
            message: err.message,
            details: err.details,
            requestId,
          },
        });
      } else if (isSqliteBusyError(err)) {
        logger.warn('sqlite_busy_contention', {
          requestId,
          method,
          path: url.pathname,
          error: err instanceof Error ? err.message : String(err),
        });
        res.setHeader('Retry-After', '1');
        sendJson(res, 503, {
          error: {
            code: 'STORAGE_BUSY',
            message: 'Ledger storage is temporarily busy. Please retry shortly.',
            requestId,
          },
        });
      } else {
        logger.error('unhandled_request_error', {
          requestId,
          method,
          path: url.pathname,
          error: err instanceof Error ? err.message : String(err),
        });
        sendJson(res, 500, {
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
            requestId,
          },
        });
      }
    } finally {
      logger.info('http_request', {
        requestId,
        method,
        path: url.pathname,
        statusCode: res.statusCode,
        latencyMs: Math.max(0, clock.nowMs() - startedAt),
      });
    }
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
