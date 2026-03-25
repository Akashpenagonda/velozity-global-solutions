import { Router, Request, Response } from 'express';
import { prisma } from '../../config/prisma';
import { getRedis } from '../../config/redis';
import { internalAuth } from '../../middleware/internalAuth';
import { getQueueStats } from '../../queue/emailQueue';

const router = Router();

// All health routes require internal API key
router.use(internalAuth);

/**
 * GET /health
 * Returns system health: API, DB, Redis, queue depth, avg response time over last 60s.
 */
router.get('/', async (_req: Request, res: Response) => {
  const checks = await Promise.allSettled([
    prisma.$queryRaw`SELECT 1`,
    getRedis().ping(),
    getQueueStats(),
    prisma.requestMetric.aggregate({
      _avg: { responseTime: true },
      where: { createdAt: { gte: new Date(Date.now() - 60_000) } },
    }),
  ]);

  const dbOk = checks[0].status === 'fulfilled';
  const redisOk = checks[1].status === 'fulfilled';
  const queueStats = checks[2].status === 'fulfilled' ? checks[2].value : null;
  const avgResponseTime =
    checks[3].status === 'fulfilled' ? checks[3].value._avg.responseTime : null;

  const status = dbOk && redisOk ? 'healthy' : 'degraded';

  res.status(status === 'healthy' ? 200 : 503).json({
    status,
    timestamp: new Date().toISOString(),
    checks: {
      api: { status: 'ok' },
      database: {
        status: dbOk ? 'ok' : 'error',
        error: dbOk ? undefined : (checks[0] as PromiseRejectedResult).reason?.message,
      },
      redis: {
        status: redisOk ? 'ok' : 'error',
        error: redisOk ? undefined : (checks[1] as PromiseRejectedResult).reason?.message,
      },
      queue: queueStats
        ? {
            status: 'ok',
            pending: queueStats.waiting + queueStats.delayed,
            active: queueStats.active,
            failed: queueStats.failed,
            completed: queueStats.completed,
          }
        : { status: 'error' },
    },
    metrics: {
      avgResponseTimeMs: avgResponseTime ?? null,
    },
  });
});

export default router;
