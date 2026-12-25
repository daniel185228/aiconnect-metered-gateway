import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AccountInactiveError,
  AccountNotFoundError,
  HoldAlreadyClosedError,
  HoldNotFoundError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  InsufficientCreditsError,
  ValidationError,
  WebhookConflictError,
} from '../errors.js';
import {
  assertSafeNonNegativeInt,
  assertSafePositiveInt,
} from '../gateway/pricing.js';
import {
  systemClock,
  type AccountRecord,
  type AccountStatus,
  type Clock,
  type HoldRecord,
  type HoldStatus,
  type LedgerEntry,
  type LedgerEntryType,
  type MinorUnits,
  type UsageAlert,
  type UsageAlertThreshold,
  type UsageSummary,
} from '../types.js';
import { applySchema } from './schema.js';
import type {
  ApplyWebhookEventInput,
  ApplyWebhookEventResult,
  ClaimIdempotencyAndReserveInput,
  ClaimIdempotencyAndReserveResult,
  EnsureAccountInput,
  LedgerStore,
  ReleaseAndAbortIdempotencyInput,
  ReleaseResult,
  ReserveInput,
  ReserveResult,
  SettleAndCompleteIdempotencyInput,
  SettleAndCompleteIdempotencyResult,
  SettleInput,
  SettleResult,
  TopUpResult,
} from './store.js';

interface AccountRow {
  id: string;
  plan_tier: string;
  status: AccountStatus;
  balance_minor: number;
  reserved_minor: number;
  monthly_allowance_minor: number;
  cycle_key: string;
  cycle_spent_minor: number;
  updated_at: number;
}

interface HoldRow {
  request_id: string;
  account_id: string;
  amount_minor: number;
  settled_minor: number;
  status: HoldStatus;
  reason: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

interface LedgerEntryRow {
  id: number;
  account_id: string;
  request_id: string | null;
  entry_type: LedgerEntryType;
  amount_minor: number;
  balance_after_minor: number;
  reserved_after_minor: number;
  metadata_json: string;
  created_at: number;
}

interface UsageAlertRow {
  id: number;
  account_id: string;
  cycle_key: string;
  threshold_pct: UsageAlertThreshold;
  spent_minor: number;
  allowance_minor: number;
  created_at: number;
}

interface IdempotencyRow {
  account_id: string;
  idempotency_key: string;
  request_hash: string;
  request_id: string;
  state: 'IN_PROGRESS' | 'COMPLETED';
  status_code: number | null;
  response_json: string | null;
  created_at: number;
  expires_at: number;
}

interface WebhookEventRow {
  event_id: string;
  payload_hash: string;
}

export interface SqliteLedgerStoreOptions {
  dbPath: string;
  clock?: Clock;
  onUsageAlert?: (alert: UsageAlert) => void;
}

function mapAccount(row: AccountRow): AccountRecord {
  return {
    id: row.id,
    planTier: row.plan_tier,
    status: row.status,
    balanceMinor: row.balance_minor,
    reservedMinor: row.reserved_minor,
    availableMinor: row.balance_minor - row.reserved_minor,
    monthlyAllowanceMinor: row.monthly_allowance_minor,
    cycleKey: row.cycle_key,
    cycleSpentMinor: row.cycle_spent_minor,
    updatedAt: row.updated_at,
  };
}

function mapHold(row: HoldRow): HoldRecord {
  return {
    requestId: row.request_id,
    accountId: row.account_id,
    amountMinor: row.amount_minor,
    settledMinor: row.settled_minor,
    status: row.status,
    reason: row.reason,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapLedgerEntry(row: LedgerEntryRow): LedgerEntry {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.metadata_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    accountId: row.account_id,
    requestId: row.request_id,
    entryType: row.entry_type,
    amountMinor: row.amount_minor,
    balanceAfterMinor: row.balance_after_minor,
    reservedAfterMinor: row.reserved_after_minor,
    metadata,
    createdAt: row.created_at,
  };
}

function mapUsageAlert(row: UsageAlertRow): UsageAlert {
  return {
    id: row.id,
    accountId: row.account_id,
    cycleKey: row.cycle_key,
    thresholdPct: row.threshold_pct,
    spentMinor: row.spent_minor,
    allowanceMinor: row.allowance_minor,
    createdAt: row.created_at,
  };
}

function computeUsagePct(spentMinor: number, allowanceMinor: number): number {
  const basisPoints = (BigInt(spentMinor) * 10_000n) / BigInt(allowanceMinor);
  const capped = basisPoints > 100_000n ? 100_000n : basisPoints;
  return Number(capped) / 100;
}

export class SqliteLedgerStore implements LedgerStore {
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  private readonly onUsageAlert?: (alert: UsageAlert) => void;
  private closed = false;

  constructor(options: SqliteLedgerStoreOptions) {
    if (options.dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(options.dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.clock = options.clock ?? systemClock;
    this.onUsageAlert = options.onUsageAlert;
    applySchema(this.db);
  }

  private withImmediateTx<T>(fn: () => T): T {
    let begun = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      begun = true;
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      if (begun) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure so original error propagates intact
        }
      }
      throw err;
    }
  }

  private emitAlertsSafely(alerts: readonly UsageAlert[]): void {
    if (!this.onUsageAlert) return;
    for (const alert of alerts) {
      try {
        this.onUsageAlert(alert);
      } catch {
        // Post-commit alert hooks must never fail an already-settled request
      }
    }
  }

  private getAccountRow(accountId: string): AccountRow | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(accountId) as AccountRow | undefined;
    return row ?? null;
  }

  private getAccountRowOrThrow(accountId: string): AccountRow {
    const row = this.getAccountRow(accountId);
    if (!row) {
      throw new AccountNotFoundError(accountId);
    }
    return row;
  }

  private getHoldRow(requestId: string): HoldRow | null {
    const row = this.db
      .prepare('SELECT * FROM holds WHERE request_id = ?')
      .get(requestId) as HoldRow | undefined;
    return row ?? null;
  }

  private insertLedgerEntryInTx(params: {
    accountId: string;
    requestId: string | null;
    entryType: LedgerEntryType;
    amountMinor: MinorUnits;
    balanceAfterMinor: MinorUnits;
    reservedAfterMinor: MinorUnits;
    metadata?: Record<string, unknown>;
    createdAt: number;
  }): LedgerEntry {
    const metadataJson = JSON.stringify(params.metadata ?? {});
    const res = this.db
      .prepare(
        `INSERT INTO ledger_entries (
          account_id, request_id, entry_type, amount_minor,
          balance_after_minor, reserved_after_minor, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.accountId,
        params.requestId,
        params.entryType,
        params.amountMinor,
        params.balanceAfterMinor,
        params.reservedAfterMinor,
        metadataJson,
        params.createdAt,
      );

    return {
      id: Number(res.lastInsertRowid),
      accountId: params.accountId,
      requestId: params.requestId,
      entryType: params.entryType,
      amountMinor: params.amountMinor,
      balanceAfterMinor: params.balanceAfterMinor,
      reservedAfterMinor: params.reservedAfterMinor,
      metadata: params.metadata ?? {},
      createdAt: params.createdAt,
    };
  }

  private topUpInTx(
    accountId: string,
    amountMinor: MinorUnits,
    refId: string,
    nowMs: number,
    metadata?: Record<string, unknown>,
  ): TopUpResult {
    assertSafePositiveInt(amountMinor, 'amountMinor');
    if (!refId || refId.trim().length === 0) {
      throw new ValidationError('refId must be a non-empty string');
    }

    const account = this.getAccountRowOrThrow(accountId);
    const newBalance = account.balance_minor + amountMinor;
    if (!Number.isSafeInteger(newBalance)) {
      throw new ValidationError('Balance would exceed safe integer bounds');
    }

    this.db
      .prepare(
        'UPDATE accounts SET balance_minor = ?, updated_at = ? WHERE id = ?',
      )
      .run(newBalance, nowMs, accountId);

    const entry = this.insertLedgerEntryInTx({
      accountId,
      requestId: refId,
      entryType: 'TOP_UP',
      amountMinor,
      balanceAfterMinor: newBalance,
      reservedAfterMinor: account.reserved_minor,
      metadata,
      createdAt: nowMs,
    });

    const updated = this.getAccountRowOrThrow(accountId);
    return { account: mapAccount(updated), entry };
  }

  private reserveInTx(input: ReserveInput, nowMs: number): ReserveResult {
    if (!input.requestId || input.requestId.trim().length === 0) {
      throw new ValidationError('requestId must be a non-empty string');
    }
    assertSafePositiveInt(input.maxCostMinor, 'maxCostMinor');
    assertSafePositiveInt(input.ttlMs, 'ttlMs');

    const account = this.getAccountRowOrThrow(input.accountId);
    if (account.status !== 'active') {
      throw new AccountInactiveError(account.id, account.status);
    }

    const available = account.balance_minor - account.reserved_minor;
    if (available < input.maxCostMinor) {
      throw new InsufficientCreditsError(available, input.maxCostMinor);
    }

    const existingHold = this.getHoldRow(input.requestId);
    if (existingHold) {
      throw new ValidationError(`Hold already exists for requestId ${input.requestId}`);
    }

    const newReserved = account.reserved_minor + input.maxCostMinor;
    const expiresAt = nowMs + input.ttlMs;

    this.db
      .prepare(
        `INSERT INTO holds (
          request_id, account_id, amount_minor, settled_minor, status,
          reason, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, 0, 'OPEN', NULL, ?, ?, ?)`,
      )
      .run(
        input.requestId,
        input.accountId,
        input.maxCostMinor,
        expiresAt,
        nowMs,
        nowMs,
      );

    this.db
      .prepare(
        'UPDATE accounts SET reserved_minor = ?, updated_at = ? WHERE id = ?',
      )
      .run(newReserved, nowMs, input.accountId);

    this.insertLedgerEntryInTx({
      accountId: input.accountId,
      requestId: input.requestId,
      entryType: 'RESERVE',
      amountMinor: input.maxCostMinor,
      balanceAfterMinor: account.balance_minor,
      reservedAfterMinor: newReserved,
      metadata: input.metadata,
      createdAt: nowMs,
    });

    const updatedAccount = this.getAccountRowOrThrow(input.accountId);
    const hold = this.getHoldRow(input.requestId)!;
    return {
      hold: mapHold(hold),
      account: mapAccount(updatedAccount),
    };
  }

  private settleInTx(
    input: SettleInput,
    nowMs: number,
    currentCycleKey: string,
  ): SettleResult {
    assertSafeNonNegativeInt(input.actualCostMinor, 'actualCostMinor');

    const hold = this.getHoldRow(input.requestId);
    if (!hold) {
      throw new HoldNotFoundError(input.requestId);
    }
    if (hold.status !== 'OPEN') {
      throw new HoldAlreadyClosedError(hold.request_id, hold.status);
    }

    const account = this.getAccountRowOrThrow(hold.account_id);

    // Handle UTC month rollover cleanly before accumulating spend.
    const rollover = currentCycleKey > account.cycle_key;
    const effectiveCycleKey = rollover ? currentCycleKey : account.cycle_key;
    const baseCycleSpent = rollover ? 0 : account.cycle_spent_minor;

    // Protect concurrent in-flight holds by capping debit strictly at held amount.
    const settledMinor = Math.min(input.actualCostMinor, hold.amount_minor);
    const overrunMinor = Math.max(0, input.actualCostMinor - hold.amount_minor);
    const releasedMinor = hold.amount_minor - settledMinor;

    const holdUpdate = this.db
      .prepare(
        `UPDATE holds
         SET status = 'SETTLED', settled_minor = ?, updated_at = ?
         WHERE request_id = ? AND status = 'OPEN'`,
      )
      .run(settledMinor, nowMs, hold.request_id);

    if (Number(holdUpdate.changes) !== 1) {
      throw new HoldAlreadyClosedError(hold.request_id, hold.status);
    }

    const newBalance = account.balance_minor - settledMinor;
    const newReserved = account.reserved_minor - hold.amount_minor;
    const newCycleSpent = baseCycleSpent + settledMinor;

    this.db
      .prepare(
        `UPDATE accounts
         SET balance_minor = ?, reserved_minor = ?, cycle_key = ?,
             cycle_spent_minor = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        newBalance,
        newReserved,
        effectiveCycleKey,
        newCycleSpent,
        nowMs,
        account.id,
      );

    const settleMetadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    if (overrunMinor > 0) {
      settleMetadata.overrunMinor = overrunMinor;
      settleMetadata.reportedActualCostMinor = input.actualCostMinor;
    }

    // Record SETTLE transition first (reserved reflects remaining unused hold before release)
    this.insertLedgerEntryInTx({
      accountId: account.id,
      requestId: hold.request_id,
      entryType: 'SETTLE',
      amountMinor: settledMinor,
      balanceAfterMinor: newBalance,
      reservedAfterMinor: account.reserved_minor - settledMinor,
      metadata: settleMetadata,
      createdAt: nowMs,
    });

    // Record unused hold release if actual cost was below the reservation
    if (releasedMinor > 0) {
      this.insertLedgerEntryInTx({
        accountId: account.id,
        requestId: hold.request_id,
        entryType: 'RELEASE',
        amountMinor: releasedMinor,
        balanceAfterMinor: newBalance,
        reservedAfterMinor: newReserved,
        metadata: { reason: 'unused_hold_released' },
        createdAt: nowMs,
      });
    }

    // Evaluate 80% and 100% monthly allowance thresholds in pure BigInt arithmetic.
    const alertsTriggered: UsageAlert[] = [];
    for (const threshold of [80, 100] as const) {
      const crossed =
        BigInt(newCycleSpent) * 100n >=
        BigInt(account.monthly_allowance_minor) * BigInt(threshold);
      if (crossed) {
        const alertRes = this.db
          .prepare(
            `INSERT OR IGNORE INTO usage_alerts (
              account_id, cycle_key, threshold_pct, spent_minor, allowance_minor, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            account.id,
            effectiveCycleKey,
            threshold,
            newCycleSpent,
            account.monthly_allowance_minor,
            nowMs,
          );
        if (Number(alertRes.changes) === 1) {
          alertsTriggered.push({
            id: Number(alertRes.lastInsertRowid),
            accountId: account.id,
            cycleKey: effectiveCycleKey,
            thresholdPct: threshold,
            spentMinor: newCycleSpent,
            allowanceMinor: account.monthly_allowance_minor,
            createdAt: nowMs,
          });
        }
      }
    }

    const updatedAccount = this.getAccountRowOrThrow(account.id);
    const updatedHold = this.getHoldRow(hold.request_id)!;

    return {
      hold: mapHold(updatedHold),
      account: mapAccount(updatedAccount),
      settledMinor,
      releasedMinor,
      overrunMinor,
      alertsTriggered,
    };
  }

  private releaseInTx(
    requestId: string,
    reason: string,
    nowMs: number,
  ): ReleaseResult {
    const hold = this.getHoldRow(requestId);
    if (!hold) {
      throw new HoldNotFoundError(requestId);
    }

    if (hold.status === 'RELEASED') {
      const account = this.getAccountRowOrThrow(hold.account_id);
      return {
        hold: mapHold(hold),
        account: mapAccount(account),
        alreadyReleased: true,
      };
    }

    if (hold.status === 'SETTLED') {
      throw new HoldAlreadyClosedError(hold.request_id, hold.status);
    }

    const account = this.getAccountRowOrThrow(hold.account_id);
    const holdUpdate = this.db
      .prepare(
        `UPDATE holds
         SET status = 'RELEASED', reason = ?, updated_at = ?
         WHERE request_id = ? AND status = 'OPEN'`,
      )
      .run(reason, nowMs, hold.request_id);

    if (Number(holdUpdate.changes) !== 1) {
      throw new HoldAlreadyClosedError(hold.request_id, hold.status);
    }

    const newReserved = account.reserved_minor - hold.amount_minor;
    this.db
      .prepare(
        'UPDATE accounts SET reserved_minor = ?, updated_at = ? WHERE id = ?',
      )
      .run(newReserved, nowMs, account.id);

    this.insertLedgerEntryInTx({
      accountId: account.id,
      requestId: hold.request_id,
      entryType: 'RELEASE',
      amountMinor: hold.amount_minor,
      balanceAfterMinor: account.balance_minor,
      reservedAfterMinor: newReserved,
      metadata: { reason },
      createdAt: nowMs,
    });

    const updatedAccount = this.getAccountRowOrThrow(account.id);
    const updatedHold = this.getHoldRow(hold.request_id)!;

    return {
      hold: mapHold(updatedHold),
      account: mapAccount(updatedAccount),
      alreadyReleased: false,
    };
  }

  async ensureAccount(input: EnsureAccountInput): Promise<AccountRecord> {
    if (!input.id || input.id.trim().length === 0) {
      throw new ValidationError('Account id must be a non-empty string');
    }
    const initialBalance = input.initialBalanceMinor ?? 0;
    assertSafeNonNegativeInt(initialBalance, 'initialBalanceMinor');
    assertSafePositiveInt(input.monthlyAllowanceMinor, 'monthlyAllowanceMinor');

    return this.withImmediateTx(() => {
      const existing = this.getAccountRow(input.id);
      if (existing) {
        return mapAccount(existing);
      }

      const nowMs = this.clock.nowMs();
      const cycleKey = this.clock.cycleKey();
      const planTier = input.planTier ?? 'plan-standard';
      const status: AccountStatus = input.status ?? 'active';

      this.db
        .prepare(
          `INSERT INTO accounts (
            id, plan_tier, status, balance_minor, reserved_minor,
            monthly_allowance_minor, cycle_key, cycle_spent_minor, updated_at
          ) VALUES (?, ?, ?, ?, 0, ?, ?, 0, ?)`,
        )
        .run(
          input.id,
          planTier,
          status,
          initialBalance,
          input.monthlyAllowanceMinor,
          cycleKey,
          nowMs,
        );

      if (initialBalance > 0) {
        this.insertLedgerEntryInTx({
          accountId: input.id,
          requestId: `seed:${input.id}`,
          entryType: 'TOP_UP',
          amountMinor: initialBalance,
          balanceAfterMinor: initialBalance,
          reservedAfterMinor: 0,
          metadata: { source: 'account_init' },
          createdAt: nowMs,
        });
      }

      return mapAccount(this.getAccountRowOrThrow(input.id));
    });
  }

  async getAccount(accountId: string): Promise<AccountRecord | null> {
    const row = this.getAccountRow(accountId);
    return row ? mapAccount(row) : null;
  }

  async getUsageSummary(accountId: string): Promise<UsageSummary> {
    const row = this.getAccountRowOrThrow(accountId);
    const currentCycleKey = this.clock.cycleKey();
    const rollover = currentCycleKey > row.cycle_key;
    const effectiveCycleKey = rollover ? currentCycleKey : row.cycle_key;
    const effectiveCycleSpentMinor = rollover ? 0 : row.cycle_spent_minor;

    const alertRows = this.db
      .prepare(
        `SELECT * FROM usage_alerts
         WHERE account_id = ? AND cycle_key = ?
         ORDER BY threshold_pct ASC`,
      )
      .all(accountId, effectiveCycleKey) as unknown as UsageAlertRow[];

    return {
      account: mapAccount(row),
      effectiveCycleKey,
      effectiveCycleSpentMinor,
      usagePct: computeUsagePct(
        effectiveCycleSpentMinor,
        row.monthly_allowance_minor,
      ),
      alerts: alertRows.map(mapUsageAlert),
    };
  }

  async listLedgerEntries(
    accountId: string,
    limit = 50,
  ): Promise<LedgerEntry[]> {
    assertSafePositiveInt(limit, 'limit');
    const bounded = Math.min(limit, 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM ledger_entries
         WHERE account_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(accountId, bounded) as unknown as LedgerEntryRow[];
    return rows.map(mapLedgerEntry);
  }

  async topUp(
    accountId: string,
    amountMinor: MinorUnits,
    refId: string,
    metadata?: Record<string, unknown>,
  ): Promise<TopUpResult> {
    const nowMs = this.clock.nowMs();
    return this.withImmediateTx(() =>
      this.topUpInTx(accountId, amountMinor, refId, nowMs, metadata),
    );
  }

  async reserve(input: ReserveInput): Promise<ReserveResult> {
    const nowMs = this.clock.nowMs();
    return this.withImmediateTx(() => this.reserveInTx(input, nowMs));
  }

  async settle(input: SettleInput): Promise<SettleResult> {
    const nowMs = this.clock.nowMs();
    const currentCycleKey = this.clock.cycleKey();
    const result = this.withImmediateTx(() =>
      this.settleInTx(input, nowMs, currentCycleKey),
    );
    this.emitAlertsSafely(result.alertsTriggered);
    return result;
  }

  async release(requestId: string, reason: string): Promise<ReleaseResult> {
    const nowMs = this.clock.nowMs();
    return this.withImmediateTx(() =>
      this.releaseInTx(requestId, reason, nowMs),
    );
  }

  async sweepExpiredHolds(nowMs?: number): Promise<number> {
    const effectiveNow = nowMs ?? this.clock.nowMs();
    return this.withImmediateTx(() => {
      const expired = this.db
        .prepare(
          `SELECT request_id FROM holds
           WHERE status = 'OPEN' AND expires_at <= ?`,
        )
        .all(effectiveNow) as unknown as Array<{ request_id: string }>;

      let releasedCount = 0;
      for (const row of expired) {
        const res = this.releaseInTx(row.request_id, 'hold_expired', effectiveNow);
        if (!res.alreadyReleased) {
          releasedCount += 1;
        }
      }

      this.db
        .prepare(
          `DELETE FROM idempotency_keys
           WHERE state = 'IN_PROGRESS' AND expires_at <= ?`,
        )
        .run(effectiveNow);

      return releasedCount;
    });
  }

  async claimIdempotencyAndReserve(
    input: ClaimIdempotencyAndReserveInput,
  ): Promise<ClaimIdempotencyAndReserveResult> {
    assertSafePositiveInt(input.keyTtlMs, 'keyTtlMs');
    const nowMs = this.clock.nowMs();

    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM idempotency_keys
           WHERE account_id = ? AND idempotency_key = ?`,
        )
        .get(input.accountId, input.idempotencyKey) as IdempotencyRow | undefined;

      if (existing) {
        const isExpired = existing.expires_at <= nowMs;
        if (isExpired) {
          // Clean up stale lock and release any abandoned OPEN hold atomically.
          const oldHold = this.getHoldRow(existing.request_id);
          if (oldHold && oldHold.status === 'OPEN') {
            this.releaseInTx(existing.request_id, 'idempotency_expired', nowMs);
          }
          this.db
            .prepare(
              `DELETE FROM idempotency_keys
               WHERE account_id = ? AND idempotency_key = ?`,
            )
            .run(input.accountId, input.idempotencyKey);
        } else {
          if (existing.request_hash !== input.requestHash) {
            throw new IdempotencyConflictError();
          }
          if (existing.state === 'COMPLETED') {
            return {
              kind: 'replay',
              statusCode: existing.status_code ?? 200,
              responseBody: existing.response_json ?? '{}',
              requestId: existing.request_id,
            };
          }
          throw new IdempotencyInProgressError();
        }
      }

      // Reserve first: if credits are insufficient or account is inactive, no stale key is written.
      const reserved = this.reserveInTx(
        {
          accountId: input.accountId,
          requestId: input.requestId,
          maxCostMinor: input.maxCostMinor,
          ttlMs: input.holdTtlMs,
          metadata: input.metadata,
        },
        nowMs,
      );

      this.db
        .prepare(
          `INSERT INTO idempotency_keys (
            account_id, idempotency_key, request_hash, request_id,
            state, status_code, response_json, created_at, expires_at
          ) VALUES (?, ?, ?, ?, 'IN_PROGRESS', NULL, NULL, ?, ?)`,
        )
        .run(
          input.accountId,
          input.idempotencyKey,
          input.requestHash,
          input.requestId,
          nowMs,
          nowMs + input.keyTtlMs,
        );

      return {
        kind: 'reserved',
        hold: reserved.hold,
        account: reserved.account,
      };
    });
  }

  async settleAndCompleteIdempotency(
    input: SettleAndCompleteIdempotencyInput,
  ): Promise<SettleAndCompleteIdempotencyResult> {
    const nowMs = this.clock.nowMs();
    const currentCycleKey = this.clock.cycleKey();

    const outcome = this.withImmediateTx(() => {
      const settleResult = this.settleInTx(
        {
          requestId: input.requestId,
          actualCostMinor: input.actualCostMinor,
          metadata: input.metadata,
        },
        nowMs,
        currentCycleKey,
      );

      const { statusCode, responseBody } = input.buildResponse(settleResult);

      this.db
        .prepare(
          `UPDATE idempotency_keys
           SET state = 'COMPLETED', status_code = ?, response_json = ?
           WHERE account_id = ? AND idempotency_key = ? AND request_id = ?`,
        )
        .run(
          statusCode,
          responseBody,
          input.accountId,
          input.idempotencyKey,
          input.requestId,
        );

      return { settleResult, statusCode, responseBody };
    });

    this.emitAlertsSafely(outcome.settleResult.alertsTriggered);
    return outcome;
  }

  async releaseAndAbortIdempotency(
    input: ReleaseAndAbortIdempotencyInput,
  ): Promise<ReleaseResult> {
    const nowMs = this.clock.nowMs();
    return this.withImmediateTx(() => {
      const releaseResult = this.releaseInTx(input.requestId, input.reason, nowMs);
      this.db
        .prepare(
          `DELETE FROM idempotency_keys
           WHERE account_id = ? AND idempotency_key = ? AND request_id = ? AND state = 'IN_PROGRESS'`,
        )
        .run(input.accountId, input.idempotencyKey, input.requestId);
      return releaseResult;
    });
  }

  async applyWebhookEvent(
    input: ApplyWebhookEventInput,
  ): Promise<ApplyWebhookEventResult> {
    if (!input.eventId || input.eventId.trim().length === 0) {
      throw new ValidationError('Webhook eventId must be a non-empty string');
    }
    const nowMs = this.clock.nowMs();

    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare(
          'SELECT event_id, payload_hash FROM webhook_events WHERE event_id = ?',
        )
        .get(input.eventId) as WebhookEventRow | undefined;

      if (existing) {
        if (existing.payload_hash !== input.payloadHash) {
          throw new WebhookConflictError(input.eventId);
        }
        const acct = this.getAccountRow(input.action.accountId);
        return {
          status: 'duplicate',
          account: acct ? mapAccount(acct) : null,
        };
      }

      // Validate action parameters before inserting into webhook_events.
      let updatedAccount: AccountRecord;
      const action = input.action;

      if (action.type === 'plan.top_up') {
        assertSafePositiveInt(action.amountMinor, 'amountMinor');
        const res = this.topUpInTx(
          action.accountId,
          action.amountMinor,
          `webhook:${input.eventId}`,
          nowMs,
          { provider: input.provider, eventType: action.type },
        );
        if (action.planTier) {
          this.db
            .prepare(
              'UPDATE accounts SET plan_tier = ?, status = ?, updated_at = ? WHERE id = ?',
            )
            .run(action.planTier, 'active', nowMs, action.accountId);
          updatedAccount = mapAccount(this.getAccountRowOrThrow(action.accountId));
        } else {
          updatedAccount = res.account;
        }
      } else if (action.type === 'plan.allowance_updated') {
        assertSafePositiveInt(
          action.monthlyAllowanceMinor,
          'monthlyAllowanceMinor',
        );
        this.getAccountRowOrThrow(action.accountId);
        if (action.planTier) {
          this.db
            .prepare(
              'UPDATE accounts SET monthly_allowance_minor = ?, plan_tier = ?, updated_at = ? WHERE id = ?',
            )
            .run(
              action.monthlyAllowanceMinor,
              action.planTier,
              nowMs,
              action.accountId,
            );
        } else {
          this.db
            .prepare(
              'UPDATE accounts SET monthly_allowance_minor = ?, updated_at = ? WHERE id = ?',
            )
            .run(action.monthlyAllowanceMinor, nowMs, action.accountId);
        }
        updatedAccount = mapAccount(this.getAccountRowOrThrow(action.accountId));
      } else {
        this.getAccountRowOrThrow(action.accountId);
        this.db
          .prepare('UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?')
          .run('cancelled', nowMs, action.accountId);
        updatedAccount = mapAccount(this.getAccountRowOrThrow(action.accountId));
      }

      this.db
        .prepare(
          `INSERT INTO webhook_events (event_id, provider, event_type, payload_hash, received_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          input.eventId,
          input.provider,
          action.type,
          input.payloadHash,
          nowMs,
        );

      return {
        status: 'applied',
        account: updatedAccount,
      };
    });
  }

  async ping(): Promise<boolean> {
    if (this.closed) return false;
    const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
