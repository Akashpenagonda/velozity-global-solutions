import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { authenticate, requireRole } from '../../middleware/authenticate';
import { rateLimitMiddleware } from '../../middleware/rateLimit';
import { createAuditLog, getClientIp } from '../../utils/audit';
import { enqueueEmail } from '../../queue/emailQueue';
import { generateApiKey } from '../../utils/apiKey';
import { ConflictError, NotFoundError } from '../../utils/errors';

const router = Router();

router.use(authenticate);
router.use(rateLimitMiddleware);

/**
 * GET /tenants/me
 * Get current tenant info (scoped to resolved tenant from API key)
 */
router.get('/me', async (req: Request, res: Response) => {
  const tenant = await prisma.tenant.findUnique({
    where: { id: req.tenantId },
    select: {
      id: true,
      name: true,
      slug: true,
      createdAt: true,
      _count: {
        select: { users: true, apiKeys: true },
      },
    },
  });

  if (!tenant) throw new NotFoundError('Tenant');

  res.json({ data: tenant });
});

/**
 * POST /tenants/users/invite
 * Owner invites a new user to the tenant
 */
router.post('/users/invite', requireRole('OWNER'), async (req: Request, res: Response) => {
  const schema = z.object({
    email: z.string().email(),
    name: z.string().min(1).max(100),
    role: z.enum(['OWNER', 'MEMBER']).default('MEMBER'),
  });

  const { email, name, role } = schema.parse(req.body);

  // Check email uniqueness within tenant - scoped query
  const existing = await prisma.user.findFirst({
    where: {
      email,
      tenantId: req.tenantId,
    },
  });

  if (existing) {
    throw new ConflictError(`User with email ${email} already exists in this tenant`);
  }

  // Get inviter info
  const inviter = await prisma.user.findFirst({
    where: { id: req.userId, tenantId: req.tenantId },
  });

  const tenant = await prisma.tenant.findUnique({
    where: { id: req.tenantId },
  });

  // Create user and their first API key in a transaction
  const { rawKey, keyHash, keyPrefix } = await generateApiKey();

  const [newUser, newKey] = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        tenantId: req.tenantId,
        email,
        name,
        role,
      },
    });

    const key = await tx.apiKey.create({
      data: {
        tenantId: req.tenantId,
        userId: user.id,
        keyHash,
        keyPrefix,
        isActive: true,
      },
    });

    return [user, key];
  });

  // Audit log
  await createAuditLog({
    tenantId: req.tenantId,
    userId: req.userId,
    apiKeyId: req.apiKeyId,
    action: 'USER_INVITED',
    resourceType: 'user',
    resourceId: newUser.id,
    newValue: { email, name, role },
    ipAddress: getClientIp(req),
  });

  // Send invitation email (queued)
  await enqueueEmail({
    tenantId: req.tenantId,
    recipient: email,
    template: 'USER_INVITED',
    templateVars: {
      userName: name,
      tenantName: tenant?.name ?? 'your organisation',
      inviterName: inviter?.name ?? 'An admin',
      role,
    },
  });

  res.status(201).json({
    data: {
      user: {
        id: newUser.id,
        email: newUser.email,
        name: newUser.name,
        role: newUser.role,
        createdAt: newUser.createdAt,
      },
      apiKey: {
        id: newKey.id,
        rawKey, // Shown only once
        keyPrefix: newKey.keyPrefix,
      },
    },
  });
});

/**
 * GET /tenants/users
 * List users in current tenant (scoped)
 */
router.get('/users', async (req: Request, res: Response) => {
  const users = await prisma.user.findMany({
    where: { tenantId: req.tenantId }, // Always scoped to resolved tenant
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });

  res.json({ data: users });
});

/**
 * GET /tenants/users/:userId
 * Get a specific user (must belong to same tenant)
 */
router.get('/users/:userId', async (req: Request, res: Response) => {
  const user = await prisma.user.findFirst({
    where: {
      id: req.params.userId,
      tenantId: req.tenantId, // Tenant isolation enforced at query level
    },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      createdAt: true,
    },
  });

  // Not found OR belongs to different tenant - same error (avoid information leakage)
  if (!user) throw new NotFoundError('User');

  res.json({ data: user });
});

/**
 * PATCH /tenants/users/:userId
 * Update a user's role (Owner only)
 */
router.patch('/users/:userId', requireRole('OWNER'), async (req: Request, res: Response) => {
  const schema = z.object({
    role: z.enum(['OWNER', 'MEMBER']),
  });

  const { role } = schema.parse(req.body);

  // Verify user belongs to this tenant
  const existingUser = await prisma.user.findFirst({
    where: {
      id: req.params.userId,
      tenantId: req.tenantId,
    },
  });

  if (!existingUser) throw new NotFoundError('User');

  const updatedUser = await prisma.user.update({
    where: { id: existingUser.id },
    data: { role },
    select: { id: true, email: true, name: true, role: true, updatedAt: true },
  });

  await createAuditLog({
    tenantId: req.tenantId,
    userId: req.userId,
    apiKeyId: req.apiKeyId,
    action: 'USER_ROLE_UPDATED',
    resourceType: 'user',
    resourceId: existingUser.id,
    previousValue: { role: existingUser.role },
    newValue: { role },
    ipAddress: getClientIp(req),
  });

  res.json({ data: updatedUser });
});

export default router;
