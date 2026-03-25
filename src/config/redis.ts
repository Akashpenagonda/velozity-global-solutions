import IORedis from 'ioredis';
import { config } from '../config';

let redisInstance: IORedis | null = null;

export function getRedis(): IORedis {
  if (!redisInstance) {
    redisInstance = new IORedis(config.REDIS_URL, {
      maxRetriesPerRequest: null, // Required by Bull
      enableReadyCheck: false,
      lazyConnect: false,
    });

    redisInstance.on('error', (err) => {
      console.error('Redis connection error:', err);
    });

    redisInstance.on('connect', () => {
      console.log('✅ Redis connected');
    });
  }

  return redisInstance;
}

export async function closeRedis(): Promise<void> {
  if (redisInstance) {
    await redisInstance.quit();
    redisInstance = null;
  }
}
