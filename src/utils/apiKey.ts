import { randomBytes } from 'crypto';
import argon2 from 'argon2';
import { config } from '../config';

export interface GeneratedKey {
  rawKey: string;
  keyHash: string;
  keyPrefix: string;
}

export async function generateApiKey(): Promise<GeneratedKey> {
  const randomPart = randomBytes(32).toString('base64url');
  const rawKey = `${config.API_KEY_PREFIX}_${randomPart}`;
  const keyPrefix = rawKey.substring(0, 8);

  const keyHash = await argon2.hash(rawKey, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
  });

  return { rawKey, keyHash, keyPrefix };
}
