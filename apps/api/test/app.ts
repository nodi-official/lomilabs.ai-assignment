import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { claimVersion, completeExtraction, createDb, storeParsedText, type Db } from '@lomi/db';
import {
  FakeLlmClient,
  extractPdfText,
  isEvidenceUnchanged,
  runExtraction,
} from '@lomi/extraction';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';

const FIXTURES = join(__dirname, '../../../fixtures/documents');
export const fixture = (name: string) => readFileSync(join(FIXTURES, name));

export async function createTestApp(env: Record<string, string> = {}): Promise<INestApplication> {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.REDIS_URL = process.env.TEST_REDIS_URL;
  Object.assign(process.env, env);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureApp(moduleRef.createNestApplication({ logger: false }), {});
  await app.init();
  return app;
}

/** Stand-in for the worker: extract every queued version with the fake LLM. */
export async function extractQueued(db: Db): Promise<void> {
  const queued = await db.documentVersion.findMany({
    where: { status: 'queued' },
    select: { id: true },
  });
  for (const { id } of queued) {
    const claim = await claimVersion(db, id, 60_000);
    if (!claim) continue;
    const text = await extractPdfText(claim.fileBytes);
    await storeParsedText(db, claim, text);
    const { values } = await runExtraction(new FakeLlmClient(), claim.documentType, text);
    await completeExtraction(db, {
      claim,
      values,
      log: { llmProvider: 'fake' },
      isEvidenceUnchanged,
    });
  }
}

export { createDb };
