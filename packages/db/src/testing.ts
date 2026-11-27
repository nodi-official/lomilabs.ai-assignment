/**
 * Test helper: rebuild a throwaway database from the migration SQL files.
 * Applies the same files `prisma migrate deploy` applies in production, without needing the
 * Prisma schema-engine binary (keeps integration tests runnable anywhere Postgres is).
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from 'pg';

const MIGRATIONS_DIR = join(__dirname, '../prisma/migrations');

export async function resetDatabase(connectionString: string): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    const dirs = (await readdir(MIGRATIONS_DIR, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const dir of dirs) {
      await client.query(await readFile(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8'));
    }
  } finally {
    await client.end();
  }
}

/** Fast between-test cleanup. */
export async function truncateAll(connectionString: string): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(
      'TRUNCATE reviews, extracted_values, extraction_attempts, document_versions, documents CASCADE',
    );
  } finally {
    await client.end();
  }
}
