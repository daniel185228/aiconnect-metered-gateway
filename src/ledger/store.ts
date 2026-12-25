import type {
  AccountRecord,
  AccountStatus,
  HoldRecord,
  LedgerEntry,
  MinorUnits,
  UsageAlert,
  UsageSummary,
} from '../types.js';

export interface EnsureAccountInput {
  id: string;
  planTier?: string;
  status?: AccountStatus;
  initialBalanceMinor?: MinorUnits;
  monthlyAllowanceMinor: MinorUnits;
}

export interface TopUpResult {
  account: AccountRecord;
  entry: LedgerEntry;
}

export interface ReserveInput {
  accountId: string;
  requestId: string;
  maxCostMinor: MinorUnits;
  ttlMs: number;
  metadata?: Record<string, unknown>;
}

export interface ReserveResult {
  hold: HoldRecord;
  account: AccountRecord;
}

export interface SettleInput {
  requestId: string;
  actualCostMinor: MinorUnits;
  metadata?: Record<string, unknown>;
}

export interface SettleResult {
  hold: HoldRecord;
  account: AccountRecord;
  settledMinor: MinorUnits;
  releasedMinor: MinorUnits;
  overrunMinor: MinorUnits;
  alertsTriggered: UsageAlert[];
}

export interface ReleaseResult {
  hold: HoldRecord;
  account: AccountRecord;
  alreadyReleased: boolean;
}

export interface ClaimIdempotencyAndReserveInput {
  accountId: string;
  idempotencyKey: string;
  requestHash: string;
  requestId: string;
  maxCostMinor: MinorUnits;
  holdTtlMs: number;
  keyTtlMs: number;
  metadata?: Record<string, unknown>;
}

export type ClaimIdempotencyAndReserveResult =
  | {
      kind: 'replay';
      statusCode: number;
      responseBody: string;
      requestId: string;
    }
  | {
      kind: 'reserved';
      hold: HoldRecord;
      account: AccountRecord;
    };

export interface SettleAndCompleteIdempotencyInput {
  accountId: string;
  idempotencyKey: string;
  requestId: string;
  actualCostMinor: MinorUnits;
  metadata?: Record<string, unknown>;
  buildResponse: (settleResult: SettleResult) => {
    statusCode: number;
    responseBody: string;
  };
}

export interface SettleAndCompleteIdempotencyResult {
  settleResult: SettleResult;
  statusCode: number;
  responseBody: string;
}

export interface ReleaseAndAbortIdempotencyInput {
  accountId: string;
  idempotencyKey: string;
  requestId: string;
  reason: string;
}

export type WebhookAction =
  | {
      type: 'plan.top_up';
      accountId: string;
      amountMinor: MinorUnits;
      planTier?: string;
    }
  | {
      type: 'plan.allowance_updated';
      accountId: string;
      monthlyAllowanceMinor: MinorUnits;
      planTier?: string;
    }
  | {
      type: 'subscription.cancelled';
      accountId: string;
    };

export interface ApplyWebhookEventInput {
  eventId: string;
  provider: string;
  payloadHash: string;
  action: WebhookAction;
}

export interface ApplyWebhookEventResult {
  status: 'applied' | 'duplicate';
  account: AccountRecord | null;
}

/**
 * Storage-agnostic async ledger boundary.
 * SqliteLedgerStore implements this via BEGIN IMMEDIATE; a Postgres adapter
 * drops in cleanly using BEGIN + SELECT ... FOR UPDATE without changing callers.
 */
export interface LedgerStore {
  ensureAccount(input: EnsureAccountInput): Promise<AccountRecord>;
  getAccount(accountId: string): Promise<AccountRecord | null>;
  getUsageSummary(accountId: string): Promise<UsageSummary>;
  listLedgerEntries(accountId: string, limit?: number): Promise<LedgerEntry[]>;

  topUp(
    accountId: string,
    amountMinor: MinorUnits,
    refId: string,
    metadata?: Record<string, unknown>,
  ): Promise<TopUpResult>;

  reserve(input: ReserveInput): Promise<ReserveResult>;
  settle(input: SettleInput): Promise<SettleResult>;
  release(requestId: string, reason: string): Promise<ReleaseResult>;
  sweepExpiredHolds(nowMs?: number): Promise<number>;

  claimIdempotencyAndReserve(
    input: ClaimIdempotencyAndReserveInput,
  ): Promise<ClaimIdempotencyAndReserveResult>;

  settleAndCompleteIdempotency(
    input: SettleAndCompleteIdempotencyInput,
  ): Promise<SettleAndCompleteIdempotencyResult>;

  releaseAndAbortIdempotency(
    input: ReleaseAndAbortIdempotencyInput,
  ): Promise<ReleaseResult>;

  applyWebhookEvent(input: ApplyWebhookEventInput): Promise<ApplyWebhookEventResult>;

  ping(): Promise<boolean>;
  close(): Promise<void>;
}
