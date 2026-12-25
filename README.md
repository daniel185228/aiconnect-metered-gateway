# aiconnect-metered-gateway

A zero-cost ($0) TypeScript/Node.js reference implementation showing both sides of TensorPass's product architecture:

1. **Path A (BYOK via real `@tensorpass/aiconnect`):** A minimal web client initialized with `new AiConnect({ siteKey })` talking to a live local `/api/mcp` JSON-RPC 2.0 tool server (`check_plan_usage`, `estimate_model_cost`).
2. **Path B (TensorPass Plan Metered Fallback Gateway):** When a visitor has no connected AI Wallet, requests route to a Node.js gateway with 2-phase atomic SQLite ACID metering, rate limiting, idempotency deduplication, circuit-breaker failover, and HMAC-verified billing webhooks.

Everything runs locally with a deterministic Mock Provider by default ($0 API spend, zero paid keys required). Optional plain-`fetch` adapters for OpenAI and Gemini activate only if `OPENAI_API_KEY` or `GEMINI_API_KEY` is provided in `process.env`.

## Quick Run with Docker (no Node 26 needed)

```bash
docker build -t aiconnect-metered-gateway .
docker run --rm -p 3000:3000 -e NODE_ENV=development aiconnect-metered-gateway
```

Open `http://127.0.0.1:3000`. Development mode auto-fills the demo API key and enables the demo scenario buttons. For a production-style run, see [Docker](#docker).

## Architecture

```text
Browser UI (public/index.html + public/app.js)
  |
  |-- Path A: real @tensorpass/aiconnect (new AiConnect({ siteKey }))
  |     `--> POST /api/mcp (JSON-RPC 2.0: check_plan_usage, estimate_model_cost)
  |            `--> LedgerStore (read-only) & Pricing Engine
  |
  `-- Path B: Fallback when status === "noWallet"
        `--> POST /api/v1/chat/completions
               1. Byte cap (64 KiB) + Bearer auth (SHA-256 + timingSafeEqual)
               2. Per-IP & per-account rate limits (TRUST_PROXY=false default)
               3. Request validation + token ceiling + Idempotency-Key canonical hash
               4. Atomic RESERVE (BEGIN IMMEDIATE, integer micro-USD)
               5. Model Router + Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN)
                    - Default primary: mock-primary ($0)
                    - Default fallback: mock-fallback ($0)
                    - Optional env adapters: OpenAI / Gemini
               6. Success -> Atomic SETTLE + unused RELEASE + complete Idempotency + 80%/100% alerts
               7. Timeout / error -> Atomic RELEASE (auto-reversal) + abort Idempotency

Billing Provider
  `--> POST /api/v1/billing/webhooks
         Raw-body HMAC-SHA256 (timingSafeEqual) + +/-300s replay window + atomic event_id dedup
         `--> LedgerStore (plan.top_up, plan.allowance_updated, subscription.cancelled)
```

## Key Engineering Decisions

- **Integer micro-USD (`1 USD = 1_000_000` minor units):** Credits are stored as SQLite `INTEGER` values with `CHECK` constraints (`balance_minor >= 0`, `reserved_minor <= balance_minor`). Token cost math uses `BigInt` ceiling arithmetic (`src/gateway/pricing.ts`) to prevent floating-point drift and intermediate multiplication overflow.
- **2-phase atomic metering (`BEGIN IMMEDIATE`):** `reserve` locks the worst-case cost before any upstream network call so concurrent in-flight requests cannot double-spend. On success, `settle` debits actual cost, writes an explicit `RELEASE` for unused hold, checks UTC month rollover (`YYYY-MM`), and fires 80% and 100% monthly usage alerts once per cycle (`UNIQUE (account_id, cycle_key, threshold_pct)`). On timeout or failure, `release` reverses the hold idempotently.
- **Postgres-swappable `LedgerStore`:** `src/ledger/store.ts` exposes an async interface (`Promise<T>`) with zero SQLite types leaked. SQLite's `BEGIN IMMEDIATE` maps directly to Postgres `BEGIN` + `SELECT ... FOR UPDATE` on the account row.
- **Crash-safe idempotency:** Settlement and idempotency completion commit in the same `BEGIN IMMEDIATE` transaction (`settleAndCompleteIdempotency`), so a crash cannot charge an account without saving the replay response. Retries hash a canonical key-order-independent tuple; conflicting payloads return `409`.
- **Circuit breaker with single-probe recovery:** Each provider tracks `CLOSED -> OPEN -> HALF_OPEN -> CLOSED`. `halfOpenMaxInFlight = 1` prevents a recovery stampede by routing concurrent requests to the fallback while one probe runs. Non-retryable client `400` errors do not trip the breaker.
- **Constant-time webhooks:** `src/gateway/webhooks.ts` computes HMAC-SHA256 over raw wire bytes (`${timestamp}.${rawBody}`), validates strict 64-character hex before `Buffer.from(..., 'hex')` and `crypto.timingSafeEqual`, rejects both stale and future-skewed timestamps outside `+/-300s`, and checks `payload_hash` on duplicate `event_id` (`200 duplicate` on match, `409` on tampered reuse).
- **Real SDK in the browser with zero bundler bloat:** `@tensorpass/aiconnect@0.1.27` (`client.js`) only imports one external package (`eventsource-parser`, zero sub-deps), so `public/index.html` loads the installed SDK natively via an import map with a SHA-256 CSP hash (no `'unsafe-inline'`) and `LOCAL_CONNECT_SOURCES` imported directly from `@tensorpass/aiconnect/local-connection`.

## Prerequisites

- Node.js `>= 26` (uses built-in `node:sqlite`, `node:test`, `node:http`, `node:crypto`)
- Docker (optional, for container runs)

## Quickstart ($0 Local)

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
npm start
```

Open `http://127.0.0.1:3000` in your browser. In development mode, the server seeds one local demo account (`acct_demo`, `$5.00` balance, demo key `tp_demo_key_local_only`) and runs completely offline against the Mock Provider.

The app reads configuration only from `process.env` (it never reads `.env*` files from disk). See `.env.example` for all supported variables.

## Example Requests

### 1. Path B metered completion with idempotency

```bash
curl -s -X POST http://127.0.0.1:3000/api/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer tp_demo_key_local_only" \
  -H "Idempotency-Key: demo-req-1" \
  -d '{
    "model": "mock-fast",
    "max_tokens": 128,
    "messages": [{"role": "user", "content": "Summarize 2-phase metering"}]
  }' | jq
```

Repeating the same command replays the cached response with header `Idempotent-Replay: true` and zero additional charge.

### 2. Inspect account ledger and alerts

```bash
curl -s http://127.0.0.1:3000/api/v1/accounts/acct_demo/usage \
  -H "Authorization: Bearer tp_demo_key_local_only" | jq
```

### 3. Path A local MCP JSON-RPC tool calls

```bash
curl -s -X POST http://127.0.0.1:3000/api/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "estimate_model_cost",
      "arguments": {"model": "mock-fast", "inputTokens": 1000, "maxOutputTokens": 500}
    }
  }' | jq
```

### 4. Signed billing webhook (`plan.top_up`)

```bash
BODY='{"event_id":"evt_cli_1","type":"plan.top_up","account_id":"acct_demo","amount_minor":1000000}'
TS=$(date +%s)
SIG=$(node -e "
  const crypto = require('node:crypto');
  const sig = crypto.createHmac('sha256', 'whsec_local_dev_only_replace_in_prod')
    .update(process.argv[1] + '.' + process.argv[2]).digest('hex');
  console.log('t=' + process.argv[1] + ',v1=' + sig);
" "$TS" "$BODY")

curl -s -X POST http://127.0.0.1:3000/api/v1/billing/webhooks \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Signature: $SIG" \
  -d "$BODY" | jq
```

## Docker

In `NODE_ENV=production`, the server fails fast on startup unless `WEBHOOK_SECRET` is set to a non-default secret, and it never auto-seeds the default dev API key or accepts `X-Demo-Fault` headers.

```bash
docker build -t aiconnect-metered-gateway .

docker run --rm -p 3000:3000 \
  -e WEBHOOK_SECRET=whsec_replace_with_random_32_byte_secret \
  -e DEMO_API_KEY=tp_replace_with_strong_api_key \
  -v aiconnect_data:/data \
  aiconnect-metered-gateway
```

## Test Coverage

`npm test` runs 40 tests in under 1 second via `node:test`:

- `tests/ledger.test.ts` (10 tests): `BigInt` pricing, integer validation, `RESERVE`/`SETTLE`/`RELEASE` self-balancing ledger entries, overrun caps, zero-cost settle, zombie hold sweep, 20-way concurrent double-spend race, WAL disk durability, 80%/100% alerts with UTC month rollover, atomic idempotency, atomic webhooks.
- `tests/circuitBreaker.test.ts` (7 tests): `CLOSED`/`OPEN`/`HALF_OPEN` transitions, skipping `OPEN` provider to fallback, single-probe concurrency bound, recovery close/re-open, non-retryable client `400` preservation.
- `tests/idempotency.test.ts` (5 tests): replay with zero double-charge, key-order canonical hash, `409` conflict on mutated payload, `409` in-flight duplicate, timeout auto-release + clean retry.
- `tests/rateLimitAndCaps.test.ts` (4 tests): per-account `429` + `Retry-After`, per-IP `429` across accounts + `TRUST_PROXY=false` anti-spoofing, declared & chunked `413` body caps, `max_tokens` ceiling + production config fail-fast.
- `tests/webhooks.test.ts` (7 tests): valid HMAC top-up, `subscription.cancelled` blocking future requests (`403`), forged/malformed/non-hex signatures (`401`), stale & future-skewed timestamps (`401`), duplicate `event_id` (`200`), mutated `event_id` (`409`).
- `tests/mcpAndGateway.test.ts` (7 tests): MCP `initialize`/`notifications/initialized`/`tools/list`, live end-to-end verification using `@tensorpass/aiconnect/mcp`'s real `McpToolSource`, cross-account scoping, JSON-RPC errors, Path B timeout auto-release (`504`), failover & outage hold release (`503`), `/healthz` + account-scoped `/usage` + SDK CSP header + path-traversal blocking.

## Known Limitations & Production Path

- **Single-writer storage:** SQLite (`WAL` + `BEGIN IMMEDIATE`) is intentional for a zero-dependency local demo. Multi-instance deployments would swap `SqliteLedgerStore` for a Postgres implementation of `LedgerStore` using `BEGIN` + `SELECT ... FOR UPDATE`.
- **Single-instance rate limiter:** `MemoryRateLimiter` uses lazy write-time eviction with zero background timers. Multi-instance deployments would implement the 1-method `RateLimiter` interface on Redis Lua scripts.
- **External adapters:** `OpenAIProvider` and `GeminiProvider` in `src/providers/external.ts` are plain `fetch` wrappers left disabled by default to guarantee $0 cost and were not exercised against live paid endpoints.
- **Placeholder `siteKey`:** Local runs default `TENSORPASS_SITE_KEY` to `tp_demo_local_placeholder`; replace it with a real site key from `npx @tensorpass/aiconnect site-key <domain>` when deploying to a public domain.
