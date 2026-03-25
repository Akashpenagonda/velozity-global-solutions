import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { internalAuth } from '../../middleware/internalAuth';

const router = Router();

// Requires internal API key
router.use(internalAuth);

/**
 * GET /metrics
 * Per-tenant usage stats for the current billing period (calendar month).
 * Includes: total requests, requests by endpoint, rate limit breach count, email delivery success rate.
 */
router.get('/', async (req: Request, res: Response) => {
  const schema = z.object({
    tenantId: z.string().uuid().optional(),
  });

  const { tenantId } = schema.parse(req.query);

  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  startOfMonth.setHours(0, 0, 0, 0);

  const tenantsFilter = tenantId ? { id: tenantId } : {};
  const tenants = await prisma.tenant.findMany({
    where: tenantsFilter,
    select: { id: true, name: true, slug: true },
  });

  const metricsPerTenant = await Promise.all(
    tenants.map(async (tenant) => {
      const [totalRequests, requestsByEndpoint, rateLimitBreaches, emailStats] =
        await Promise.all([
          prisma.requestMetric.count({
            where: { tenantId: tenant.id, createdAt: { gte: startOfMonth } },
          }),
          prisma.requestMetric.groupBy({
            by: ['endpoint'],
            where: { tenantId: tenant.id, createdAt: { gte: startOfMonth } },
            _count: { id: true },
            orderBy: { _count: { id: 'desc' } },
            take: 20,
          }),
          prisma.requestMetric.count({
            where: {
              tenantId: tenant.id,
              statusCode: 429,
              createdAt: { gte: startOfMonth },
            },
          }),
          prisma.emailLog.groupBy({
            by: ['status'],
            where: { tenantId: tenant.id, createdAt: { gte: startOfMonth } },
            _count: { id: true },
          }),
        ]);

      const emailTotal = emailStats.reduce((sum, s) => sum + s._count.id, 0);
      const emailSent = emailStats.find((s) => s.status === 'SENT')?._count.id ?? 0;
      const emailSuccessRate =
        emailTotal > 0 ? Math.round((emailSent / emailTotal) * 100) : 100;

      return {
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
        billingPeriod: { from: startOfMonth.toISOString(), to: new Date().toISOString() },
        totalRequests,
        requestsByEndpoint: requestsByEndpoint.map((r) => ({
          endpoint: r.endpoint,
          count: r._count.id,
        })),
        rateLimitBreaches,
        email: {
          total: emailTotal,
          sent: emailSent,
          successRate: `${emailSuccessRate}%`,
        },
      };
    })
  );

  res.json({ data: metricsPerTenant });
});

export default router;
