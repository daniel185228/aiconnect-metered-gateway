export const DEV_WEBHOOK_SECRET = 'whsec_local_dev_only_replace_in_prod';
export const DEV_DEMO_API_KEY = 'tp_demo_key_local_only';

export interface AppConfig {
  nodeEnv: string;
  isProduction: boolean;
  host: string;
  port: number;
  trustProxy: boolean;
  dbPath: string;
  siteKey: string;
  demoAccountId: string;
  demoApiKey: string;
  demoInitialBalanceMinor: number;
  demoMonthlyAllowanceMinor: number;
  webhookSecret: string;
  webhookToleranceSeconds: number;
  bodyLimitBytes: number;
  maxTokensCap: number;
  maxMessagesCount: number;
  maxMessageChars: number;
  attemptTimeoutMs: number;
  totalRouterTimeoutMs: number;
  holdTtlMs: number;
  idempotencyTtlMs: number;
  rateLimitAccountPerMin: number;
  rateLimitIpPerMin: number;
  openaiApiKey?: string;
  geminiApiKey?: string;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid environment variable ${name}: expected positive integer`);
  }
  return parsed;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error('Invalid environment variable PORT: expected integer 0..65535');
  }
  return parsed;
}

/**
 * Loads configuration strictly from process.env (never reads .env* files from disk).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  const isProduction = nodeEnv === 'production';

  const webhookSecret = env.WEBHOOK_SECRET?.trim() || (isProduction ? '' : DEV_WEBHOOK_SECRET);
  if (isProduction && (!webhookSecret || webhookSecret === DEV_WEBHOOK_SECRET)) {
    throw new Error(
      'WEBHOOK_SECRET must be set to a non-default secret when NODE_ENV=production',
    );
  }

  const demoApiKey = env.DEMO_API_KEY?.trim() || (isProduction ? '' : DEV_DEMO_API_KEY);
  const attemptTimeoutMs = parsePositiveInt(
    env.REQUEST_TIMEOUT_MS,
    2_500,
    'REQUEST_TIMEOUT_MS',
  );
  const totalRouterTimeoutMs = Math.max(attemptTimeoutMs * 2, 5_000);
  // Hold TTL must comfortably exceed total router budget so active calls abort before expiry.
  const holdTtlMs = Math.max(30_000, totalRouterTimeoutMs * 2);

  return {
    nodeEnv,
    isProduction,
    host: env.HOST?.trim() || '127.0.0.1',
    port: parsePort(env.PORT, 3000),
    trustProxy: env.TRUST_PROXY?.trim().toLowerCase() === 'true',
    dbPath: env.DB_PATH?.trim() || './data/gateway.sqlite',
    siteKey: env.TENSORPASS_SITE_KEY?.trim() || 'tp_demo_local_placeholder',
    demoAccountId: env.DEMO_ACCOUNT_ID?.trim() || 'acct_demo',
    demoApiKey,
    demoInitialBalanceMinor: parsePositiveInt(
      env.DEMO_INITIAL_BALANCE_MINOR,
      5_000_000,
      'DEMO_INITIAL_BALANCE_MINOR',
    ),
    demoMonthlyAllowanceMinor: parsePositiveInt(
      env.DEMO_MONTHLY_ALLOWANCE_MINOR,
      5_000_000,
      'DEMO_MONTHLY_ALLOWANCE_MINOR',
    ),
    webhookSecret,
    webhookToleranceSeconds: parsePositiveInt(
      env.WEBHOOK_TOLERANCE_SECONDS,
      300,
      'WEBHOOK_TOLERANCE_SECONDS',
    ),
    bodyLimitBytes: parsePositiveInt(
      env.BODY_LIMIT_BYTES,
      65_536,
      'BODY_LIMIT_BYTES',
    ),
    maxTokensCap: parsePositiveInt(env.MAX_TOKENS_CAP, 2048, 'MAX_TOKENS_CAP'),
    maxMessagesCount: parsePositiveInt(env.MAX_MESSAGES_COUNT, 32, 'MAX_MESSAGES_COUNT'),
    maxMessageChars: parsePositiveInt(env.MAX_MESSAGE_CHARS, 8192, 'MAX_MESSAGE_CHARS'),
    attemptTimeoutMs,
    totalRouterTimeoutMs,
    holdTtlMs,
    idempotencyTtlMs: 24 * 60 * 60 * 1000,
    rateLimitAccountPerMin: parsePositiveInt(
      env.RATE_LIMIT_ACCOUNT_PER_MIN,
      30,
      'RATE_LIMIT_ACCOUNT_PER_MIN',
    ),
    rateLimitIpPerMin: parsePositiveInt(
      env.RATE_LIMIT_IP_PER_MIN,
      60,
      'RATE_LIMIT_IP_PER_MIN',
    ),
    openaiApiKey: env.OPENAI_API_KEY?.trim() || undefined,
    geminiApiKey: env.GEMINI_API_KEY?.trim() || undefined,
  };
}
