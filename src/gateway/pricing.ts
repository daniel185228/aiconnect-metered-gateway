import { ValidationError } from '../errors.js';
import type { ChatMessage, MinorUnits } from '../types.js';

export interface ModelPricing {
  model: string;
  inputMicroUsdPerMillion: MinorUnits;
  outputMicroUsdPerMillion: MinorUnits;
  defaultMaxTokens: number;
}

export const MODEL_PRICING_CATALOG: Readonly<Record<string, ModelPricing>> = Object.freeze({
  'mock-fast': {
    model: 'mock-fast',
    inputMicroUsdPerMillion: 150_000,
    outputMicroUsdPerMillion: 600_000,
    defaultMaxTokens: 512,
  },
  'mock-fallback': {
    model: 'mock-fallback',
    inputMicroUsdPerMillion: 100_000,
    outputMicroUsdPerMillion: 400_000,
    defaultMaxTokens: 512,
  },
  'gpt-4o-mini': {
    model: 'gpt-4o-mini',
    inputMicroUsdPerMillion: 150_000,
    outputMicroUsdPerMillion: 600_000,
    defaultMaxTokens: 512,
  },
  'gemini-2.5-flash': {
    model: 'gemini-2.5-flash',
    inputMicroUsdPerMillion: 150_000,
    outputMicroUsdPerMillion: 600_000,
    defaultMaxTokens: 512,
  },
});

const ONE_MILLION = 1_000_000n;
const CEIL_OFFSET = ONE_MILLION - 1n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function assertSafePositiveInt(value: number, fieldName: string): MinorUnits {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`${fieldName} must be a positive safe integer`, {
      field: fieldName,
      received: value,
    });
  }
  return value;
}

export function assertSafeNonNegativeInt(value: number, fieldName: string): MinorUnits {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(`${fieldName} must be a non-negative safe integer`, {
      field: fieldName,
      received: value,
    });
  }
  return value;
}

export function getModelPricing(model: string): ModelPricing {
  const pricing = MODEL_PRICING_CATALOG[model];
  if (!pricing) {
    throw new ValidationError(`Unsupported model: ${model}`, {
      model,
      supportedModels: Object.keys(MODEL_PRICING_CATALOG),
    });
  }
  return pricing;
}

export function listModelPricing(): ModelPricing[] {
  return Object.values(MODEL_PRICING_CATALOG);
}

/**
 * Conservative UTF-8 byte-based token ceiling so pre-request reservations
 * stay above actual tokenized input length (including code and non-ASCII text).
 */
export function estimateInputTokens(messages: readonly ChatMessage[]): number {
  let totalBytes = 0;
  for (const msg of messages) {
    totalBytes += Buffer.byteLength(msg.content, 'utf8');
    totalBytes += Buffer.byteLength(msg.role, 'utf8');
  }
  return Math.ceil(totalBytes / 2) + messages.length * 4 + 16;
}

/**
 * Computes cost in integer micro-USD using BigInt ceiling arithmetic.
 * Avoids floating-point drift and prevents intermediate multiplication overflow.
 */
export function calculateCostMinor(
  model: string,
  inputTokens: number,
  outputTokens: number,
): MinorUnits {
  const pricing = getModelPricing(model);
  assertSafeNonNegativeInt(inputTokens, 'inputTokens');
  assertSafeNonNegativeInt(outputTokens, 'outputTokens');

  const numerator =
    BigInt(inputTokens) * BigInt(pricing.inputMicroUsdPerMillion) +
    BigInt(outputTokens) * BigInt(pricing.outputMicroUsdPerMillion);

  if (numerator === 0n) {
    return 0;
  }

  const microUsd = (numerator + CEIL_OFFSET) / ONE_MILLION;
  if (microUsd > MAX_SAFE_BIGINT) {
    throw new ValidationError('Computed cost exceeds safe integer bounds');
  }
  return Number(microUsd);
}

export interface MaxCostEstimate {
  estimatedInputTokens: number;
  maxOutputTokens: number;
  maxCostMinor: MinorUnits;
  pricing: ModelPricing;
}

export function estimateMaxCostMinor(
  model: string,
  messages: readonly ChatMessage[],
  maxOutputTokens: number,
): MaxCostEstimate {
  const pricing = getModelPricing(model);
  assertSafePositiveInt(maxOutputTokens, 'maxOutputTokens');
  const estimatedInputTokens = estimateInputTokens(messages);
  const computed = calculateCostMinor(model, estimatedInputTokens, maxOutputTokens);
  return {
    estimatedInputTokens,
    maxOutputTokens,
    maxCostMinor: Math.max(1, computed),
    pricing,
  };
}
