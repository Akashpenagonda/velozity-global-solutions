import { createApp } from './app';
import { config } from './config';
import { prisma } from './config/prisma';
import { getRedis } from './config/redis';
import { getEmailQueue } from './queue/emailQueue';

async function main() {
  // Ensure DB and Redis connections are established
  await prisma.$connect();
  console.log('✅ Database connected');

  getRedis(); // Initialise Redis singleton
  getEmailQueue(); // Start email queue worker

  const app = createApp();

  const server = app.listen(config.PORT, () => {
    console.log(`🚀 Velozity API running on port ${config.PORT} [${config.NODE_ENV}]`);
  });

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received. Shutting down gracefully...`);
    server.close(async () => {
      await prisma.$disconnect();
      const { closeRedis } = await import('./config/redis');
      await closeRedis();
      console.log('💤 Server closed');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
