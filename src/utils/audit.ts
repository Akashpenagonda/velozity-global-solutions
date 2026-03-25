import { prisma } from '../config/prisma';
import { Request } from 'express';
import { computeChainHash, AUDIT_GENESIS_HASH } from './chainHash';

export { computeChainHash, AUDIT_GENESIS_HASH };

export interface AuditEntry {
  tenantId: string;
  userId?: string;
  apiKeyId?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  previousValue?: Record<string, unknown>;
  newValue?: Record<string, unknown>;
  ipAddress: string;
}

export async function createAuditLog(entry: AuditEntry): Promise<void> {
  // Get last entry for this tenant to build chain
  const lastEntry = await prisma.auditLog.findFirst({
    where: { tenantId: entry.tenantId },
    orderBy: { sequenceNum: 'desc' },
    select: { chainHash: true, sequenceNum: true },
  });

  const previousHash = lastEntry?.chainHash ?? AUDIT_GENESIS_HASH;
  const sequenceNum = (lastEntry?.sequenceNum ?? 0) + 1;

  const chainHash = computeChainHash(entry, sequenceNum, previousHash);

  await prisma.auditLog.create({
    data: {
      tenantId: entry.tenantId,
      userId: entry.userId,
      apiKeyId: entry.apiKeyId,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      previousValue: entry.previousValue as object | undefined,
      newValue: entry.newValue as object | undefined,
      ipAddress: entry.ipAddress,
      chainHash,
      sequenceNum,
    },
  });
}

export interface VerificationResult {
  intact: boolean;
  totalEntries: number;
  firstBrokenEntryId?: string;
  firstBrokenSequenceNum?: number;
}

export async function verifyAuditChain(tenantId: string): Promise<VerificationResult> {
  const entries = await prisma.auditLog.findMany({
    where: { tenantId },
    orderBy: { sequenceNum: 'asc' },
  });

  if (entries.length === 0) {
    return { intact: true, totalEntries: 0 };
  }

  let previousHash = AUDIT_GENESIS_HASH;

  for (const entry of entries) {
    const previousValue = (entry.previousValue === null || entry.previousValue === undefined)
      ? undefined
      : entry.previousValue as Record<string, unknown>;
    const newValue = (entry.newValue === null || entry.newValue === undefined)
      ? undefined
      : entry.newValue as Record<string, unknown>;

    const entryForHash = {
      tenantId: entry.tenantId,
      userId: entry.userId ?? undefined,
      apiKeyId: entry.apiKeyId ?? undefined,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId ?? undefined,
      previousValue,
      newValue,
      ipAddress: entry.ipAddress,
    };

    const expectedHash = computeChainHash(entryForHash, entry.sequenceNum, previousHash);

    if (expectedHash !== entry.chainHash) {
      // Debug: log the exact content being hashed for diagnosis
      console.error(`[AUDIT VERIFY] Chain broken at seq=${entry.sequenceNum} id=${entry.id}`);
      console.error(`[AUDIT VERIFY] stored hash:   ${entry.chainHash}`);
      console.error(`[AUDIT VERIFY] computed hash: ${expectedHash}`);
      console.error(`[AUDIT VERIFY] previousHash used: ${previousHash}`);
      console.error(`[AUDIT VERIFY] entry data:`, JSON.stringify(entryForHash));

      return {
        intact: false,
        totalEntries: entries.length,
        firstBrokenEntryId: entry.id,
        firstBrokenSequenceNum: entry.sequenceNum,
      };
    }

    previousHash = entry.chainHash;
  }

  return { intact: true, totalEntries: entries.length };
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? '0.0.0.0';
}
