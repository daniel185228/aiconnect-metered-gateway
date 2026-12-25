export class AppError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    httpStatus: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('VALIDATION_ERROR', 400, message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super('UNAUTHORIZED', 401, message);
  }
}

export class WebhookSignatureError extends AppError {
  constructor(message = 'Invalid webhook signature') {
    super('INVALID_WEBHOOK_SIGNATURE', 401, message);
  }
}

export class InsufficientCreditsError extends AppError {
  constructor(availableMinor: number, requiredMinor: number) {
    super(
      'INSUFFICIENT_CREDITS',
      402,
      `Insufficient available credits: need ${requiredMinor} micro-USD, have ${availableMinor}`,
      { availableMinor, requiredMinor },
    );
  }
}

export class AccountInactiveError extends AppError {
  constructor(accountId: string, status: string) {
    super('ACCOUNT_INACTIVE', 403, `Account ${accountId} is ${status}`, {
      accountId,
      status,
    });
  }
}

export class AccountNotFoundError extends AppError {
  constructor(accountId: string) {
    super('ACCOUNT_NOT_FOUND', 404, `Account not found: ${accountId}`, {
      accountId,
    });
  }
}

export class HoldNotFoundError extends AppError {
  constructor(requestId: string) {
    super('HOLD_NOT_FOUND', 404, `Hold not found: ${requestId}`, { requestId });
  }
}

export class HoldAlreadyClosedError extends AppError {
  constructor(requestId: string, status: string) {
    super(
      'HOLD_ALREADY_CLOSED',
      409,
      `Hold ${requestId} is already ${status}`,
      { requestId, status },
    );
  }
}

export class IdempotencyConflictError extends AppError {
  constructor(message = 'Idempotency-Key was already used with a different request payload') {
    super('IDEMPOTENCY_CONFLICT', 409, message);
  }
}

export class IdempotencyInProgressError extends AppError {
  constructor(message = 'A request with this Idempotency-Key is currently in progress') {
    super('IDEMPOTENCY_IN_PROGRESS', 409, message);
  }
}

export class WebhookConflictError extends AppError {
  constructor(eventId: string) {
    super(
      'WEBHOOK_CONFLICT',
      409,
      `Webhook event_id ${eventId} was already recorded with a different payload`,
      { eventId },
    );
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(maxBytes: number) {
    super(
      'PAYLOAD_TOO_LARGE',
      413,
      `Request body exceeds maximum allowed size of ${maxBytes} bytes`,
      { maxBytes },
    );
  }
}

export class RateLimitError extends AppError {
  readonly retryAfterSeconds: number;

  constructor(scope: 'account' | 'ip', retryAfterSeconds: number) {
    super(
      'RATE_LIMIT_EXCEEDED',
      429,
      `Rate limit exceeded for ${scope}. Retry after ${retryAfterSeconds}s`,
      { scope, retryAfterSeconds },
    );
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class AllProvidersUnavailableError extends AppError {
  constructor(message = 'All upstream model providers are currently unavailable') {
    super('PROVIDERS_UNAVAILABLE', 503, message);
  }
}

export class UpstreamTimeoutError extends AppError {
  constructor(message = 'Upstream model provider timed out') {
    super('UPSTREAM_TIMEOUT', 504, message);
  }
}
