import { PrismaClient } from '@prisma/client';
import argon2 from 'argon2';
import { randomBytes } from 'crypto';
import { computeChainHash, AUDIT_GENESIS_HASH } from '../utils/chainHash';

const prisma = new PrismaClient();

const API_KEY_PREFIX = 'vgk';

async function generateKey(): Promise<{ rawKey: string; keyHash: string; keyPrefix: string }> {
  const randomPart = randomBytes(32).toString('base64url');
  const rawKey = `${API_KEY_PREFIX}_${randomPart}`;
  const keyPrefix = rawKey.substring(0, 8);
  const keyHash = await argon2.hash(rawKey, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
  });
  return { rawKey, keyHash, keyPrefix };
}

const GENESIS_HASH = AUDIT_GENESIS_HASH;

async function main() {
  console.log('🌱 Seeding database...');

  // Clean up existing data
  await prisma.auditLog.deleteMany();
  await prisma.emailLog.deleteMany();
  await prisma.apiKey.deleteMany();
  await prisma.rateLimitConfig.deleteMany();
  await prisma.requestMetric.deleteMany();
  await prisma.user.deleteMany();
  await prisma.tenant.deleteMany();

  // ─── Tenant 1: Acme Corp ───────────────────────────────────────────
  const tenant1 = await prisma.tenant.create({
    data: { name: 'Acme Corp', slug: 'acme-corp' },
  });

  const acmeOwner = await prisma.user.create({
    data: { tenantId: tenant1.id, email: 'owner@acme.com', name: 'Alice Owner', role: 'OWNER' },
  });
  const acmeMember1 = await prisma.user.create({
    data: { tenantId: tenant1.id, email: 'bob@acme.com', name: 'Bob Member', role: 'MEMBER' },
  });
  const acmeMember2 = await prisma.user.create({
    data: { tenantId: tenant1.id, email: 'carol@acme.com', name: 'Carol Member', role: 'MEMBER' },
  });

  const acmeOwnerKey = await generateKey();
  const acmeMember1Key = await generateKey();
  const acmeMember2Key = await generateKey();

  const acmeOwnerApiKey = await prisma.apiKey.create({
    data: { tenantId: tenant1.id, userId: acmeOwner.id, keyHash: acmeOwnerKey.keyHash, keyPrefix: acmeOwnerKey.keyPrefix, isActive: true },
  });
  const acmeMember1ApiKey = await prisma.apiKey.create({
    data: { tenantId: tenant1.id, userId: acmeMember1.id, keyHash: acmeMember1Key.keyHash, keyPrefix: acmeMember1Key.keyPrefix, isActive: true },
  });
  const acmeMember2ApiKey = await prisma.apiKey.create({
    data: { tenantId: tenant1.id, userId: acmeMember2.id, keyHash: acmeMember2Key.keyHash, keyPrefix: acmeMember2Key.keyPrefix, isActive: true },
  });

  // ─── Tenant 2: Globex Inc ──────────────────────────────────────────
  const tenant2 = await prisma.tenant.create({
    data: { name: 'Globex Inc', slug: 'globex-inc' },
  });

  const globexOwner = await prisma.user.create({
    data: { tenantId: tenant2.id, email: 'owner@globex.com', name: 'Dave Owner', role: 'OWNER' },
  });
  const globexMember1 = await prisma.user.create({
    data: { tenantId: tenant2.id, email: 'eve@globex.com', name: 'Eve Member', role: 'MEMBER' },
  });
  const globexMember2 = await prisma.user.create({
    data: { tenantId: tenant2.id, email: 'frank@globex.com', name: 'Frank Member', role: 'MEMBER' },
  });

  const globexOwnerKey = await generateKey();
  const globexMember1Key = await generateKey();
  const globexMember2Key = await generateKey();

  const globexOwnerApiKey = await prisma.apiKey.create({
    data: { tenantId: tenant2.id, userId: globexOwner.id, keyHash: globexOwnerKey.keyHash, keyPrefix: globexOwnerKey.keyPrefix, isActive: true },
  });
  const globexMember1ApiKey = await prisma.apiKey.create({
    data: { tenantId: tenant2.id, userId: globexMember1.id, keyHash: globexMember1Key.keyHash, keyPrefix: globexMember1Key.keyPrefix, isActive: true },
  });
  await prisma.apiKey.create({
    data: { tenantId: tenant2.id, userId: globexMember2.id, keyHash: globexMember2Key.keyHash, keyPrefix: globexMember2Key.keyPrefix, isActive: true },
  });

  // ─── Pre-seeded Audit Logs with valid chain (min 10 entries each) ──
  type AuditSeed = {
    tenantId: string;
    userId?: string;
    apiKeyId?: string;
    action: string;
    resourceType: string;
    resourceId?: string;
    previousValue: Record<string, unknown> | undefined;
    newValue: Record<string, unknown> | undefined;
    ipAddress: string;
  };

  const acmeLogs: AuditSeed[] = [
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'USER_CREATED', resourceType: 'user', resourceId: acmeOwner.id, previousValue: undefined, newValue: { email: acmeOwner.email, role: 'OWNER' }, ipAddress: '192.168.1.1' },
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'USER_INVITED', resourceType: 'user', resourceId: acmeMember1.id, previousValue: undefined, newValue: { email: acmeMember1.email, role: 'MEMBER' }, ipAddress: '192.168.1.1' },
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'USER_INVITED', resourceType: 'user', resourceId: acmeMember2.id, previousValue: undefined, newValue: { email: acmeMember2.email, role: 'MEMBER' }, ipAddress: '192.168.1.1' },
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'API_KEY_CREATED', resourceType: 'api_key', resourceId: acmeMember1ApiKey.id, previousValue: undefined, newValue: { userId: acmeMember1.id }, ipAddress: '192.168.1.2' },
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'API_KEY_CREATED', resourceType: 'api_key', resourceId: acmeMember2ApiKey.id, previousValue: undefined, newValue: { userId: acmeMember2.id }, ipAddress: '192.168.1.2' },
    { tenantId: tenant1.id, userId: acmeMember1.id, apiKeyId: acmeMember1ApiKey.id, action: 'USER_ROLE_UPDATED', resourceType: 'user', resourceId: acmeMember1.id, previousValue: { role: 'MEMBER' }, newValue: { role: 'MEMBER' }, ipAddress: '10.0.0.5' },
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'RATE_LIMIT_CONFIG_UPDATED', resourceType: 'rate_limit_config', previousValue: undefined, newValue: { endpoint: 'GET:/tenants/users', limit: 200 }, ipAddress: '192.168.1.1' },
    { tenantId: tenant1.id, userId: acmeMember2.id, apiKeyId: acmeMember2ApiKey.id, action: 'USER_LOGIN', resourceType: 'user', resourceId: acmeMember2.id, previousValue: undefined, newValue: undefined, ipAddress: '203.0.113.10' },
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'API_KEY_ROTATED', resourceType: 'api_key', resourceId: acmeOwnerApiKey.id, previousValue: { keyPrefix: acmeOwnerApiKey.keyPrefix }, newValue: { keyPrefix: 'rotated_' }, ipAddress: '192.168.1.1' },
    { tenantId: tenant1.id, userId: acmeMember1.id, apiKeyId: acmeMember1ApiKey.id, action: 'DATA_EXPORTED', resourceType: 'report', previousValue: undefined, newValue: undefined, ipAddress: '10.0.0.5' },
    { tenantId: tenant1.id, userId: acmeOwner.id, apiKeyId: acmeOwnerApiKey.id, action: 'SETTINGS_UPDATED', resourceType: 'tenant', resourceId: tenant1.id, previousValue: { name: 'Acme Corp' }, newValue: { name: 'Acme Corp' }, ipAddress: '192.168.1.1' },
  ];

  const globexLogs: AuditSeed[] = [
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'USER_CREATED', resourceType: 'user', resourceId: globexOwner.id, previousValue: undefined, newValue: { email: globexOwner.email, role: 'OWNER' }, ipAddress: '172.16.0.1' },
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'USER_INVITED', resourceType: 'user', resourceId: globexMember1.id, previousValue: undefined, newValue: { email: globexMember1.email, role: 'MEMBER' }, ipAddress: '172.16.0.1' },
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'USER_INVITED', resourceType: 'user', resourceId: globexMember2.id, previousValue: undefined, newValue: { email: globexMember2.email, role: 'MEMBER' }, ipAddress: '172.16.0.1' },
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'API_KEY_CREATED', resourceType: 'api_key', resourceId: globexMember1ApiKey.id, previousValue: undefined, newValue: { userId: globexMember1.id }, ipAddress: '172.16.0.2' },
    { tenantId: tenant2.id, userId: globexMember1.id, apiKeyId: globexMember1ApiKey.id, action: 'USER_LOGIN', resourceType: 'user', resourceId: globexMember1.id, previousValue: undefined, newValue: undefined, ipAddress: '198.51.100.5' },
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'RATE_LIMIT_BREACH', resourceType: 'rate_limit', previousValue: undefined, newValue: { endpoint: 'GET:/tenants/users', count: 102 }, ipAddress: '172.16.0.1' },
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'RATE_LIMIT_BREACH', resourceType: 'rate_limit', previousValue: undefined, newValue: { endpoint: 'GET:/tenants/users', count: 155 }, ipAddress: '172.16.0.1' },
    { tenantId: tenant2.id, userId: globexMember1.id, apiKeyId: globexMember1ApiKey.id, action: 'DATA_EXPORTED', resourceType: 'report', previousValue: undefined, newValue: undefined, ipAddress: '198.51.100.5' },
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'USER_ROLE_UPDATED', resourceType: 'user', resourceId: globexMember1.id, previousValue: { role: 'MEMBER' }, newValue: { role: 'MEMBER' }, ipAddress: '172.16.0.1' },
    { tenantId: tenant2.id, userId: globexOwner.id, apiKeyId: globexOwnerApiKey.id, action: 'API_KEY_ROTATED', resourceType: 'api_key', resourceId: globexOwnerApiKey.id, previousValue: undefined, newValue: undefined, ipAddress: '172.16.0.1' },
    { tenantId: tenant2.id, userId: globexMember1.id, apiKeyId: globexMember1ApiKey.id, action: 'SETTINGS_UPDATED', resourceType: 'tenant', resourceId: tenant2.id, previousValue: { name: 'Globex Inc' }, newValue: { name: 'Globex Inc' }, ipAddress: '198.51.100.5' },
  ];

  // Build chains for each tenant
  for (const [logs, label] of [[acmeLogs, 'Acme'], [globexLogs, 'Globex']] as const) {
    let previousHash = GENESIS_HASH;
    let sequenceNum = 0;

    for (const entry of logs) {
      sequenceNum++;
      const chainHash = computeChainHash(entry, sequenceNum, previousHash);

      await prisma.auditLog.create({
        data: {
          tenantId: entry.tenantId,
          userId: entry.userId,
          apiKeyId: entry.apiKeyId,
          action: entry.action,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId,
          previousValue: entry.previousValue as object | undefined,
          newValue: entry.newValue as object | undefined,
          ipAddress: entry.ipAddress,
          chainHash,
          sequenceNum,
        },
      });

      previousHash = chainHash;
    }

    console.log(`  ✅ ${label}: ${sequenceNum} audit log entries with valid chain`);
  }

  // ─── Rate limit configs ────────────────────────────────────────────
  await prisma.rateLimitConfig.createMany({
    data: [
      { tenantId: tenant1.id, endpoint: 'GET:/tenants/users', limit: 200, windowSecs: 60 },
      { tenantId: tenant1.id, endpoint: 'POST:/tenants/users/invite', limit: 10, windowSecs: 60 },
      { tenantId: tenant2.id, endpoint: 'GET:/audit', limit: 50, windowSecs: 60 },
    ],
  });

  // ─── Sample request metrics ────────────────────────────────────────
  const metricsData = [];
  const now = Date.now();
  for (let i = 0; i < 50; i++) {
    metricsData.push({
      tenantId: tenant1.id,
      endpoint: 'GET:/tenants/users',
      method: 'GET',
      statusCode: 200,
      responseTime: Math.floor(Math.random() * 200) + 20,
      createdAt: new Date(now - Math.random() * 3600_000),
    });
  }
  for (let i = 0; i < 5; i++) {
    metricsData.push({
      tenantId: tenant2.id,
      endpoint: 'GET:/tenants/users',
      method: 'GET',
      statusCode: 429,
      responseTime: Math.floor(Math.random() * 50) + 5,
      createdAt: new Date(now - Math.random() * 3600_000),
    });
  }
  await prisma.requestMetric.createMany({ data: metricsData });

  console.log('\n✅ Seed completed!\n');
  console.log('══════════════════════════════════════════════════');
  console.log('  TENANT: Acme Corp (slug: acme-corp)');
  console.log('  ──────────────────────────────────────────────');
  console.log(`  Owner (Alice):  ${acmeOwnerKey.rawKey}`);
  console.log(`  Member (Bob):   ${acmeMember1Key.rawKey}`);
  console.log(`  Member (Carol): ${acmeMember2Key.rawKey}`);
  console.log('');
  console.log('  TENANT: Globex Inc (slug: globex-inc)');
  console.log('  ──────────────────────────────────────────────');
  console.log(`  Owner (Dave):   ${globexOwnerKey.rawKey}`);
  console.log(`  Member (Eve):   ${globexMember1Key.rawKey}`);
  console.log(`  Member (Frank): ${globexMember2Key.rawKey}`);
  console.log('══════════════════════════════════════════════════');
  console.log('\n  Save these keys — raw keys are never stored!\n');
}

main()
  .catch((e) => {
    console.error('Seed failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
