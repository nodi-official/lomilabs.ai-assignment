import { resetDatabase } from '../src/testing';

export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL must point at a disposable Postgres database');
  process.env.DATABASE_URL = url;
  await resetDatabase(url);
}
