import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ValidationError, WebhookSignatureError } from '../errors.js';
import type {
  ApplyWebhookEventResult,
  LedgerStore,
  WebhookAction,
} from '../ledger/store.js';
import { systemClock, type Clock } from '../types.js';
import { assertSafePositiveInt } from './pricing.js';
import { parseJsonBody } from './validation.js';

const TIMESTAMP_RE = /^\d{1,12}$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const EVENT_ID_RE = /^[\x21-\x7E]{1,128}$/;

export function signWebhookPayload(
  rawBody: string | Buffer,
  timestampSec: number,
  secret: string,
): string {
  const bodyBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody, 'utf8');
  const macHex = createHmac('sha256', secret)
    .update(Buffer.from(`${timestampSec}.`, 'utf8'))
    .update(bodyBuf)
    .digest('hex');
  return `t=${timestampSec},v1=${macHex}`;
}

export interface VerifyWebhookSignatureInput {
  rawBody: Buffer;
  signatureHeader: string | string[] | undefined;
  secret: string;
  toleranceSeconds: number;
  nowMs: number;
}

export function verifyWebhookSignature(
  input: VerifyWebhookSignatureInput,
): { timestampSec: number } {
  if (!input.secret || input.secret.trim().length === 0) {
    throw new WebhookSignatureError('Webhook verification secret is not configured');
  }
  if (typeof input.signatureHeader !== 'string' || input.signatureHeader.trim().length === 0) {
    throw new WebhookSignatureError('Missing X-Webhook-Signature header');
  }

  let timestampStr: string | undefined;
  let signatureHex: string | undefined;

  const parts = input.signatureHeader.split(',');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new WebhookSignatureError('Malformed X-Webhook-Signature header');
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      throw new WebhookSignatureError('Malformed X-Webhook-Signature header');
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();

    if (key === 't') {
      if (timestampStr !== undefined) {
        throw new WebhookSignatureError('Duplicate timestamp in X-Webhook-Signature');
      }
      timestampStr = val;
    } else if (key === 'v1') {
      if (signatureHex !== undefined) {
        throw new WebhookSignatureError('Duplicate v1 signature in X-Webhook-Signature');
      }
      signatureHex = val;
    }
  }

  if (!timestampStr || !TIMESTAMP_RE.test(timestampStr)) {
    throw new WebhookSignatureError('Invalid timestamp in X-Webhook-Signature');
  }
  if (!signatureHex || !HEX_SHA256_RE.test(signatureHex)) {
    throw new WebhookSignatureError('Invalid hex digest in X-Webhook-Signature');
  }

  const timestampSec = Number(timestampStr);
  const nowSec = Math.floor(input.nowMs / 1000);
  if (Math.abs(nowSec - timestampSec) > input.toleranceSeconds) {
    throw new WebhookSignatureError(
      'Webhook timestamp is outside the allowed replay window',
    );
  }

  const expectedDigest = createHmac('sha256', input.secret)
    .update(Buffer.from(`${timestampSec}.`, 'utf8'))
    .update(input.rawBody)
    .digest();
  const receivedDigest = Buffer.from(signatureHex, 'hex');

  if (
    expectedDigest.length !== receivedDigest.length ||
    !timingSafeEqual(expectedDigest, receivedDigest)
  ) {
    throw new WebhookSignatureError('Webhook HMAC-SHA256 signature mismatch');
  }

  return { timestampSec };
}

export interface ParsedWebhookEvent {
  eventId: string;
  provider: string;
  action: WebhookAction;
}

export function parseWebhookEvent(payload: unknown): ParsedWebhookEvent {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ValidationError('Webhook payload must be a JSON object');
  }

  const rec = payload as Record<string, unknown>;
  const eventId = typeof rec.event_id === 'string' ? rec.event_id.trim() : '';
  if (!EVENT_ID_RE.test(eventId)) {
    throw new ValidationError('event_id must be 1..128 printable ASCII characters');
  }

  const provider =
    typeof rec.provider === 'string' && rec.provider.trim().length > 0
      ? rec.provider.trim().slice(0, 64)
      : 'tensorpass-billing';

  const accountId =
    typeof rec.account_id === 'string' ? rec.account_id.trim() : '';
  if (!accountId || accountId.length > 128) {
    throw new ValidationError('account_id must be a non-empty string');
  }

  const type = rec.type;
  const planTier =
    typeof rec.plan_tier === 'string' && rec.plan_tier.trim().length > 0
      ? rec.plan_tier.trim().slice(0, 64)
      : undefined;

  if (type === 'plan.top_up') {
    if (typeof rec.amount_minor !== 'number') {
      throw new ValidationError('amount_minor must be a positive integer');
    }
    const amountMinor = assertSafePositiveInt(rec.amount_minor, 'amount_minor');
    return {
      eventId,
      provider,
      action: { type, accountId, amountMinor, planTier },
    };
  }

  if (type === 'plan.allowance_updated') {
    if (typeof rec.monthly_allowance_minor !== 'number') {
      throw new ValidationError(
        'monthly_allowance_minor must be a positive integer',
      );
    }
    const monthlyAllowanceMinor = assertSafePositiveInt(
      rec.monthly_allowance_minor,
      'monthly_allowance_minor',
    );
    return {
      eventId,
      provider,
      action: { type, accountId, monthlyAllowanceMinor, planTier },
    };
  }

  if (type === 'subscription.cancelled') {
    return {
      eventId,
      provider,
      action: { type, accountId },
    };
  }

  throw new ValidationError(
    `Unsupported webhook event type: ${String(type)}`,
  );
}

export interface HandleWebhookInput {
  rawBody: Buffer;
  signatureHeader: string | string[] | undefined;
  secret: string;
  toleranceSeconds: number;
  ledger: LedgerStore;
  clock?: Clock;
}

export interface HandleWebhookOutput extends ApplyWebhookEventResult {
  eventId: string;
  eventType: WebhookAction['type'];
}

export async function handleBillingWebhook(
  input: HandleWebhookInput,
): Promise<HandleWebhookOutput> {
  const clock = input.clock ?? systemClock;
  verifyWebhookSignature({
    rawBody: input.rawBody,
    signatureHeader: input.signatureHeader,
    secret: input.secret,
    toleranceSeconds: input.toleranceSeconds,
    nowMs: clock.nowMs(),
  });

  const payloadHash = createHash('sha256').update(input.rawBody).digest('hex');
  const parsed = parseJsonBody(input.rawBody);
  const event = parseWebhookEvent(parsed);

  const result = await input.ledger.applyWebhookEvent({
    eventId: event.eventId,
    provider: event.provider,
    payloadHash,
    action: event.action,
  });

  return {
    ...result,
    eventId: event.eventId,
    eventType: event.action.type,
  };
}
