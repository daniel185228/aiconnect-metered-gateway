import type { IncomingMessage } from 'node:http';
import { systemClock, type Clock } from '../types.js';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string, limit: number, windowMs: number): RateLimitResult;
}

interface WindowState {
  count: number;
  resetAtMs: number;
}

export interface MemoryRateLimiterOptions {
  clock?: Clock;
  maxEntries?: number;
}

/**
 * Single-instance in-memory rate limiter with lazy opportunistic pruning
 * (zero background timers). Swap in a Redis Lua implementation for multi-replica deploys.
 */
export class MemoryRateLimiter implements RateLimiter {
  private readonly clock: Clock;
  private readonly maxEntries: number;
  private readonly windows = new Map<string, WindowState>();

  constructor(options: MemoryRateLimiterOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  private pruneIfNeeded(nowMs: number): void {
    if (this.windows.size < this.maxEntries) return;
    for (const [k, state] of this.windows) {
      if (state.resetAtMs <= nowMs) {
        this.windows.delete(k);
      }
    }
    // If still at capacity under high-cardinality flood, drop oldest entries.
    while (this.windows.size >= this.maxEntries) {
      const oldestKey = this.windows.keys().next().value;
      if (oldestKey === undefined) break;
      this.windows.delete(oldestKey);
    }
  }

  check(key: string, limit: number, windowMs: number): RateLimitResult {
    const nowMs = this.clock.nowMs();
    const existing = this.windows.get(key);

    if (!existing || existing.resetAtMs <= nowMs) {
      this.pruneIfNeeded(nowMs);
      const resetAtMs = nowMs + windowMs;
      this.windows.set(key, { count: 1, resetAtMs });
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - 1),
        resetAtMs,
        retryAfterSeconds: 0,
      };
    }

    if (existing.count >= limit) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((existing.resetAtMs - nowMs) / 1000),
      );
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetAtMs: existing.resetAtMs,
        retryAfterSeconds,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - existing.count),
      resetAtMs: existing.resetAtMs,
      retryAfterSeconds: 0,
    };
  }
}

export function extractClientIp(
  req: IncomingMessage,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (raw) {
      const first = raw.split(',')[0]?.trim();
      if (first && first.length <= 64) {
        return first;
      }
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}
