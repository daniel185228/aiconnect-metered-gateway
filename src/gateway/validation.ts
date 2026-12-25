import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PayloadTooLargeError, ValidationError } from '../errors.js';
import type { ChatMessage, ChatRole } from '../types.js';
import { assertSafePositiveInt, getModelPricing } from './pricing.js';

const ALLOWED_ROLES = new Set<ChatRole>(['system', 'user', 'assistant']);
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,128}$/;

export interface ChatValidationLimits {
  maxTokensCap: number;
  maxMessagesCount: number;
  maxMessageChars: number;
}

export interface ValidatedChatRequest {
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
}

/**
 * Reads exact raw wire bytes while strictly bounding buffered memory to maxBytes.
 * Rejects early on oversized Content-Length and stops buffering on chunked overflow.
 */
export function readRawBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(
        Array.isArray(contentLengthHeader)
          ? contentLengthHeader[0]
          : contentLengthHeader,
      );
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        req.pause();
        fail(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    });

    req.on('error', (err) => {
      fail(err);
    });
  });
}

export function parseJsonBody(raw: Buffer): unknown {
  if (raw.length === 0) {
    throw new ValidationError('Request body must not be empty');
  }
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new ValidationError('Request body must be valid JSON');
  }
}

export function validateChatCompletionRequest(
  body: unknown,
  limits: ChatValidationLimits,
): ValidatedChatRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object');
  }

  const record = body as Record<string, unknown>;
  const rawModel = record.model === undefined ? 'mock-fast' : record.model;
  if (typeof rawModel !== 'string' || rawModel.trim().length === 0) {
    throw new ValidationError('model must be a non-empty string');
  }
  const model = rawModel.trim();
  const pricing = getModelPricing(model);

  const rawMessages = record.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new ValidationError('messages must be a non-empty array');
  }
  if (rawMessages.length > limits.maxMessagesCount) {
    throw new ValidationError(
      `messages count exceeds maximum of ${limits.maxMessagesCount}`,
      { maxMessagesCount: limits.maxMessagesCount },
    );
  }

  const messages: ChatMessage[] = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const item = rawMessages[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ValidationError(`messages[${i}] must be an object`);
    }
    const msg = item as Record<string, unknown>;
    if (typeof msg.role !== 'string' || !ALLOWED_ROLES.has(msg.role as ChatRole)) {
      throw new ValidationError(
        `messages[${i}].role must be one of system, user, assistant`,
      );
    }
    if (typeof msg.content !== 'string' || msg.content.trim().length === 0) {
      throw new ValidationError(`messages[${i}].content must be a non-empty string`);
    }
    if (msg.content.length > limits.maxMessageChars) {
      throw new ValidationError(
        `messages[${i}].content exceeds maximum length of ${limits.maxMessageChars} characters`,
        { maxMessageChars: limits.maxMessageChars },
      );
    }
    messages.push({ role: msg.role as ChatRole, content: msg.content });
  }

  let maxTokens = pricing.defaultMaxTokens;
  if (record.max_tokens !== undefined) {
    if (typeof record.max_tokens !== 'number') {
      throw new ValidationError('max_tokens must be a positive integer');
    }
    maxTokens = assertSafePositiveInt(record.max_tokens, 'max_tokens');
    if (maxTokens > limits.maxTokensCap) {
      throw new ValidationError(
        `max_tokens exceeds gateway cap of ${limits.maxTokensCap}`,
        { maxTokensCap: limits.maxTokensCap, received: maxTokens },
      );
    }
  }

  return { model, messages, maxTokens };
}

export function validateIdempotencyKey(
  rawHeader: string | string[] | undefined,
): string | null {
  if (rawHeader === undefined) return null;
  if (Array.isArray(rawHeader)) {
    throw new ValidationError('Duplicate Idempotency-Key headers are not allowed');
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) return null;
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw new ValidationError(
      'Idempotency-Key must be 1..128 printable ASCII characters',
    );
  }
  return trimmed;
}

/**
 * Order-independent canonical SHA-256 hash so identical logical payloads with
 * reordered JSON keys still match on idempotent retries.
 */
export function hashCanonicalChatRequest(req: ValidatedChatRequest): string {
  const canonical = JSON.stringify([
    req.model,
    req.maxTokens,
    req.messages.map((m) => [m.role, m.content]),
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
