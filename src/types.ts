export type MinorUnits = number;

export const MICRO_USD_PER_USD = 1_000_000;

export interface Clock {
  nowMs(): number;
  cycleKey(): string;
}

export function formatCycleKey(ms: number): string {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  cycleKey: () => formatCycleKey(Date.now()),
};

export type AccountStatus = 'active' | 'cancelled';
export type HoldStatus = 'OPEN' | 'SETTLED' | 'RELEASED';
export type LedgerEntryType = 'TOP_UP' | 'RESERVE' | 'SETTLE' | 'RELEASE';
export type UsageAlertThreshold = 80 | 100;
export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface AccountRecord {
  id: string;
  planTier: string;
  status: AccountStatus;
  balanceMinor: MinorUnits;
  reservedMinor: MinorUnits;
  availableMinor: MinorUnits;
  monthlyAllowanceMinor: MinorUnits;
  cycleKey: string;
  cycleSpentMinor: MinorUnits;
  updatedAt: number;
}

export interface HoldRecord {
  requestId: string;
  accountId: string;
  amountMinor: MinorUnits;
  settledMinor: MinorUnits;
  status: HoldStatus;
  reason: string | null;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface LedgerEntry {
  id: number;
  accountId: string;
  requestId: string | null;
  entryType: LedgerEntryType;
  amountMinor: MinorUnits;
  balanceAfterMinor: MinorUnits;
  reservedAfterMinor: MinorUnits;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface UsageAlert {
  id: number;
  accountId: string;
  cycleKey: string;
  thresholdPct: UsageAlertThreshold;
  spentMinor: MinorUnits;
  allowanceMinor: MinorUnits;
  createdAt: number;
}

export interface UsageSummary {
  account: AccountRecord;
  effectiveCycleKey: string;
  effectiveCycleSpentMinor: MinorUnits;
  usagePct: number;
  alerts: UsageAlert[];
}
