import { Request, Response, NextFunction } from 'express';
import { checkThreeTierRateLimit, isApproachingGlobalLimit } from '../utils/rateLimiter';
import { RateLimitError } from '../utils/errors';
import { prisma } from '../config/prisma';
import { enqueueEmail } from '../queue/emailQueue';
import { getRedis } from '../config/redis';

// Track warning email rate: one per tenant per hour
async function shouldSendWarningEmail(tenantId: string): Promise<boolean> {
  const redis = getRedis();
  const key = `warn:email:${tenantId}`;
  const result = await redis.set(key, '1', 'EX', 3600, 'NX');
  return result === 'OK';
}

export async function rateLimitMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  // Skip if not authenticated (auth middleware runs first)
  if (!req.tenantId) return next();

  const endpoint = `${req.method}:${req.route?.path ?? req.path}`;

  // Get per-endpoint config from DB (cached in a real system; simplified here)
  let endpointLimit: number | undefined;
  try {
    const config = await prisma.rateLimitConfig.findUnique({
      where: {
        tenantId_endpoint: { tenantId: req.tenantId, endpoint },
      },
    });
    endpointLimit = config?.limit;
  } catch {
    // Non-critical; fall back to defaults
  }

  const result = await checkThreeTierRateLimit({
    tenantId: req.tenantId,
    apiKeyId: req.apiKeyId,
    endpoint,
    endpointLimit,
  });

  // Set rate limit headers on every response
  res.setHeader('X-RateLimit-Limit', result.limit);
  res.setHeader('X-RateLimit-Remaining', result.remaining);
  res.setHeader('X-RateLimit-Reset', Math.ceil(Date.now() / 1000) + result.resetInSeconds);

  if (!result.allowed) {
    res.setHeader('Retry-After', result.resetInSeconds);
    throw new RateLimitError({
      tier: result.tier!,
      limit: result.limit,
      current: result.current,
      resetInSeconds: result.resetInSeconds,
    });
  }

  // Check if approaching global limit (80%) -> trigger warning email (max 1/hour)
  if (isApproachingGlobalLimit(result.current)) {
    shouldSendWarningEmail(req.tenantId).then(async (should) => {
      if (should) {
        const tenant = await prisma.tenant.findUnique({
          where: { id: req.tenantId },
          select: { name: true },
        });
        const owner = await prisma.user.findFirst({
          where: { tenantId: req.tenantId, role: 'OWNER' },
          select: { email: true, name: true },
        });

        if (tenant && owner) {
          const { RATE_LIMITS } = await import('../config');
          await enqueueEmail({
            tenantId: req.tenantId,
            recipient: owner.email,
            template: 'RATE_LIMIT_WARNING',
            templateVars: {
              tenantName: tenant.name,
              currentUsage: result.current,
              limit: result.limit,
              percentage: Math.round((result.current / result.limit) * 100),
              windowSecs: RATE_LIMITS.GLOBAL.windowSecs,
            },
          });
        }
      }
    }).catch(console.error);
  }

  next();
}
