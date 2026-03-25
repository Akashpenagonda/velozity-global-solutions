import { createHash } from 'crypto';

export const AUDIT_GENESIS_HASH = '0'.repeat(64);

export interface ChainEntry {
  tenantId: string;
  userId?: string | null;
  apiKeyId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  previousValue?: unknown;
  newValue?: unknown;
  ipAddress: string;
}

/**
 * Stable JSON stringify — sorts object keys recursively so that
 * key insertion order doesn't affect the hash.
 * PostgreSQL JSONB sorts keys alphabetically on storage, so without
 * this, the seed hash (unsorted keys) would differ from the verifier
 * hash (sorted keys returned from DB).
 */
function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object' || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  const sorted = Object.keys(value as object)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = (value as Record<string, unknown>)[key];
      return acc;
    }, {});
  return '{' + Object.keys(sorted).map(k =>
    JSON.stringify(k) + ':' + stableStringify(sorted[k])
  ).join(',') + '}';
}

/**
 * Computes SHA-256 chain hash.
 * Single source of truth used by both seed and verifier.
 *
 * chain[N] = SHA256(stableStringify(content[N]) + chain[N-1])
 * Tampering any entry invalidates all subsequent hashes.
 * Key order is normalized to be JSONB-safe.
 */
export function computeChainHash(
  entry: ChainEntry,
  sequenceNum: number,
  previousHash: string
): string {
  const content = stableStringify({
    tenantId: entry.tenantId,
    userId: entry.userId ?? null,
    apiKeyId: entry.apiKeyId ?? null,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId ?? null,
    previousValue: entry.previousValue ?? null,
    newValue: entry.newValue ?? null,
    ipAddress: entry.ipAddress,
    sequenceNum,
    previousHash,
  });

  return createHash('sha256').update(content).digest('hex');
}
