import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { authenticate } from '../../middleware/authenticate';
import { rateLimitMiddleware } from '../../middleware/rateLimit';
import { verifyAuditChain } from '../../utils/audit';

const router = Router();

router.use(authenticate);
router.use(rateLimitMiddleware);

/**
 * GET /audit
 * Query audit logs with filters and cursor-based pagination.
 *
 * Cursor-based pagination chosen over offset for:
 * - Consistent results even when new entries are added
 * - O(log n) performance via index on (tenantId, createdAt)
 * - Required by spec (no offset pagination)
 */
router.get('/', async (req: Request, res: Response) => {
  const schema = z.object({
    userId: z.string().uuid().optional(),
    action: z.string().optional(),
    resourceType: z.string().optional(),
    dateFrom: z.string().datetime().optional(),
    dateTo: z.string().datetime().optional(),
    cursor: z.string().optional(), // Base64-encoded { id, createdAt }
    limit: z.coerce.number().int().min(1).max(100).default(20),
  });

  const {
    userId,
    action,
    resourceType,
    dateFrom,
    dateTo,
    cursor,
    limit,
  } = schema.parse(req.query);

  // Decode cursor
  let cursorCondition: { id: string; createdAt: Date } | undefined;
  if (cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
      cursorCondition = { id: decoded.id, createdAt: new Date(decoded.createdAt) };
    } catch {
      // Invalid cursor - ignore and start from beginning
    }
  }

  const where = {
    tenantId: req.tenantId, // Always scoped to resolved tenant
    ...(userId && { userId }),
    ...(action && { action }),
    ...(resourceType && { resourceType }),
    ...(dateFrom || dateTo
      ? {
          createdAt: {
            ...(dateFrom && { gte: new Date(dateFrom) }),
            ...(dateTo && { lte: new Date(dateTo) }),
          },
        }
      : {}),
  };

  // Cursor-based: fetch one extra to determine if there's a next page
  const entries = await prisma.auditLog.findMany({
    where: {
      ...where,
      ...(cursorCondition && {
        OR: [
          { createdAt: { lt: cursorCondition.createdAt } },
          {
            createdAt: cursorCondition.createdAt,
            id: { lt: cursorCondition.id },
          },
        ],
      }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: {
      id: true,
      action: true,
      resourceType: true,
      resourceId: true,
      previousValue: true,
      newValue: true,
      ipAddress: true,
      chainHash: true,
      sequenceNum: true,
      createdAt: true,
      userId: true,
      apiKeyId: true,
      user: {
        select: { name: true, email: true },
      },
    },
  });

  const hasNextPage = entries.length > limit;
  const items = hasNextPage ? entries.slice(0, limit) : entries;

  // Encode next cursor
  let nextCursor: string | null = null;
  if (hasNextPage && items.length > 0) {
    const last = items[items.length - 1];
    nextCursor = Buffer.from(
      JSON.stringify({ id: last.id, createdAt: last.createdAt.toISOString() })
    ).toString('base64');
  }

  res.json({
    data: items,
    pagination: {
      limit,
      hasNextPage,
      nextCursor,
    },
  });
});

/**
 * GET /audit/verify
 * Recomputes the entire audit chain hash and returns integrity status.
 *
 * Returns intact: true if no tampering detected.
 * Returns intact: false + firstBrokenEntryId if chain is broken.
 */
router.get('/verify', async (req: Request, res: Response) => {
  const result = await verifyAuditChain(req.tenantId);

  res.json({
    data: {
      tenantId: req.tenantId,
      ...result,
      verifiedAt: new Date().toISOString(),
    },
  });
});

export default router;
