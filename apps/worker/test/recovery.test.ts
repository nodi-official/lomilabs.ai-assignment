import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimVersion } from '@lomi/db';
import {
  createDb,
  createDocument,
  createExtractionQueue,
  DB_URL,
  enqueueExtraction,
  flushRedis,
  pdf,
  REDIS_URL,
  resetState,
  startWorker,
  statusOf,
  stopWorker,
  waitFor,
} from './harness';

const db = createDb(DB_URL);
const queue = createExtractionQueue(REDIS_URL);
let workers: ReturnType<typeof startWorker>[] = [];
const spawnWorker = (env?: Record<string, string>) => {
  const w = startWorker(env);
  workers.push(w);
  return w;
};

beforeEach(resetState);
afterEach(async () => {
  await Promise.all(workers.map((w) => stopWorker(w, 'SIGKILL')));
  workers = [];
});
afterAll(async () => {
  await queue.close();
  await db.$disconnect();
});

const newInvoice = () =>
  createDocument(db, { type: 'invoice', title: 'Invoice', file: pdf('invoice-001.pdf') });

describe('worker recovery (real worker process, real Postgres + Redis)', () => {
  it('extracts a version that exists only in Postgres (seeded / enqueue lost)', async () => {
    const { version } = await newInvoice(); // never enqueued
    spawnWorker();
    await waitFor(
      async () => (await statusOf(db, version.id)) === 'extracted',
      15_000,
      'extracted',
    );
    expect(await db.extractedValue.count({ where: { versionId: version.id } })).toBe(5);
  });

  it('SIGKILL mid-extraction: lease expires, a new worker completes it, history shows the abandoned attempt', async () => {
    const { version } = await newInvoice();
    const slow = spawnWorker({ FAKE_LLM_DELAY_MS: '60000' });
    await waitFor(
      async () => (await statusOf(db, version.id)) === 'extracting',
      15_000,
      'extracting',
    );
    await stopWorker(slow, 'SIGKILL');
    expect(await statusOf(db, version.id)).toBe('extracting');

    spawnWorker();
    await waitFor(
      async () => (await statusOf(db, version.id)) === 'extracted',
      20_000,
      'recovered',
    );
    const attempts = await db.extractionAttempt.findMany({
      where: { versionId: version.id },
      orderBy: { attemptNo: 'asc' },
    });
    expect(attempts.map((a) => a.outcome)).toEqual(['abandoned', 'succeeded']);
    expect(await db.extractedValue.count({ where: { versionId: version.id } })).toBe(5);
  });

  it('FLUSHALL + restart: queued and mid-extraction versions complete, existing values/reviews untouched', async () => {
    // One finished document with a review, one queued, one stuck mid-extraction (its worker "died").
    const done = await newInvoice();
    const w = spawnWorker();
    await waitFor(
      async () => (await statusOf(db, done.version.id)) === 'extracted',
      15_000,
      'first extracted',
    );
    await stopWorker(w, 'SIGKILL');
    const value = await db.extractedValue.findFirstOrThrow({
      where: { versionId: done.version.id },
    });
    await db.review.create({ data: { valueId: value.id, action: 'approve' } });

    const queued = await createDocument(db, {
      type: 'lease',
      title: 'Lease',
      file: pdf('lease-excerpt-001.pdf'),
    });
    await enqueueExtraction(queue, { id: queued.version.id, attempts: 0 });
    const stuck = await createDocument(db, {
      type: 'market_report',
      title: 'Report',
      file: pdf('market-report-excerpt-001.pdf'),
    });
    await claimVersion(db, stuck.version.id, 1_000);

    await flushRedis();
    spawnWorker();

    await waitFor(
      async () => (await statusOf(db, queued.version.id)) === 'extracted',
      20_000,
      'queued extracted',
    );
    await waitFor(
      async () => (await statusOf(db, stuck.version.id)) === 'extracted',
      20_000,
      'stuck extracted',
    );
    expect(await db.review.count()).toBe(1);
    expect(await db.extractedValue.count({ where: { versionId: done.version.id } })).toBe(5);
  });

  it('impatient duplicates: the same version enqueued many times extracts exactly once', async () => {
    const { version } = await newInvoice();
    for (let i = 0; i < 5; i++) {
      await queue.add('extract', { versionId: version.id }, { jobId: `dup-${i}` });
    }
    spawnWorker({ WORKER_CONCURRENCY: '5' });
    spawnWorker({ WORKER_CONCURRENCY: '5' });
    await waitFor(
      async () => (await statusOf(db, version.id)) === 'extracted',
      15_000,
      'extracted',
    );
    await new Promise((r) => setTimeout(r, 1000));
    expect(await db.extractedValue.count({ where: { versionId: version.id } })).toBe(5);
    expect(await db.extractionAttempt.count({ where: { versionId: version.id } })).toBe(1);
  });

  it('an LLM failure leaves the document visibly failed with the error, not stuck', async () => {
    const { version } = await newInvoice();
    spawnWorker({ FAKE_LLM_FAIL: 'permanent' });
    await waitFor(async () => (await statusOf(db, version.id)) === 'failed', 15_000, 'failed');
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } });
    expect(v.lastError).toMatch(/fake LLM configured to fail/);
  });

  it('transient LLM failures retry automatically, then fail once the budget is spent', async () => {
    const { version } = await newInvoice();
    spawnWorker({ FAKE_LLM_FAIL: 'transient' });
    await waitFor(
      async () => (await statusOf(db, version.id)) === 'failed',
      20_000,
      'failed after retries',
    );
    expect(
      await db.extractionAttempt.count({ where: { versionId: version.id, outcome: 'failed' } }),
    ).toBe(3);
  });
});
