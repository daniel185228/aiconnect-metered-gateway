import { createHash, timingSafeEqual } from 'node:crypto';
import { UnauthorizedError } from '../errors.js';

export interface AuthPrincipal {
  accountId: string;
}

interface StoredApiKey {
  accountId: string;
  digest: Buffer;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export class ApiKeyAuthenticator {
  private readonly entries: StoredApiKey[] = [];

  constructor(initialKeys: ReadonlyArray<{ apiKey: string; accountId: string }> = []) {
    for (const item of initialKeys) {
      if (item.apiKey.trim().length > 0) {
        this.register(item.apiKey, item.accountId);
      }
    }
  }

  register(apiKey: string, accountId: string): void {
    if (!apiKey || apiKey.trim().length === 0) return;
    this.entries.push({
      accountId,
      digest: sha256Buffer(apiKey),
    });
  }

  tryAuthenticate(authHeader: string | undefined): AuthPrincipal | null {
    if (!authHeader) return null;
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) return null;

    const token = match[1]!;
    const candidateDigest = sha256Buffer(token);

    let matchedAccount: string | null = null;
    for (const entry of this.entries) {
      if (timingSafeEqual(candidateDigest, entry.digest)) {
        matchedAccount = entry.accountId;
      }
    }

    return matchedAccount ? { accountId: matchedAccount } : null;
  }

  authenticate(authHeader: string | undefined): AuthPrincipal {
    const principal = this.tryAuthenticate(authHeader);
    if (!principal) {
      throw new UnauthorizedError('Missing or invalid Bearer API key');
    }
    return principal;
  }
}
