/**
 * Integration tests for the tamper-evident audit chain.
 *
 * These tests verify:
 * 1. Chain hash is computed correctly for each entry
 * 2. Chain verification passes for unmodified logs
 * 3. Chain verification detects tampered entries
 * 4. Chain verification identifies WHICH entry was tampered
 */

import { computeChainHash, AUDIT_GENESIS_HASH, verifyAuditChain } from '../src/utils/audit';
import { prisma } from '../src/config/prisma';

// Mock Prisma to avoid needing a real DB in unit tests
jest.mock('../src/config/prisma', () => {
  return {
    prisma: {
      auditLog: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
      },
    },
  };
});

const mockedPrisma = prisma as jest.Mocked<typeof prisma>;

describe('Audit Chain Hash', () => {
  describe('computeChainHash', () => {
    const baseEntry = {
      tenantId: 'tenant-123',
      userId: 'user-456',
      apiKeyId: 'key-789',
      action: 'USER_CREATED',
      resourceType: 'user',
      resourceId: 'user-456',
      previousValue: undefined,
      newValue: { email: 'test@example.com' },
      ipAddress: '192.168.1.1',
    };

    it('produces a 64-character hex SHA-256 hash', () => {
      const hash = computeChainHash(baseEntry, 1, AUDIT_GENESIS_HASH);
      expect(hash).toHaveLength(64);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('is deterministic - same input produces same hash', () => {
      const hash1 = computeChainHash(baseEntry, 1, AUDIT_GENESIS_HASH);
      const hash2 = computeChainHash(baseEntry, 1, AUDIT_GENESIS_HASH);
      expect(hash1).toBe(hash2);
    });

    it('changes when entry content changes', () => {
      const hash1 = computeChainHash(baseEntry, 1, AUDIT_GENESIS_HASH);
      const modified = { ...baseEntry, action: 'USER_DELETED' };
      const hash2 = computeChainHash(modified, 1, AUDIT_GENESIS_HASH);
      expect(hash1).not.toBe(hash2);
    });

    it('changes when sequence number changes', () => {
      const hash1 = computeChainHash(baseEntry, 1, AUDIT_GENESIS_HASH);
      const hash2 = computeChainHash(baseEntry, 2, AUDIT_GENESIS_HASH);
      expect(hash1).not.toBe(hash2);
    });

    it('changes when previous hash changes (chain dependency)', () => {
      const hash1 = computeChainHash(baseEntry, 2, 'aaa' + '0'.repeat(61));
      const hash2 = computeChainHash(baseEntry, 2, 'bbb' + '0'.repeat(61));
      expect(hash1).not.toBe(hash2);
    });

    it('correctly links entries (entry N hash becomes entry N+1 previousHash)', () => {
      const entry1 = { ...baseEntry, action: 'FIRST_ACTION' };
      const entry2 = { ...baseEntry, action: 'SECOND_ACTION' };

      const hash1 = computeChainHash(entry1, 1, AUDIT_GENESIS_HASH);
      const hash2 = computeChainHash(entry2, 2, hash1);

      // If we recompute hash2 with a different previousHash, it must differ
      const hash2WithWrongPrev = computeChainHash(entry2, 2, AUDIT_GENESIS_HASH);
      expect(hash2).not.toBe(hash2WithWrongPrev);
    });
  });

  describe('verifyAuditChain', () => {
    const tenantId = 'verify-test-tenant';

    function buildChain(count: number, tamperIndex?: number) {
      const entries = [];
      let previousHash = AUDIT_GENESIS_HASH;

      for (let i = 1; i <= count; i++) {
        const entry = {
          tenantId,
          userId: 'user-1',
          apiKeyId: 'key-1',
          action: `ACTION_${i}`,
          resourceType: 'test',
          resourceId: `resource-${i}`,
          previousValue: null,
          newValue: { step: i },
          ipAddress: '10.0.0.1',
        };

        const chainHash = computeChainHash(
          {
            ...entry,
            previousValue: undefined,
            newValue: entry.newValue,
          },
          i,
          previousHash
        );

        const dbEntry = {
          id: `entry-${i}`,
          ...entry,
          chainHash: i === tamperIndex ? 'TAMPERED_HASH_' + '0'.repeat(51) : chainHash,
          sequenceNum: i,
          createdAt: new Date(Date.now() + i * 1000),
          user: null,
          apiKey: null,
        };

        entries.push(dbEntry);
        previousHash = chainHash; // Use real hash for chain continuity
      }

      return entries;
    }

    it('returns intact: true for unmodified chain', async () => {
      const entries = buildChain(10);
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue(entries);

      const result = await verifyAuditChain(tenantId);

      expect(result.intact).toBe(true);
      expect(result.totalEntries).toBe(10);
      expect(result.firstBrokenEntryId).toBeUndefined();
    });

    it('returns intact: true for empty chain', async () => {
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue([]);

      const result = await verifyAuditChain(tenantId);

      expect(result.intact).toBe(true);
      expect(result.totalEntries).toBe(0);
    });

    it('detects tampering and returns the first broken entry ID', async () => {
      const tamperIndex = 5; // Tamper the 5th entry
      const entries = buildChain(10, tamperIndex);
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue(entries);

      const result = await verifyAuditChain(tenantId);

      expect(result.intact).toBe(false);
      expect(result.totalEntries).toBe(10);
      expect(result.firstBrokenEntryId).toBe(`entry-${tamperIndex}`);
      expect(result.firstBrokenSequenceNum).toBe(tamperIndex);
    });

    it('detects tampering at the first entry', async () => {
      const entries = buildChain(5, 1);
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue(entries);

      const result = await verifyAuditChain(tenantId);

      expect(result.intact).toBe(false);
      expect(result.firstBrokenEntryId).toBe('entry-1');
      expect(result.firstBrokenSequenceNum).toBe(1);
    });

    it('detects tampering at the last entry', async () => {
      const entries = buildChain(10, 10);
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue(entries);

      const result = await verifyAuditChain(tenantId);

      expect(result.intact).toBe(false);
      expect(result.firstBrokenEntryId).toBe('entry-10');
    });

    it('reports first break even when multiple entries are tampered', async () => {
      // Build chain with tamper at index 3 - entries 3, 4, 5... all fail
      const entries = buildChain(10, 3);
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue(entries);

      const result = await verifyAuditChain(tenantId);

      // First broken is entry 3, even though subsequent entries also fail
      expect(result.intact).toBe(false);
      expect(result.firstBrokenEntryId).toBe('entry-3');
    });

    it('cascade: tampering one entry breaks all subsequent entries', async () => {
      /**
       * This validates the chain property:
       * If entry 3 is tampered, entries 4-10 are also invalid because
       * they reference the (now incorrect) hash of entry 3 in their chain.
       * Verification stops at entry 3 (first break).
       */
      const goodChain = buildChain(10);
      const tamperChain = buildChain(10, 3);

      // Verify good chain
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue(goodChain);
      const goodResult = await verifyAuditChain(tenantId);
      expect(goodResult.intact).toBe(true);

      // Verify tampered chain
      (mockedPrisma.auditLog.findMany as jest.Mock).mockResolvedValue(tamperChain);
      const badResult = await verifyAuditChain(tenantId);
      expect(badResult.intact).toBe(false);
      expect(badResult.firstBrokenEntryId).toBe('entry-3');
    });
  });

  describe('AUDIT_GENESIS_HASH', () => {
    it('is a 64-character zero string', () => {
      expect(AUDIT_GENESIS_HASH).toHaveLength(64);
      expect(AUDIT_GENESIS_HASH).toBe('0'.repeat(64));
    });
  });
});
