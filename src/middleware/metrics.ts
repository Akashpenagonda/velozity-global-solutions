import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/prisma';

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startTime = Date.now();

  res.on('finish', () => {
    if (!req.tenantId) return;

    const responseTime = Date.now() - startTime;
    const endpoint = `${req.method}:${req.route?.path ?? req.path}`;

    // Fire and forget - non-critical
    prisma.requestMetric.create({
      data: {
        tenantId: req.tenantId,
        endpoint,
        method: req.method,
        statusCode: res.statusCode,
        responseTime,
      },
    }).catch(() => {});
  });

  next();
}
