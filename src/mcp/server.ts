import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppConfig } from '../config.js';
import { AppError, RateLimitError } from '../errors.js';
import type { ApiKeyAuthenticator } from '../gateway/auth.js';
import {
  calculateCostMinor,
  estimateInputTokens,
  getModelPricing,
  listModelPricing,
} from '../gateway/pricing.js';
import type { RateLimiter } from '../gateway/rateLimit.js';
import { readRawBody } from '../gateway/validation.js';
import type { LedgerStore } from '../ledger/store.js';
import type { CustomRouteHandler } from '../server.js';
import { MICRO_USD_PER_USD } from '../types.js';

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const RATE_LIMIT_WINDOW_MS = 60_000;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

export interface McpHandlerDeps {
  config: AppConfig;
  ledger: LedgerStore;
  authenticator: ApiKeyAuthenticator;
  rateLimiter: RateLimiter;
}

const MCP_TOOLS = [
  {
    name: 'check_plan_usage',
    description:
      'Read-only lookup of TensorPass Plan credit balance, active holds, monthly cycle spend, usage percentage, and triggered 80%/100% alerts.',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: {
          type: 'string',
          description:
            'Optional account ID. Defaults to the authenticated caller account or the local demo account.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'estimate_model_cost',
    description:
      'Estimate integer micro-USD cost for a prompt or token budget on a supported model and recommend Path A (BYOK) or Path B (Plan fallback).',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description:
            'Supported model ID (mock-fast, mock-fallback, gpt-4o-mini, gemini-2.5-flash).',
        },
        promptText: {
          type: 'string',
          description:
            'Optional prompt text used to conservatively estimate input tokens.',
        },
        inputTokens: {
          type: 'integer',
          minimum: 0,
          description:
            'Explicit input token count (overrides promptText when supplied).',
        },
        maxOutputTokens: {
          type: 'integer',
          minimum: 1,
          maximum: 2048,
          description: 'Maximum expected output tokens for the completion.',
        },
      },
      required: ['model'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
] as const;

function sendJsonRpc(
  res: ServerResponse,
  statusCode: number,
  payload: Record<string, unknown>,
): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function sendJsonRpcError(
  res: ServerResponse,
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
  httpStatus = 200,
): void {
  sendJsonRpc(res, httpStatus, {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });
}

function formatMicroUsd(minor: number): string {
  const dollars = minor / MICRO_USD_PER_USD;
  return `$${dollars.toFixed(6)}`;
}

export function createMcpHandler(deps: McpHandlerDeps): CustomRouteHandler {
  const { config, ledger, authenticator, rateLimiter } = deps;

  return async (req: IncomingMessage, res: ServerResponse, ctx): Promise<boolean> => {
    if (ctx.url.pathname !== '/api/mcp') {
      return false;
    }

    // Stateless MCP Streamable HTTP: GET SSE stream is not offered; return 405 per MCP spec.
    if (req.method === 'GET') {
      res.statusCode = 405;
      res.setHeader('Allow', 'POST, DELETE');
      res.end();
      return true;
    }

    if (req.method === 'DELETE') {
      res.statusCode = 204;
      res.end();
      return true;
    }

    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Allow', 'POST, DELETE');
      res.end();
      return true;
    }

    const ipLimit = rateLimiter.check(
      `mcp_ip:${ctx.clientIp}`,
      config.rateLimitIpPerMin,
      RATE_LIMIT_WINDOW_MS,
    );
    res.setHeader('X-RateLimit-Limit', String(ipLimit.limit));
    res.setHeader('X-RateLimit-Remaining', String(ipLimit.remaining));
    if (!ipLimit.allowed) {
      throw new RateLimitError('ip', ipLimit.retryAfterSeconds);
    }

    const rawBody = await readRawBody(req, config.bodyLimitBytes);

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
    } catch {
      sendJsonRpcError(res, null, -32700, 'Parse error: invalid JSON');
      return true;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJsonRpcError(res, null, -32600, 'Invalid Request: expected JSON-RPC object');
      return true;
    }

    const rpc = parsed as JsonRpcRequest;
    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id');
    const id =
      typeof rpc.id === 'string' || typeof rpc.id === 'number' ? rpc.id : null;

    if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      sendJsonRpcError(
        res,
        id,
        -32600,
        'Invalid Request: jsonrpc must be "2.0" and method must be a string',
      );
      return true;
    }

    // JSON-RPC notifications (no id) return 202 Accepted with empty body per MCP Streamable HTTP spec.
    if (!hasId || rpc.method.startsWith('notifications/')) {
      res.statusCode = 202;
      res.end();
      return true;
    }

    const params =
      rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : {};

    if (rpc.method === 'initialize') {
      const requestedVersion =
        typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;

      sendJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'aiconnect-metered-gateway',
            version: '0.1.0',
          },
        },
      });
      return true;
    }

    if (rpc.method === 'ping') {
      sendJsonRpc(res, 200, { jsonrpc: '2.0', id, result: {} });
      return true;
    }

    if (rpc.method === 'tools/list') {
      sendJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      });
      return true;
    }

    if (rpc.method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments &&
        typeof params.arguments === 'object' &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      if (toolName === 'check_plan_usage') {
        const principal = authenticator.tryAuthenticate(req.headers.authorization);
        const requestedAccountId =
          typeof args.accountId === 'string' && args.accountId.trim().length > 0
            ? args.accountId.trim()
            : undefined;

        let targetAccountId: string | null = null;
        if (principal) {
          if (requestedAccountId && requestedAccountId !== principal.accountId) {
            sendJsonRpcError(
              res,
              id,
              -32602,
              'Forbidden: requested accountId does not match authenticated account',
            );
            return true;
          }
          targetAccountId = principal.accountId;
        } else if (!config.isProduction && config.demoApiKey) {
          if (requestedAccountId && requestedAccountId !== config.demoAccountId) {
            sendJsonRpcError(
              res,
              id,
              -32602,
              'Unauthorized: cross-account usage lookup requires Bearer authentication',
            );
            return true;
          }
          targetAccountId = config.demoAccountId;
        } else {
          sendJsonRpcError(
            res,
            id,
            -32602,
            'Unauthorized: Bearer authentication is required for check_plan_usage',
          );
          return true;
        }

        try {
          const summary = await ledger.getUsageSummary(targetAccountId);
          const data = {
            accountId: summary.account.id,
            planTier: summary.account.planTier,
            status: summary.account.status,
            unit: 'micro_usd',
            balanceMinor: summary.account.balanceMinor,
            balanceUsd: formatMicroUsd(summary.account.balanceMinor),
            reservedMinor: summary.account.reservedMinor,
            availableMinor: summary.account.availableMinor,
            availableUsd: formatMicroUsd(summary.account.availableMinor),
            cycleKey: summary.effectiveCycleKey,
            cycleSpentMinor: summary.effectiveCycleSpentMinor,
            monthlyAllowanceMinor: summary.account.monthlyAllowanceMinor,
            usagePct: summary.usagePct,
            alerts: summary.alerts.map((a) => ({
              thresholdPct: a.thresholdPct,
              cycleKey: a.cycleKey,
              spentMinor: a.spentMinor,
            })),
          };

          sendJsonRpc(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
              isError: false,
            },
          });
        } catch (err) {
          const msg = err instanceof AppError ? err.message : 'Unable to read usage';
          sendJsonRpcError(res, id, -32602, msg);
        }
        return true;
      }

      if (toolName === 'estimate_model_cost') {
        const model = typeof args.model === 'string' ? args.model.trim() : '';
        if (!model) {
          sendJsonRpcError(
            res,
            id,
            -32602,
            'Invalid params: model must be a non-empty string',
          );
          return true;
        }

        try {
          const pricing = getModelPricing(model);

          let inputTokens: number;
          if (args.inputTokens !== undefined) {
            if (
              typeof args.inputTokens !== 'number' ||
              !Number.isSafeInteger(args.inputTokens) ||
              args.inputTokens < 0
            ) {
              sendJsonRpcError(
                res,
                id,
                -32602,
                'Invalid params: inputTokens must be a non-negative integer',
              );
              return true;
            }
            inputTokens = args.inputTokens;
          } else if (typeof args.promptText === 'string') {
            if (args.promptText.length > config.maxMessageChars) {
              sendJsonRpcError(
                res,
                id,
                -32602,
                `Invalid params: promptText exceeds ${config.maxMessageChars} chars`,
              );
              return true;
            }
            inputTokens = estimateInputTokens([
              { role: 'user', content: args.promptText },
            ]);
          } else {
            inputTokens = 64;
          }

          let maxOutputTokens = pricing.defaultMaxTokens;
          if (args.maxOutputTokens !== undefined) {
            if (
              typeof args.maxOutputTokens !== 'number' ||
              !Number.isSafeInteger(args.maxOutputTokens) ||
              args.maxOutputTokens <= 0 ||
              args.maxOutputTokens > config.maxTokensCap
            ) {
              sendJsonRpcError(
                res,
                id,
                -32602,
                `Invalid params: maxOutputTokens must be integer 1..${config.maxTokensCap}`,
              );
              return true;
            }
            maxOutputTokens = args.maxOutputTokens;
          }

          const estimatedCostMinor = calculateCostMinor(
            model,
            inputTokens,
            maxOutputTokens,
          );

          const data = {
            model,
            unit: 'micro_usd',
            inputTokens,
            maxOutputTokens,
            estimatedCostMinor,
            estimatedCostUsd: formatMicroUsd(estimatedCostMinor),
            ratesMicroUsdPerMillion: {
              input: pricing.inputMicroUsdPerMillion,
              output: pricing.outputMicroUsdPerMillion,
            },
            supportedModels: listModelPricing().map((m) => m.model),
            recommendation:
              'Use Path A (BYOK via AI Wallet) when the visitor has a connected wallet ($0 site inference cost); fall back to Path B metered gateway otherwise.',
          };

          sendJsonRpc(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
              isError: false,
            },
          });
        } catch (err) {
          const msg = err instanceof AppError ? err.message : 'Invalid pricing parameters';
          sendJsonRpcError(res, id, -32602, msg);
        }
        return true;
      }

      sendJsonRpcError(res, id, -32602, `Unknown tool: ${toolName || '(empty)'}`);
      return true;
    }

    sendJsonRpcError(res, id, -32601, `Method not found: ${rpc.method}`);
    return true;
  };
}
