import path from 'node:path';
import { defineConfig } from 'prisma/config';

// Classic schema engine for `migrate deploy`; the runtime client is Rust-free (engineType = "client").
export default defineConfig({
  schema: path.join('prisma', 'schema.prisma'),
  migrations: { path: path.join('prisma', 'migrations') },
});
