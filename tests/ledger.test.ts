import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AccountInactiveError,
  HoldAlreadyClosedError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  InsufficientCreditsError,
  ValidationError,
  WebhookConflictError,
} from '../src/errors.js';
import {
  calculateCostMinor,
  estimateInputTokens,
  estimateMaxCostMinor,
} from '../src/gateway/pricing.js';
import { SqliteLedgerStore } from '../src/ledger/sqliteStore.js';
import { formatCycleKey, type Clock, type UsageAlert } from '../src/types.js';

class FakeClock implements Clock {
  private currentMs: number;

  constructor(isoDate: string) {
    this.currentMs = Date.parse(isoDate);
  }

  nowMs(): number {
    return this.currentMs;
  }

  cycleKey(): string {
    return formatCycleKey(this.currentMs);
  }

  advanceMs(delta: number): void {
    this.currentMs += delta;
  }

  setIso(isoDate: string): void {
    this.currentMs = Date.parse(isoDate);
  }
}

describe('Micro-USD Pricing (BigInt integer math)', () => {
  it('computes exact ceiling micro-USD without floats or overflow', () => {
    assert.equal(calculateCostMinor('mock-fast', 0, 0), 0);
    // 1 input token at 150_000 micro-USD per 1M -> ceil(0.15) = 1
    assert.equal(calculateCostMinor('mock-fast', 1, 0), 1);
    // 1_000_000 input + 1_000_000 output = 150_000 + 600_000 = 750_000
    assert.equal(calculateCostMinor('mock-fast', 1_000_000, 1_000_000), 750_000);
    // Large token count (100M tokens) stays exact via BigInt intermediate
    assert.equal(
      calculateCostMinor('mock-fast', 100_000_000, 100_000_000),
      75_000_000,
    );

    const est = estimateMaxCostMinor(
      'mock-fast',
      [{ role: 'user', content: 'Hello TensorPass!' }],
      256,
    );
    assert.ok(est.estimatedInputTokens >= estimateInputTokens([{ role: 'user', content: 'Hello TensorPass!' }]));
    assert.ok(Number.isSafeInteger(est.maxCostMinor) && est.maxCostMinor >= 1);

    assert.throws(
      () => calculateCostMinor('mock-fast', 1.5, 0),
      ValidationError,
    );
    assert.throws(
      () => calculateCostMinor('mock-fast', -1, 0),
      ValidationError,
    );
    assert.throws(
      () => calculateCostMinor('nonexistent-model', 10, 10),
      ValidationError,
    );
  });
});

describe('SqliteLedgerStore ACID 2-Phase Metering', () => {
  it('enforces safe integer minor units on top-up and rejects invalid values', async () => {
    const store = new SqliteLedgerStore({
      dbPath: ':memory:',
      clock: new FakeClock('2026-12-10T00:00:00Z'),
    });
    try {
      const acct = await store.ensureAccount({
        id: 'acct_1',
        initialBalanceMinor: 1_000,
        monthlyAllowanceMinor: 10_000,
      });
      assert.equal(acct.balanceMinor, 1_000);
      assert.equal(acct.availableMinor, 1_000);

      const topUp = await store.topUp('acct_1', 2_500, 'topup_1');
      assert.equal(topUp.account.balanceMinor, 3_500);
      assert.equal(topUp.entry.entryType, 'TOP_UP');
      assert.equal(topUp.entry.amountMinor, 2_500);

      await assert.rejects(
        () => store.topUp('acct_1', 0, 'bad_0'),
        ValidationError,
      );
      await assert.rejects(
        () => store.topUp('acct_1', -50, 'bad_neg'),
        ValidationError,
      );
      await assert.rejects(
        () => store.topUp('acct_1', 12.34, 'bad_float'),
        ValidationError,
      );
    } finally {
      await store.close();
    }
  });

  it('executes RESERVE -> SETTLE + unused RELEASE with self-balancing ledger entries', async () => {
    const store = new SqliteLedgerStore({
      dbPath: ':memory:',
      clock: new FakeClock('2026-12-10T00:00:00Z'),
    });
    try {
      await store.ensureAccount({
        id: 'acct_1',
        initialBalanceMinor: 1_000,
        monthlyAllowanceMinor: 10_000,
      });

      const reserved = await store.reserve({
        accountId: 'acct_1',
        requestId: 'req_1',
        maxCostMinor: 400,
        ttlMs: 30_000,
      });
      assert.equal(reserved.account.balanceMinor, 1_000);
      assert.equal(reserved.account.reservedMinor, 400);
      assert.equal(reserved.account.availableMinor, 600);

      const settled = await store.settle({
        requestId: 'req_1',
        actualCostMinor: 150,
      });
      assert.equal(settled.settledMinor, 150);
      assert.equal(settled.releasedMinor, 250);
      assert.equal(settled.overrunMinor, 0);
      assert.equal(settled.account.balanceMinor, 850);
      assert.equal(settled.account.reservedMinor, 0);
      assert.equal(settled.account.availableMinor, 850);

      // Verify chronological ledger transitions match row by row
      const entries = (await store.listLedgerEntries('acct_1')).reverse();
      assert.deepEqual(
        entries.map((e) => [
          e.entryType,
          e.amountMinor,
          e.balanceAfterMinor,
          e.reservedAfterMinor,
        ]),
        [
          ['TOP_UP', 1_000, 1_000, 0],
          ['RESERVE', 400, 1_000, 400],
          ['SETTLE', 150, 850, 250],
          ['RELEASE', 250, 850, 0],
        ],
      );
    } finally {
      await store.close();
    }
  });

  it('caps settlement overrun at held amount and supports zero-cost settlements', async () => {
    const store = new SqliteLedgerStore({
      dbPath: ':memory:',
      clock: new FakeClock('2026-12-10T00:00:00Z'),
    });
    try {
      await store.ensureAccount({
        id: 'acct_1',
        initialBalanceMinor: 500,
        monthlyAllowanceMinor: 10_000,
      });

      // Two concurrent holds consume all 500
      await store.reserve({
        accountId: 'acct_1',
        requestId: 'req_overrun',
        maxCostMinor: 200,
        ttlMs: 30_000,
      });
      await store.reserve({
        accountId: 'acct_1',
        requestId: 'req_other',
        maxCostMinor: 300,
        ttlMs: 30_000,
      });

      // First hold reports 350 actual (> 200 held): must cap at 200 and not steal from req_other
      const over = await store.settle({
        requestId: 'req_overrun',
        actualCostMinor: 350,
      });
      assert.equal(over.settledMinor, 200);
      assert.equal(over.overrunMinor, 150);
      assert.equal(over.releasedMinor, 0);
      assert.equal(over.account.balanceMinor, 300);
      assert.equal(over.account.reservedMinor, 300);
      assert.equal(over.account.availableMinor, 0);

      // Second hold settles for 0 actual cost cleanly
      const zero = await store.settle({
        requestId: 'req_other',
        actualCostMinor: 0,
      });
      assert.equal(zero.settledMinor, 0);
      assert.equal(zero.releasedMinor, 300);
      assert.equal(zero.account.balanceMinor, 300);
      assert.equal(zero.account.reservedMinor, 0);
    } finally {
      await store.close();
    }
  });

  it('makes release idempotent and blocks zombie settle after expiry sweep', async () => {
    const clock = new FakeClock('2026-12-10T00:00:00Z');
    const store = new SqliteLedgerStore({ dbPath: ':memory:', clock });
    try {
      await store.ensureAccount({
        id: 'acct_1',
        initialBalanceMinor: 1_000,
        monthlyAllowanceMinor: 10_000,
      });

      await store.reserve({
        accountId: 'acct_1',
        requestId: 'req_timeout',
        maxCostMinor: 400,
        ttlMs: 10_000,
      });

      const rel1 = await store.release('req_timeout', 'upstream_timeout');
      assert.equal(rel1.alreadyReleased, false);
      assert.equal(rel1.account.reservedMinor, 0);

      // Second release is an idempotent no-op
      const rel2 = await store.release('req_timeout', 'duplicate_release');
      assert.equal(rel2.alreadyReleased, true);
      assert.equal(rel2.account.reservedMinor, 0);

      // Expired hold swept, then zombie settle rejected cleanly without corrupting balances
      await store.reserve({
        accountId: 'acct_1',
        requestId: 'req_zombie',
        maxCostMinor: 300,
        ttlMs: 5_000,
      });
      clock.advanceMs(6_000);
      const swept = await store.sweepExpiredHolds();
      assert.equal(swept, 1);

      await assert.rejects(
        () => store.settle({ requestId: 'req_zombie', actualCostMinor: 100 }),
        HoldAlreadyClosedError,
      );

      const acct = await store.getAccount('acct_1');
      assert.equal(acct?.balanceMinor, 1_000);
      assert.equal(acct?.reservedMinor, 0);

      // Releasing an already SETTLED hold must also fail
      await store.reserve({
        accountId: 'acct_1',
        requestId: 'req_done',
        maxCostMinor: 100,
        ttlMs: 10_000,
      });
      await store.settle({ requestId: 'req_done', actualCostMinor: 50 });
      await assert.rejects(
        () => store.release('req_done', 'late_cancel'),
        HoldAlreadyClosedError,
      );
    } finally {
      await store.close();
    }
  });

  it('prevents double-spend across 20 concurrent in-flight requests and preserves credits', async () => {
    const store = new SqliteLedgerStore({
      dbPath: ':memory:',
      clock: new FakeClock('2026-12-10T00:00:00Z'),
    });
    try {
      const initialBalance = 1_000;
      const holdAmount = 250; // Exactly 4 holds fit in 1_000
      const settleAmount = 180;

      await store.ensureAccount({
        id: 'acct_race',
        initialBalanceMinor: initialBalance,
        monthlyAllowanceMinor: 10_000,
      });

      const runConcurrentRequest = async (i: number): Promise<'ok' | 'rejected'> => {
        const requestId = `req_race_${i}`;
        try {
          await store.reserve({
            accountId: 'acct_race',
            requestId,
            maxCostMinor: holdAmount,
            ttlMs: 30_000,
          });
        } catch (err) {
          if (err instanceof InsufficientCreditsError) {
            return 'rejected';
          }
          throw err;
        }

        // Simulate async upstream LLM inference overlap across all reserved requests
        await new Promise((r) => setTimeout(r, 15));
        await store.settle({ requestId, actualCostMinor: settleAmount });
        return 'ok';
      };

      const outcomes = await Promise.all(
        Array.from({ length: 20 }, (_, i) => runConcurrentRequest(i)),
      );

      const succeeded = outcomes.filter((o) => o === 'ok').length;
      const rejected = outcomes.filter((o) => o === 'rejected').length;

      assert.equal(succeeded, 4);
      assert.equal(rejected, 16);

      const finalAcct = await store.getAccount('acct_race');
      assert.ok(finalAcct);
      assert.equal(finalAcct.reservedMinor, 0);
      assert.equal(finalAcct.balanceMinor, initialBalance - succeeded * settleAmount);
      assert.equal(finalAcct.cycleSpentMinor, succeeded * settleAmount);
    } finally {
      await store.close();
    }
  });

  it('persists WAL file-backed SQLite state cleanly across reopen', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aiconnect-ledger-'));
    const dbPath = path.join(dir, 'ledger.sqlite');
    const clock = new FakeClock('2026-12-10T00:00:00Z');
    try {
      const store1 = new SqliteLedgerStore({ dbPath, clock });
      await store1.ensureAccount({
        id: 'acct_disk',
        initialBalanceMinor: 5_000,
        monthlyAllowanceMinor: 10_000,
      });
      await store1.reserve({
        accountId: 'acct_disk',
        requestId: 'req_disk_1',
        maxCostMinor: 1_000,
        ttlMs: 30_000,
      });
      await store1.settle({ requestId: 'req_disk_1', actualCostMinor: 600 });
      assert.equal(await store1.ping(), true);
      await store1.close();

      const store2 = new SqliteLedgerStore({ dbPath, clock });
      const acct = await store2.getAccount('acct_disk');
      assert.ok(acct);
      assert.equal(acct.balanceMinor, 4_400);
      assert.equal(acct.reservedMinor, 0);
      assert.equal(acct.cycleSpentMinor, 600);
      await store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fires 80% and 100% alerts once per cycle and resets on UTC month rollover', async () => {
    const clock = new FakeClock('2026-12-31T23:55:00Z');
    const emitted: UsageAlert[] = [];
    const store = new SqliteLedgerStore({
      dbPath: ':memory:',
      clock,
      onUsageAlert: (alert) => emitted.push(alert),
    });

    try {
      await store.ensureAccount({
        id: 'acct_alerts',
        initialBalanceMinor: 50_000,
        monthlyAllowanceMinor: 1_000,
      });

      // Spend 799 (79.9%): no alerts
      await store.reserve({ accountId: 'acct_alerts', requestId: 'r1', maxCostMinor: 799, ttlMs: 10_000 });
      const s1 = await store.settle({ requestId: 'r1', actualCostMinor: 799 });
      assert.equal(s1.alertsTriggered.length, 0);

      // Spend 1 more -> 800 (80.0%): 80% alert fires once
      await store.reserve({ accountId: 'acct_alerts', requestId: 'r2', maxCostMinor: 1, ttlMs: 10_000 });
      const s2 = await store.settle({ requestId: 'r2', actualCostMinor: 1 });
      assert.deepEqual(
        s2.alertsTriggered.map((a) => a.thresholdPct),
        [80],
      );

      // Spend 50 more -> 850 (85%): 80% does NOT fire again
      await store.reserve({ accountId: 'acct_alerts', requestId: 'r3', maxCostMinor: 50, ttlMs: 10_000 });
      const s3 = await store.settle({ requestId: 'r3', actualCostMinor: 50 });
      assert.equal(s3.alertsTriggered.length, 0);

      // Spend 150 more -> 1000 (100%): 100% alert fires once
      await store.reserve({ accountId: 'acct_alerts', requestId: 'r4', maxCostMinor: 150, ttlMs: 10_000 });
      const s4 = await store.settle({ requestId: 'r4', actualCostMinor: 150 });
      assert.deepEqual(
        s4.alertsTriggered.map((a) => a.thresholdPct),
        [100],
      );

      // Spend 100 more -> 1100: neither fires again in Dec 2026
      await store.reserve({ accountId: 'acct_alerts', requestId: 'r5', maxCostMinor: 100, ttlMs: 10_000 });
      const s5 = await store.settle({ requestId: 'r5', actualCostMinor: 100 });
      assert.equal(s5.alertsTriggered.length, 0);
      assert.equal(emitted.length, 2);

      // Roll UTC clock into Jan 2027
      clock.setIso('2027-01-01T00:05:00Z');
      const summaryBeforeSpend = await store.getUsageSummary('acct_alerts');
      assert.equal(summaryBeforeSpend.effectiveCycleKey, '2027-01');
      assert.equal(summaryBeforeSpend.effectiveCycleSpentMinor, 0);
      assert.equal(summaryBeforeSpend.alerts.length, 0);

      // Spend 1000 in Jan 2027 -> both 80% and 100% trigger for the new cycle
      await store.reserve({ accountId: 'acct_alerts', requestId: 'r6', maxCostMinor: 1_000, ttlMs: 10_000 });
      const s6 = await store.settle({ requestId: 'r6', actualCostMinor: 1_000 });
      assert.deepEqual(
        s6.alertsTriggered.map((a) => [a.cycleKey, a.thresholdPct]),
        [
          ['2027-01', 80],
          ['2027-01', 100],
        ],
      );
      assert.equal(emitted.length, 4);
    } finally {
      await store.close();
    }
  });

  it('handles atomic idempotency transitions and expired lock recovery', async () => {
    const clock = new FakeClock('2026-12-10T00:00:00Z');
    const store = new SqliteLedgerStore({ dbPath: ':memory:', clock });
    try {
      await store.ensureAccount({
        id: 'acct_idem',
        initialBalanceMinor: 2_000,
        monthlyAllowanceMinor: 10_000,
      });

      const first = await store.claimIdempotencyAndReserve({
        accountId: 'acct_idem',
        idempotencyKey: 'key_1',
        requestHash: 'hash_A',
        requestId: 'req_1',
        maxCostMinor: 300,
        holdTtlMs: 10_000,
        keyTtlMs: 60_000,
      });
      assert.equal(first.kind, 'reserved');

      // In-flight duplicate fails with IdempotencyInProgressError
      await assert.rejects(
        () =>
          store.claimIdempotencyAndReserve({
            accountId: 'acct_idem',
            idempotencyKey: 'key_1',
            requestHash: 'hash_A',
            requestId: 'req_2',
            maxCostMinor: 300,
            holdTtlMs: 10_000,
            keyTtlMs: 60_000,
          }),
        IdempotencyInProgressError,
      );

      // Different payload fails with IdempotencyConflictError
      await assert.rejects(
        () =>
          store.claimIdempotencyAndReserve({
            accountId: 'acct_idem',
            idempotencyKey: 'key_1',
            requestHash: 'hash_B',
            requestId: 'req_3',
            maxCostMinor: 300,
            holdTtlMs: 10_000,
            keyTtlMs: 60_000,
          }),
        IdempotencyConflictError,
      );

      // Atomic settle + complete saves exact response body
      const done = await store.settleAndCompleteIdempotency({
        accountId: 'acct_idem',
        idempotencyKey: 'key_1',
        requestId: 'req_1',
        actualCostMinor: 120,
        buildResponse: (res) => ({
          statusCode: 200,
          responseBody: JSON.stringify({
            settled: res.settledMinor,
            balance: res.account.balanceMinor,
          }),
        }),
      });
      assert.equal(done.statusCode, 200);

      // Replay returns cached response without touching balance
      const replay = await store.claimIdempotencyAndReserve({
        accountId: 'acct_idem',
        idempotencyKey: 'key_1',
        requestHash: 'hash_A',
        requestId: 'req_4',
        maxCostMinor: 300,
        holdTtlMs: 10_000,
        keyTtlMs: 60_000,
      });
      assert.equal(replay.kind, 'replay');
      assert.equal(replay.responseBody, JSON.stringify({ settled: 120, balance: 1_880 }));

      // Release + abort frees both hold and key so a retry proceeds cleanly
      const failStart = await store.claimIdempotencyAndReserve({
        accountId: 'acct_idem',
        idempotencyKey: 'key_retry',
        requestHash: 'hash_R',
        requestId: 'req_fail',
        maxCostMinor: 300,
        holdTtlMs: 10_000,
        keyTtlMs: 60_000,
      });
      assert.equal(failStart.kind, 'reserved');
      await store.releaseAndAbortIdempotency({
        accountId: 'acct_idem',
        idempotencyKey: 'key_retry',
        requestId: 'req_fail',
        reason: 'upstream_timeout',
      });

      const retryStart = await store.claimIdempotencyAndReserve({
        accountId: 'acct_idem',
        idempotencyKey: 'key_retry',
        requestHash: 'hash_R',
        requestId: 'req_retry_ok',
        maxCostMinor: 300,
        holdTtlMs: 10_000,
        keyTtlMs: 60_000,
      });
      assert.equal(retryStart.kind, 'reserved');
    } finally {
      await store.close();
    }
  });

  it('applies billing webhooks atomically with dedup, conflict check, and cancellation enforcement', async () => {
    const store = new SqliteLedgerStore({
      dbPath: ':memory:',
      clock: new FakeClock('2026-12-10T00:00:00Z'),
    });
    try {
      await store.ensureAccount({
        id: 'acct_wh',
        initialBalanceMinor: 500,
        monthlyAllowanceMinor: 5_000,
      });

      const first = await store.applyWebhookEvent({
        eventId: 'evt_1',
        provider: 'billing-sim',
        payloadHash: 'sha_1',
        action: { type: 'plan.top_up', accountId: 'acct_wh', amountMinor: 1_500 },
      });
      assert.equal(first.status, 'applied');
      assert.equal(first.account?.balanceMinor, 2_000);

      // Identical replay is a no-op
      const dup = await store.applyWebhookEvent({
        eventId: 'evt_1',
        provider: 'billing-sim',
        payloadHash: 'sha_1',
        action: { type: 'plan.top_up', accountId: 'acct_wh', amountMinor: 1_500 },
      });
      assert.equal(dup.status, 'duplicate');
      assert.equal(dup.account?.balanceMinor, 2_000);

      // Same eventId with mutated payload throws WebhookConflictError
      await assert.rejects(
        () =>
          store.applyWebhookEvent({
            eventId: 'evt_1',
            provider: 'billing-sim',
            payloadHash: 'sha_tampered',
            action: { type: 'plan.top_up', accountId: 'acct_wh', amountMinor: 9_999 },
          }),
        WebhookConflictError,
      );

      // Subscription cancellation blocks subsequent reserve() calls
      const cancelled = await store.applyWebhookEvent({
        eventId: 'evt_cancel',
        provider: 'billing-sim',
        payloadHash: 'sha_cancel',
        action: { type: 'subscription.cancelled', accountId: 'acct_wh' },
      });
      assert.equal(cancelled.status, 'applied');
      assert.equal(cancelled.account?.status, 'cancelled');

      await assert.rejects(
        () =>
          store.reserve({
            accountId: 'acct_wh',
            requestId: 'req_after_cancel',
            maxCostMinor: 100,
            ttlMs: 10_000,
          }),
        AccountInactiveError,
      );
    } finally {
      await store.close();
    }
  });
});
