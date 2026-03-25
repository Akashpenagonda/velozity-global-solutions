import { Request, Response, NextFunction } from 'express';
import argon2 from 'argon2';
import { prisma } from '../config/prisma';
import { UnauthorizedError, ForbiddenError } from '../utils/errors';
import { UserRole } from '@prisma/client';

// Extend Express Request to include tenant context
declare global {
  namespace Express {
    interface Request {
      tenantId: string;
      userId: string;
      apiKeyId: string;
      userRole: UserRole;
    }
  }
}

// Cache verified keys to avoid bcrypt on every request (with short TTL)
// In production, use Redis for distributed caching
const keyCache = new Map<string, { tenantId: string; userId: string; apiKeyId: string; role: UserRole; expiresAt: number }>();
const CACHE_TTL_MS = 30_000; // 30 seconds

/**
 * Resolves tenant context from API key.
 *
 * Security design:
 * - Tenant context is derived ONLY from the API key - never from user-supplied tenant ID
 * - This prevents cross-tenant attacks where a user submits a different tenantId
 * - All subsequent DB queries use this resolved tenantId
 */
export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new UnauthorizedError('Missing or invalid Authorization header');
  }

  const rawKey = authHeader.substring(7);

  if (!rawKey) {
    throw new UnauthorizedError('API key is required');
  }

  // Check cache first
  const cached = keyCache.get(rawKey);
  if (cached && cached.expiresAt > Date.now()) {
    req.tenantId = cached.tenantId;
    req.userId = cached.userId;
    req.apiKeyId = cached.apiKeyId;
    req.userRole = cached.role;
    return next();
  }

  // Find all active API keys for tenant matching
  // We store key prefix (first 8 chars) for fast lookup before bcrypt comparison
  const keyPrefix = rawKey.substring(0, 8);

  const candidates = await prisma.apiKey.findMany({
    where: {
      keyPrefix,
      isActive: true,
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: new Date() } },
      ],
    },
    include: {
      user: { select: { id: true, tenantId: true, role: true } },
    },
  });

  if (candidates.length === 0) {
    throw new UnauthorizedError('Invalid API key');
  }

  // Verify against each candidate (usually just one)
  let matchedKey: typeof candidates[0] | null = null;
  for (const candidate of candidates) {
    try {
      const valid = await argon2.verify(candidate.keyHash, rawKey);
      if (valid) {
        matchedKey = candidate;
        break;
      }
    } catch {
      // Continue to next candidate
    }
  }

  if (!matchedKey) {
    throw new UnauthorizedError('Invalid API key');
  }

  // Tenant context is derived from the API key, not from request body/params
  req.tenantId = matchedKey.user.tenantId;
  req.userId = matchedKey.user.id;
  req.apiKeyId = matchedKey.id;
  req.userRole = matchedKey.user.role;

  // Cache the result
  keyCache.set(rawKey, {
    tenantId: matchedKey.user.tenantId,
    userId: matchedKey.user.id,
    apiKeyId: matchedKey.id,
    role: matchedKey.user.role,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });

  next();
}

export function requireRole(...roles: UserRole[]) {
  return (_req: Request, _res: Response, next: NextFunction): void => {
    if (!roles.includes(_req.userRole)) {
      throw new ForbiddenError(
        `This action requires one of the following roles: ${roles.join(', ')}`
      );
    }
    next();
  };
}

export function invalidateKeyCache(rawKey: string): void {
  keyCache.delete(rawKey);
}
