/**
 * Idempotent seed: version 1 of every document in fixtures/documents.json.
 * Runs on every `docker compose up` (after migrations). Existing documents are left untouched.
 * It only inserts `queued` versions — it never talks to Redis. The worker's reconciler finds them,
 * which exercises the same path a Redis flush would.
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDocumentType } from '@lomi/contracts';
import { Prisma } from '@prisma/client';
import { createDb } from './client';
import { createDocument } from './transitions';

interface ManifestEntry {
  id: string;
  type: string;
  title: string;
  versions: { version: number; file: string }[];
}

export async function seed(fixturesDir: string): Promise<{ created: string[]; skipped: string[] }> {
  const db = createDb();
  const created: string[] = [];
  const skipped: string[] = [];
  try {
    const manifest = JSON.parse(
      await readFile(join(fixturesDir, 'documents.json'), 'utf8'),
    ) as ManifestEntry[];
    for (const doc of manifest) {
      if (!isDocumentType(doc.type))
        throw new Error(`unknown document type ${doc.type} in manifest`);
      const v1 = doc.versions.find((v) => v.version === 1);
      if (!v1) throw new Error(`${doc.id} has no version 1`);
      if (await db.document.findUnique({ where: { id: doc.id }, select: { id: true } })) {
        skipped.push(doc.id);
        continue;
      }
      const bytes = await readFile(join(fixturesDir, v1.file));
      try {
        await createDocument(db, {
          id: doc.id,
          type: doc.type,
          title: doc.title,
          file: { name: v1.file.split('/').pop()!, bytes },
        });
        created.push(doc.id);
      } catch (err) {
        // Two seeders racing: the other one won.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
          skipped.push(doc.id);
        else throw err;
      }
    }
    return { created, skipped };
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  const dir = resolve(process.env.FIXTURES_DIR ?? join(__dirname, '../../../fixtures'));
  seed(dir)
    .then(({ created, skipped }) => {
      console.warn(
        `seed: created [${created.join(', ')}], already present [${skipped.join(', ')}]`,
      );
    })
    .catch((err) => {
      console.error('seed failed', err);
      process.exit(1);
    });
}
