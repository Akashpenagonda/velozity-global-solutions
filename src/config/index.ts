import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  INTERNAL_API_KEY: z.string().min(1),
  SMTP_HOST: z.string().default('smtp.ethereal.email'),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().default('noreply@velozity.com'),
  API_KEY_PREFIX: z.string().default('vgk'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;

// Rate limiting constants
export const RATE_LIMITS = {
  GLOBAL: {
    limit: 1000,
    windowSecs: 60,
  },
  BURST: {
    limit: 50,
    windowSecs: 5,
  },
  ENDPOINT_DEFAULTS: {
    limit: 100,
    windowSecs: 60,
  },
} as const;

// Key rotation grace period in milliseconds
export const KEY_ROTATION_GRACE_MS = 15 * 60 * 1000; // 15 minutes

// Rate limit warning threshold
export const RATE_LIMIT_WARNING_THRESHOLD = 0.8; // 80%
