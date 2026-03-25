import 'express-async-errors';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';

import { errorHandler } from './utils/errors';
import { metricsMiddleware } from './middleware/metrics';

import authRoutes from './modules/auth/auth.routes';
import tenantRoutes from './modules/tenants/tenants.routes';
import auditRoutes from './modules/audit/audit.routes';
import healthRoutes from './modules/health/health.routes';
import metricsRoutes from './modules/health/metrics.routes';

export function createApp(): express.Application {
  const app = express();

  // Security headers
  app.use(helmet());

  // CORS
  app.use(cors());

  // Body parsing
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Request logging
  app.use(morgan('combined'));

  // Metrics tracking (after auth middleware attaches tenantId)
  app.use(metricsMiddleware);

  // Routes
  app.use('/auth', authRoutes);
  app.use('/tenants', tenantRoutes);
  app.use('/audit', auditRoutes);
  app.use('/health', healthRoutes);
  app.use('/metrics', metricsRoutes); // GET /metrics → metrics.routes.ts GET /

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'The requested endpoint does not exist',
      },
    });
  });

  // Global error handler (must be last)
  app.use(errorHandler);

  return app;
}
