import { getRedis } from '../config/redis';
import { RATE_LIMITS, RATE_LIMIT_WARNING_THRESHOLD } from '../config';
import { RateLimitDetails } from './errors';

export interface RateLimitResult {
  allowed: boolean;
  tier?: 'global' | 'endpoint' | 'burst';
  limit: number;
  current: number;
  resetInSeconds: number;
  remaining: number;
}

/**
 * Sliding window rate limiter using Redis sorted sets.
 *
 * Algorithm:
 * 1. Each request is stored as a member in a sorted set with timestamp as score
 * 2. Old entries outside the window are pruned on every request
 * 3. The count is the number of remaining entries (requests in window)
 *
 * This gives a true sliding window, unlike fixed window which resets at intervals.
 * Fixed window allows burst at boundary (e.g., 1000 at 11:59:59 + 1000 at 12:00:00).
 * Sliding window prevents this by always looking back exactly `windowSecs` from NOW.
 */
export async function slidingWindowCheck(
  key: string,
  limit: number,
  windowSecs: number
): Promise<{ allowed: boolean; count: number; resetInSeconds: number }> {
  const redis = getRedis();
  const now = Date.now();
  const windowMs = windowSecs * 1000;
  const windowStart = now - windowMs;

  // Lua script for atomic sliding window check
  // This ensures no race conditions between check and increment
  const luaScript = `
    local key = KEYS[1]
    local now = tonumber(ARGV[1])
    local window_start = tonumber(ARGV[2])
    local limit = tonumber(ARGV[3])
    local window_ms = tonumber(ARGV[4])
    local member = ARGV[5]

    -- Remove expired entries (outside sliding window)
    redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)

    -- Count current requests in window
    local count = redis.call('ZCARD', key)

    if count < limit then
      -- Add current request with timestamp as score
      redis.call('ZADD', key, now, member)
      -- Set TTL to window size (cleanup)
      redis.call('PEXPIRE', key, window_ms + 1000)
      return {1, count + 1}
    else
      return {0, count}
    end
  `;

  const member = `${now}-${Math.random()}`;
  const result = await redis.eval(
    luaScript,
    1,
    key,
    now.toString(),
    windowStart.toString(),
    limit.toString(),
    windowMs.toString(),
    member
  ) as [number, number];

  const allowed = result[0] === 1;
  const count = result[1];

  // Calculate reset: time until oldest entry falls out of window
  let resetInSeconds = windowSecs;
  if (!allowed) {
    const oldest = await redis.zrange(key, 0, 0, 'WITHSCORES');
    if (oldest.length >= 2) {
      const oldestTs = parseInt(oldest[1]);
      resetInSeconds = Math.ceil((oldestTs + windowMs - now) / 1000);
    }
  }

  return { allowed, count, resetInSeconds };
}

export interface ThreeTierCheckOptions {
  tenantId: string;
  apiKeyId: string;
  endpoint: string;
  endpointLimit?: number;
}

export async function checkThreeTierRateLimit(
  opts: ThreeTierCheckOptions
): Promise<RateLimitResult> {
  const { tenantId, apiKeyId, endpoint, endpointLimit } = opts;

  // Tier 1: Burst protection (50 req / 5 sec per API key)
  const burstKey = `rl:burst:${apiKeyId}`;
  const burstResult = await slidingWindowCheck(
    burstKey,
    RATE_LIMITS.BURST.limit,
    RATE_LIMITS.BURST.windowSecs
  );

  if (!burstResult.allowed) {
    return {
      allowed: false,
      tier: 'burst',
      limit: RATE_LIMITS.BURST.limit,
      current: burstResult.count,
      resetInSeconds: burstResult.resetInSeconds,
      remaining: 0,
    };
  }

  // Tier 2: Global tenant limit (1000 req / 60 sec per tenant)
  const globalKey = `rl:global:${tenantId}`;
  const globalResult = await slidingWindowCheck(
    globalKey,
    RATE_LIMITS.GLOBAL.limit,
    RATE_LIMITS.GLOBAL.windowSecs
  );

  if (!globalResult.allowed) {
    return {
      allowed: false,
      tier: 'global',
      limit: RATE_LIMITS.GLOBAL.limit,
      current: globalResult.count,
      resetInSeconds: globalResult.resetInSeconds,
      remaining: 0,
    };
  }

  // Tier 3: Per-endpoint limit
  const epLimit = endpointLimit ?? RATE_LIMITS.ENDPOINT_DEFAULTS.limit;
  const endpointKey = `rl:endpoint:${tenantId}:${endpoint}`;
  const endpointResult = await slidingWindowCheck(
    endpointKey,
    epLimit,
    RATE_LIMITS.ENDPOINT_DEFAULTS.windowSecs
  );

  if (!endpointResult.allowed) {
    return {
      allowed: false,
      tier: 'endpoint',
      limit: epLimit,
      current: endpointResult.count,
      resetInSeconds: endpointResult.resetInSeconds,
      remaining: 0,
    };
  }

  const remaining = Math.min(
    RATE_LIMITS.GLOBAL.limit - globalResult.count,
    epLimit - endpointResult.count,
    RATE_LIMITS.BURST.limit - burstResult.count
  );

  return {
    allowed: true,
    limit: RATE_LIMITS.GLOBAL.limit,
    current: globalResult.count,
    resetInSeconds: RATE_LIMITS.GLOBAL.windowSecs,
    remaining,
  };
}

export function isApproachingGlobalLimit(current: number): boolean {
  return current / RATE_LIMITS.GLOBAL.limit >= RATE_LIMIT_WARNING_THRESHOLD;
}

export async function getGlobalUsage(tenantId: string): Promise<number> {
  const redis = getRedis();
  const now = Date.now();
  const windowStart = now - RATE_LIMITS.GLOBAL.windowSecs * 1000;
  const key = `rl:global:${tenantId}`;

  // Prune expired and count
  await redis.zremrangebyscore(key, '-inf', windowStart);
  return redis.zcard(key);
}
