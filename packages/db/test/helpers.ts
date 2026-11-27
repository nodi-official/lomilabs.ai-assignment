import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FakeLlmClient,
  extractPdfText,
  isEvidenceUnchanged,
  runExtraction,
} from '@lomi/extraction';
import { createDb, type Db } from '../src/client';
import { claimVersion, completeExtraction, storeParsedText, type Claim } from '../src/transitions';

export const FIXTURES = join(__dirname, '../../../fixtures/documents');
export const pdf = (name: string) => ({
  name,
  bytes: new Uint8Array(readFileSync(join(FIXTURES, name))),
});

export function testDb(): Db {
  return createDb(process.env.TEST_DATABASE_URL);
}

/** Run a full extraction for a claimed version, as the worker would (fake LLM). */
export async function extractClaimed(db: Db, claim: Claim) {
  const text = await extractPdfText(claim.fileBytes);
  await storeParsedText(db, claim, text);
  const result = await runExtraction(new FakeLlmClient(), claim.documentType, text);
  return completeExtraction(db, {
    claim,
    values: result.values,
    log: { llmProvider: 'fake' },
    isEvidenceUnchanged,
  });
}

export async function claimAndExtract(db: Db, versionId: string) {
  const claim = await claimVersion(db, versionId, 60_000);
  if (!claim) throw new Error('not claimable');
  return extractClaimed(db, claim);
}
