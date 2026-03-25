# Velozity Global Solutions — Backend API

> Multi-Tenant REST API with Rate Limiting, Queue-Based Email Engine & Audit Trail

---

## Table of Contents

1. [Quick Start (Docker)](#quick-start-docker)
2. [Manual Setup](#manual-setup)
3. [Architecture & Design Decisions](#architecture--design-decisions)
4. [Sliding Window Rate Limiter](#sliding-window-rate-limiter)
5. [Audit Chain Mechanism](#audit-chain-mechanism)
6. [Email Queue Engine](#email-queue-engine)
7. [Tenant Isolation](#tenant-isolation)
8. [API Reference](#api-reference)
9. [Testing](#testing)
10. [Known Limitations](#known-limitations)
11. [Explanation (Assessment)](#explanation-assessment)

---

## Quick Start (Docker)

```bash
# Clone and start all services
git clone <repo-url>
cd velozity-global-solutions

cp .env.example .env
# Edit .env as needed (defaults work for Docker)

docker-compose up --build
```

This starts:
- **PostgreSQL 16** on port 5432
- **Redis 7** on port 6379
- **API** on port 3000 (runs migrations + seed automatically)

After startup, the seed output will display **API keys** for all seeded users. Copy these — raw keys are never stored.

---

## Manual Setup

```bash
npm install

# Configure environment
cp .env.example .env
# Edit DATABASE_URL, REDIS_URL, INTERNAL_API_KEY

# Generate Prisma client
npx prisma generate

# Run migrations (includes append-only trigger creation)
npx prisma migrate deploy

# Seed database (2 tenants, 3 users each, 10+ audit entries per tenant)
ts-node src/prisma/seed.ts

# Start development server
npm run dev
```

---

## Architecture & Design Decisions

### Framework: Express

**Chosen over Fastify** because:
- Larger ecosystem with broader TypeScript type support (e.g., `express-async-errors`)
- More familiar middleware pattern for complex multi-layer middleware (auth → rate limit → metrics)
- Fastify's plugin system adds complexity without meaningful performance benefit at this scale

`express-async-errors` eliminates boilerplate try/catch by propagating async errors to the global error handler automatically.

### Database: PostgreSQL with Prisma

**Prisma chosen over raw `pg`** because:
- Type-safe query builder with auto-completion prevents SQL injection at compile time
- Schema-as-code keeps migrations reviewable
- Query structure is fully visible (no hidden N+1 like Sequelize associations)
- All queries explicitly include `tenantId` in `where` clauses — Prisma does not generate cross-tenant queries

### Cache & Queue: Redis with Bull

**Bull chosen over BullMQ** because:
- More mature and battle-tested in production
- Excellent TypeScript types via `@types/bull`
- Built-in dead letter queue via `removeOnFail: false` and the `failed` event handler
- Exponential backoff configurable per queue, not per job

**Redis** is used for both rate limiting (sorted sets via Lua scripts) and the Bull queue backend, keeping infrastructure simple.

---

## Sliding Window Rate Limiter

### Algorithm

The rate limiter uses **Redis Sorted Sets** with timestamps as scores:

```
Key:   rl:global:{tenantId}
Score: Unix timestamp (ms) of each request
Value: Unique request identifier

On each request:
1. ZREMRANGEBYSCORE key -inf (now - windowMs)   → prune expired entries
2. ZCARD key                                     → count current window
3. If count < limit: ZADD key now member         → record request
4. PEXPIRE key windowMs                          → auto-cleanup
```

Steps 1–4 execute atomically in a **Lua script** to prevent race conditions between concurrent requests.

### Why Sliding ≠ Fixed

A fixed window resets at a fixed boundary (e.g., every 60 seconds from the minute). This allows a **boundary burst**:

```
Fixed window, limit=1000, window=60s:
  t=59s: 1000 requests ✅
  t=60s: window resets → 1000 more requests ✅
  = 2000 requests in 1 second (2× limit)
```

The sliding window evaluates `[now - 60s, now]` on every request:

```
Sliding window, limit=1000, window=60s:
  t=59s: 1000 requests ✅ (fills window)
  t=60s: previous 1000 still in [0s, 60s] window → blocked ❌
  = Never more than 1000 requests in any 60s span
```

### Three-Tier Hierarchy

| Tier | Scope | Limit | Window |
|------|-------|-------|--------|
| Burst | Per API key | 50 req | 5 seconds |
| Global | Per tenant | 1000 req | 60 seconds |
| Endpoint | Per tenant + route | Configurable | 60 seconds |

Tiers are checked in order (burst → global → endpoint). A request must pass all three. Rate limit headers (`X-RateLimit-*`) reflect the **global tier** limits on every response.

---

## Audit Chain Mechanism

### Chain Hash Algorithm

Each audit log entry stores a `chainHash` computed as:

```
chainHash[N] = SHA-256(
  JSON.stringify({
    tenantId, userId, apiKeyId,
    action, resourceType, resourceId,
    previousValue, newValue,
    ipAddress, sequenceNum,
    previousHash: chainHash[N-1]   ← key chain dependency
  })
)
```

The first entry uses `previousHash = "000...0"` (64 zeros, genesis hash).

### Tamper Evidence Property

Because each hash includes the **previous hash**, the chain is a one-way linked structure:

```
entry[1]: hash = H(content[1] + "000...0")
entry[2]: hash = H(content[2] + hash[1])
entry[3]: hash = H(content[3] + hash[2])
...
```

If entry[2] is modified, `hash[2]` changes. But entry[3] was computed using the **original** `hash[2]`, so entry[3]'s stored hash no longer matches the recomputed value. The break propagates through every subsequent entry.

### Append-Only Enforcement

The database trigger prevents UPDATE and DELETE on `audit_logs`:

```sql
CREATE OR REPLACE FUNCTION prevent_audit_log_modification()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are append-only.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_no_update
  BEFORE UPDATE ON audit_logs FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_modification();

CREATE TRIGGER audit_logs_no_delete
  BEFORE DELETE ON audit_logs FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_modification();
```

Even with direct database access, modifications are rejected at the storage engine level. The trigger is defined in `prisma/migrations/001_init/migration.sql`.

### Verification Endpoint

`GET /audit/verify` recomputes the entire chain from genesis and compares each stored hash to the recomputed value. It returns the first entry where the chain breaks (if any).

---

## Email Queue Engine

### Architecture

```
API Handler
    │
    ▼
EmailLog (DB) ── status=PENDING
    │
    ▼
Bull Queue (Redis-backed)
    │
    ├─ Worker processes job
    │       │
    │       ├─ success → EmailLog status=SENT, previewUrl stored
    │       │
    │       └─ failure → retry with exponential backoff (2s, 4s, 8s)
    │                   after 3 attempts → status=DEAD_LETTERED
    │
    └─ Delivery log always updated (attempt count, error)
```

### Email Templates

Templates are **pure functions** that take typed variables and return `{ subject, body }`. They are completely separate from the sending logic in `emailQueue.ts`:

```typescript
// emailTemplates.ts — structure only, no transport
const templates = {
  USER_INVITED: (vars: UserInvitedVars): EmailTemplate => ({ subject: '...', body: '...' }),
  API_KEY_ROTATED: (vars: ApiKeyRotatedVars): EmailTemplate => ({ ... }),
  RATE_LIMIT_WARNING: (vars: RateLimitWarningVars): EmailTemplate => ({ ... }),
};
```

### Dead Letter Queue

Failed jobs (after 3 retries) are not deleted from Redis (`removeOnFail: false`). The `failed` event handler marks them `DEAD_LETTERED` in the database. Failed jobs can be inspected via the Bull queue directly or by querying `email_logs` where `status = 'DEAD_LETTERED'`.

### Test SMTP

Nodemailer auto-creates an [Ethereal](https://ethereal.email) test account at startup if no SMTP credentials are provided. The preview URL for each sent email is logged to console and stored in `email_logs.preview_url`.

---

## Tenant Isolation

### The Core Principle

Tenant context is **derived exclusively from the API key**, never from user-submitted data:

```typescript
// ✅ CORRECT: tenantId from resolved API key
const data = await prisma.user.findMany({
  where: { tenantId: req.tenantId }  // req.tenantId set by auth middleware
});

// ❌ WRONG (not in this codebase): tenantId from request body
const data = await prisma.user.findMany({
  where: { tenantId: req.body.tenantId }  // attacker can forge this
});
```

### Enforcement at Query Level

Every database query that accesses tenant data includes `tenantId: req.tenantId` in the `where` clause. This is not just middleware gating — even if middleware were bypassed, a cross-tenant query would return zero results because the data simply wouldn't match.

For resource lookups (e.g., `GET /tenants/users/:userId`), we use `findFirst` with both `id` and `tenantId`:

```typescript
const user = await prisma.user.findFirst({
  where: {
    id: req.params.userId,
    tenantId: req.tenantId,  // Tenant B's user returns null for Tenant A's request
  },
});
if (!user) throw new NotFoundError('User');
// Returns 404 — doesn't leak that the user exists in another tenant
```

This means a user from Tenant A cannot even confirm whether a resource ID exists in Tenant B — they get a 404, not a 403.

---

## API Reference

See `openapi.yaml` for the full OpenAPI 3.0 specification. Import into Postman or view in [Swagger UI](https://editor.swagger.io).

### Key Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/auth/keys/rotate` | Bearer (Owner) | Rotate API key with 15min grace |
| `GET` | `/auth/keys` | Bearer | List current user's keys |
| `POST` | `/auth/keys` | Bearer (Owner) | Create key for another user |
| `GET` | `/tenants/me` | Bearer | Current tenant info |
| `GET` | `/tenants/users` | Bearer | List tenant users |
| `POST` | `/tenants/users/invite` | Bearer (Owner) | Invite user + create key |
| `GET` | `/tenants/users/:id` | Bearer | Get specific user |
| `PATCH` | `/tenants/users/:id` | Bearer (Owner) | Update user role |
| `GET` | `/audit` | Bearer | Query audit logs (cursor-paged) |
| `GET` | `/audit/verify` | Bearer | Verify chain integrity |
| `GET` | `/health` | Internal Key | System health |
| `GET` | `/metrics` | Internal Key | Per-tenant usage stats |

---

## Testing

```bash
# All tests
npm test

# With coverage
npm run test:coverage

# Specific test file
npm test -- tests/auditChain.test.ts
npm test -- tests/rateLimiter.test.ts
```

The two integration test suites cover the highest-risk areas:

1. **`tests/rateLimiter.test.ts`** — Sliding window correctness, boundary behavior, atomicity
2. **`tests/auditChain.test.ts`** — Hash computation, chain verification, tamper detection

---

## Known Limitations

1. **API key lookup uses argon2 verify in a loop** — With many keys sharing the same prefix (rare), this is O(n). In production, consider storing a fast lookup token (e.g., HMAC-SHA256 of raw key) alongside the argon2 hash for O(1) lookup before expensive verify.

2. **In-memory key cache** — The `authenticate` middleware caches verified keys in a `Map` with 30s TTL. This is per-process and won't invalidate across multiple API instances. A Redis-backed distributed cache should replace this in a multi-replica deployment.

3. **Audit chain verification is O(n)** — Full chain recomputation is linear in the number of entries. For tenants with millions of audit logs, this endpoint will be slow. Mitigation: checkpoint hashes every N entries (e.g., every 1000) and verify in segments.

4. **Rate limit endpoint config is queried per request** — `rateLimitConfig` is fetched from the database on every request. This should be cached in Redis with a short TTL (e.g., 60 seconds) in production.

5. **No refresh token / session mechanism** — The system is API-key-only. For user-facing applications, an OAuth 2.0 or JWT layer would be appropriate.

6. **Email test transport** — Ethereal SMTP is for development only. Production deployments should configure a real transactional email provider (SendGrid, Postmark, SES).

---

## Explanation (Assessment)

**Hardest problem solved:** The sliding window rate limiter's atomicity. A naive implementation checks the count then adds the entry — but two concurrent requests can both read count=99 (under limit=100) and both add entries, resulting in 101 total. The solution is a Lua script executed atomically in Redis: prune, count, and conditionally add happen in a single transaction. Redis executes Lua scripts as a single atomic operation, eliminating the race condition entirely.

**Tenant isolation at the query level:** Every Prisma query that accesses tenant-owned data includes `tenantId: req.tenantId` in the `where` clause, where `req.tenantId` is set exclusively by the API key resolution in the auth middleware. The critical property is that `req.tenantId` is **never read from the request body or query parameters** — it is always derived from the cryptographically verified API key. For individual resource lookups, I use `findFirst({ where: { id: resourceId, tenantId: req.tenantId } })` rather than `findUnique({ where: { id: resourceId } })` followed by a tenantId check. This is the correct pattern: it ensures the DB query itself can never return cross-tenant data, regardless of any other logic failures.

**One thing I'd do differently:** I'd add a Redis-backed distributed cache for resolved API keys instead of the in-memory Map. In a horizontally scaled deployment, each instance maintains its own cache — a key rotated on one instance stays valid on others until their local cache expires (up to 30 seconds). A shared Redis cache with key invalidation on rotation would fix this and maintain the 15-minute grace period correctly across all instances.
