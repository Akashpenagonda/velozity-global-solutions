import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { authenticate, requireRole } from '../../middleware/authenticate';
import { rateLimitMiddleware } from '../../middleware/rateLimit';
import { generateApiKey } from '../../utils/apiKey';
import { createAuditLog, getClientIp } from '../../utils/audit';
import { enqueueEmail } from '../../queue/emailQueue';
import { NotFoundError } from '../../utils/errors';
import { KEY_ROTATION_GRACE_MS } from '../../config';

const router = Router();

// All auth routes require authentication
router.use(authenticate);
router.use(rateLimitMiddleware);

/**
 * POST /auth/keys/rotate
 * Owner rotates their API key.
 * Old key remains valid for 15 minutes for graceful transition.
 */
router.post('/keys/rotate', requireRole('OWNER'), async (req: Request, res: Response) => {
  const currentKey = await prisma.apiKey.findFirst({
    where: {
      userId: req.userId,
      tenantId: req.tenantId,
      isActive: true,
      id: req.apiKeyId,
    },
    include: { user: true, tenant: true },
  });

  if (!currentKey) {
    throw new NotFoundError('API key');
  }

  const { rawKey, keyHash, keyPrefix } = await generateApiKey();

  // Set old key to expire in 15 minutes (grace period)
  const graceExpiry = new Date(Date.now() + KEY_ROTATION_GRACE_MS);

  const [newKey] = await prisma.$transaction([
    // Create new key
    prisma.apiKey.create({
      data: {
        tenantId: req.tenantId,
        userId: req.userId,
        keyHash,
        keyPrefix,
        isActive: true,
      },
    }),
    // Mark old key with expiry (grace period)
    prisma.apiKey.update({
      where: { id: currentKey.id },
      data: {
        expiresAt: graceExpiry,
        rotatedAt: new Date(),
      },
    }),
  ]);

  // Audit log
  await createAuditLog({
    tenantId: req.tenantId,
    userId: req.userId,
    apiKeyId: req.apiKeyId,
    action: 'API_KEY_ROTATED',
    resourceType: 'api_key',
    resourceId: currentKey.id,
    previousValue: { keyId: currentKey.id, keyPrefix: currentKey.keyPrefix },
    newValue: { keyId: newKey.id, keyPrefix: newKey.keyPrefix },
    ipAddress: getClientIp(req),
  });

  // Notify owner via email (queued, non-blocking)
  await enqueueEmail({
    tenantId: req.tenantId,
    recipient: currentKey.user.email,
    template: 'API_KEY_ROTATED',
    templateVars: {
      userName: currentKey.user.name,
      tenantName: currentKey.tenant.name,
      keyPrefix: currentKey.keyPrefix,
      rotatedAt: new Date().toISOString(),
      graceMinutes: 15,
    },
  });

  res.status(200).json({
    message: 'API key rotated successfully',
    data: {
      newKey: {
        id: newKey.id,
        rawKey, // Shown only once
        keyPrefix: newKey.keyPrefix,
        createdAt: newKey.createdAt,
      },
      oldKey: {
        id: currentKey.id,
        expiresAt: graceExpiry,
        gracePeriodMinutes: 15,
      },
    },
  });
});

/**
 * GET /auth/keys
 * List API keys for current user (no raw key shown)
 */
router.get('/keys', async (req: Request, res: Response) => {
  const keys = await prisma.apiKey.findMany({
    where: {
      // Tenant-scoped query: tenant isolation enforced at query level
      tenantId: req.tenantId,
      userId: req.userId,
    },
    select: {
      id: true,
      keyPrefix: true,
      isActive: true,
      expiresAt: true,
      createdAt: true,
      rotatedAt: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  res.json({ data: keys });
});

/**
 * POST /auth/keys
 * Create a new API key (Owner only)
 */
router.post('/keys', requireRole('OWNER'), async (req: Request, res: Response) => {
  const schema = z.object({
    userId: z.string().uuid(),
  });

  const { userId } = schema.parse(req.body);

  // Verify user belongs to same tenant - tenant isolation at query level
  const targetUser = await prisma.user.findFirst({
    where: {
      id: userId,
      tenantId: req.tenantId, // Always scoped to resolved tenant
    },
  });

  if (!targetUser) {
    throw new NotFoundError('User');
  }

  const { rawKey, keyHash, keyPrefix } = await generateApiKey();

  const newKey = await prisma.apiKey.create({
    data: {
      tenantId: req.tenantId,
      userId: targetUser.id,
      keyHash,
      keyPrefix,
      isActive: true,
    },
  });

  await createAuditLog({
    tenantId: req.tenantId,
    userId: req.userId,
    apiKeyId: req.apiKeyId,
    action: 'API_KEY_CREATED',
    resourceType: 'api_key',
    resourceId: newKey.id,
    newValue: { keyId: newKey.id, keyPrefix, targetUserId: userId },
    ipAddress: getClientIp(req),
  });

  res.status(201).json({
    data: {
      id: newKey.id,
      rawKey, // Shown only once
      keyPrefix: newKey.keyPrefix,
      createdAt: newKey.createdAt,
    },
  });
});

export default router;
