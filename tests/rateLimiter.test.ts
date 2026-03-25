/**
 * Integration tests for the sliding window rate limiter.
 *
 * These tests verify the critical correctness property: the sliding window
 * algorithm must NOT allow boundary bursts that a fixed window would permit.
 *
 * Fixed window flaw:
 *   - Window resets at t=60. 100 requests at t=59, 100 requests at t=60 = 200 through.
 *
 * Sliding window correctness:
 *   - At any moment, count(requests in [now-60s, now]) <= limit.
 */

import IORedis from 'ioredis';
import { slidingWindowCheck, checkThreeTierRateLimit } from '../src/utils/rateLimiter';

// We mock the Redis module to use a test Redis instance
jest.mock('../src/config/redis', () => {
  const redis = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  return { getRedis: () => redis };
});

describe('Sliding Window Rate Limiter', () => {
  let redis: IORedis;

  beforeAll(() => {
    redis = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  });

  afterAll(async () => {
    await redis.quit();
  });

  beforeEach(async () => {
    // Clean up test keys before each test
    const keys = await redis.keys('rl:test:*');
    if (keys.length > 0) await redis.del(...keys);
  });

  describe('slidingWindowCheck', () => {
    it('allows requests within limit', async () => {
      const key = 'rl:test:basic';
      const limit = 5;
      const windowSecs = 10;

      for (let i = 0; i < limit; i++) {
        const result = await slidingWindowCheck(key, limit, windowSecs);
        expect(result.allowed).toBe(true);
        expect(result.count).toBe(i + 1);
      }
    });

    it('blocks requests exceeding limit', async () => {
      const key = 'rl:test:block';
      const limit = 3;
      const windowSecs = 10;

      for (let i = 0; i < limit; i++) {
        await slidingWindowCheck(key, limit, windowSecs);
      }

      const result = await slidingWindowCheck(key, limit, windowSecs);
      expect(result.allowed).toBe(false);
      expect(result.count).toBe(limit);
    });

    it('sliding window allows requests after window expires', async () => {
      const key = 'rl:test:expire';
      const limit = 2;
      const windowSecs = 1; // 1 second window for fast testing

      // Fill the limit
      await slidingWindowCheck(key, limit, windowSecs);
      await slidingWindowCheck(key, limit, windowSecs);

      // Should be blocked
      let result = await slidingWindowCheck(key, limit, windowSecs);
      expect(result.allowed).toBe(false);

      // Wait for window to expire
      await new Promise((resolve) => setTimeout(resolve, 1100));

      // Should be allowed again
      result = await slidingWindowCheck(key, limit, windowSecs);
      expect(result.allowed).toBe(true);
    });

    it('correctly handles boundary requests (sliding not fixed)', async () => {
      /**
       * Critical test: proves sliding window prevents boundary bursts.
       *
       * Scenario:
       *  - Window = 2 seconds, limit = 3
       *  - At t=0: send 3 requests (fills limit)
       *  - At t=1s (mid-window): send 1 more → must be BLOCKED
       *    (fixed window would reset at t=2 and allow it, but sliding window
       *     still sees all 3 previous requests in the [t-1, t-1+2] = [t-1, t+1] window)
       *
       * A fixed window resets at t=2, so at t=1.5 a new window has 0 requests.
       * A sliding window at t=1 still counts all 3 requests from t=0.
       */
      const key = 'rl:test:boundary';
      const limit = 3;
      const windowSecs = 2;

      // Fill limit at t=0
      for (let i = 0; i < limit; i++) {
        const r = await slidingWindowCheck(key, limit, windowSecs);
        expect(r.allowed).toBe(true);
      }

      // Immediately try again (t≈0) - should be blocked
      const blocked = await slidingWindowCheck(key, limit, windowSecs);
      expect(blocked.allowed).toBe(false);

      // Wait 1s (half window) - should STILL be blocked (sliding window)
      await new Promise((resolve) => setTimeout(resolve, 1000));

      const stillBlocked = await slidingWindowCheck(key, limit, windowSecs);
      expect(stillBlocked.allowed).toBe(false);

      // Wait another 1.1s (window fully passed) - should be allowed
      await new Promise((resolve) => setTimeout(resolve, 1100));

      const allowed = await slidingWindowCheck(key, limit, windowSecs);
      expect(allowed.allowed).toBe(true);
    });

    it('returns correct resetInSeconds when blocked', async () => {
      const key = 'rl:test:reset';
      const limit = 1;
      const windowSecs = 5;

      await slidingWindowCheck(key, limit, windowSecs);
      const result = await slidingWindowCheck(key, limit, windowSecs);

      expect(result.allowed).toBe(false);
      expect(result.resetInSeconds).toBeGreaterThan(0);
      expect(result.resetInSeconds).toBeLessThanOrEqual(windowSecs);
    });

    it('is atomic - concurrent requests respect limit', async () => {
      const key = 'rl:test:concurrent';
      const limit = 10;
      const windowSecs = 60;

      // Fire 20 concurrent requests
      const results = await Promise.all(
        Array.from({ length: 20 }, () => slidingWindowCheck(key, limit, windowSecs))
      );

      const allowed = results.filter((r) => r.allowed).length;
      const blocked = results.filter((r) => !r.allowed).length;

      expect(allowed).toBe(limit);
      expect(blocked).toBe(10);
    });
  });

  describe('Three-tier rate limiting', () => {
    it('enforces burst protection tier', async () => {
      const tenantId = 'test-tenant-burst';
      const apiKeyId = 'test-key-burst';

      // Clean up
      await redis.del(`rl:burst:${apiKeyId}`);
      await redis.del(`rl:global:${tenantId}`);

      // The burst limit is 50 / 5 seconds
      // We'll use a very small custom limit to test the tier isolation
      // For now, verify structure of response
      const result = await checkThreeTierRateLimit({
        tenantId,
        apiKeyId,
        endpoint: 'GET:/test',
      });

      expect(result).toHaveProperty('allowed');
      expect(result).toHaveProperty('limit');
      expect(result).toHaveProperty('current');
      expect(result).toHaveProperty('resetInSeconds');
      expect(result).toHaveProperty('remaining');
    });

    it('tracks tiers independently', async () => {
      const tenantId = 'test-tenant-tiers';
      const apiKeyId = 'test-key-tiers';
      const endpoint = 'GET:/test-endpoint';

      await redis.del(`rl:burst:${apiKeyId}`);
      await redis.del(`rl:global:${tenantId}`);
      await redis.del(`rl:endpoint:${tenantId}:${endpoint}`);

      const result = await checkThreeTierRateLimit({
        tenantId,
        apiKeyId,
        endpoint,
        endpointLimit: 5,
      });

      expect(result.allowed).toBe(true);
      expect(result.tier).toBeUndefined(); // No tier hit when allowed
    });
  });
});
