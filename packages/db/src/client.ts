import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

export type Db = PrismaClient;

/**
 * Prisma in Rust-free mode (engineType = "client"): queries are compiled in WASM and executed
 * over the `pg` driver adapter. No native query-engine binary in our images.
 */
export function createDb(connectionString = process.env.DATABASE_URL): Db {
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}
