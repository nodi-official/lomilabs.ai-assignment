import { Redis } from 'ioredis';
import { resetDatabase } from '@lomi/db/testing';

export default async function setup(): Promise<void> {
  const db = process.env.TEST_DATABASE_URL;
  const redis = process.env.TEST_REDIS_URL;
  if (!db || !redis)
    throw new Error('TEST_DATABASE_URL and TEST_REDIS_URL must point at disposable instances');
  await resetDatabase(db);
  const client = new Redis(redis);
  await client.flushdb();
  client.disconnect();
}
