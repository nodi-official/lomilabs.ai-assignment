import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentDetail, DocumentSummary, ValueView } from '@lomi/contracts';
import { claimVersion } from '@lomi/db';
import { truncateAll } from '@lomi/db/testing';
import { createExtractionQueue, extractionJobId } from '@lomi/jobs';
import { createDb, createTestApp, extractQueued, fixture } from './app';

const db = createDb(process.env.TEST_DATABASE_URL);
const queue = createExtractionQueue(process.env.TEST_REDIS_URL!);
let app: INestApplication;
let http: ReturnType<typeof request>;

beforeAll(async () => {
  app = await createTestApp();
  http = request(app.getHttpServer());
});
afterAll(async () => {
  await app.close();
  await queue.close();
  await db.$disconnect();
});
beforeEach(async () => {
  await truncateAll(process.env.TEST_DATABASE_URL!);
  await queue.obliterate({ force: true });
});

const upload = (type: string, file: string) =>
  http.post('/documents').field('type', type).attach('file', fixture(file), file);
const field = (d: DocumentDetail, name: string) =>
  d.currentVersion.values.find((v) => v.field === name) as ValueView;
const getDoc = async (id: string) =>
  (await http.get(`/documents/${id}`).expect(200)).body as DocumentDetail;

describe('POST /documents', () => {
  it('responds 202 immediately with a queued version and rings the Redis doorbell', async () => {
    const started = Date.now();
    const res = await upload('invoice', 'invoice-001.pdf').expect(202);
    expect(Date.now() - started).toBeLessThan(1_000);
    const doc = res.body as DocumentDetail;
    expect(doc).toMatchObject({
      type: 'invoice',
      title: 'invoice-001',
      status: 'queued',
      reviewableVersionNumber: null,
    });
    expect(doc.currentVersion.values).toEqual([]);
    expect(await queue.getJob(extractionJobId(doc.currentVersion.id, 0))).toBeTruthy();
  });

  it('still accepts uploads when Redis is unreachable (Postgres row is the outbox)', async () => {
    const offline = await createTestApp({ REDIS_URL: 'redis://127.0.0.1:6399' });
    try {
      const started = Date.now();
      const res = await request(offline.getHttpServer())
        .post('/documents')
        .field('type', 'lease')
        .attach('file', fixture('lease-excerpt-001.pdf'), 'lease.pdf')
        .expect(202);
      expect(Date.now() - started).toBeLessThan(2_500);
      expect(res.body.status).toBe('queued');
    } finally {
      await offline.close();
      process.env.REDIS_URL = process.env.TEST_REDIS_URL;
    }
  });

  it('rejects bad input', async () => {
    await http.post('/documents').field('type', 'invoice').expect(400);
    await http
      .post('/documents')
      .field('type', 'receipt')
      .attach('file', fixture('invoice-001.pdf'), 'x.pdf')
      .expect(400);
    await http
      .post('/documents')
      .field('type', 'invoice')
      .attach('file', Buffer.from('hello'), 'x.pdf')
      .expect(400);
  });
});

describe('extraction results and review', () => {
  it('shows values beside verbatim evidence (with offsets), and gaps with reasons', async () => {
    const { body } = await upload('market_report', 'market-report-excerpt-001.pdf').expect(202);
    await extractQueued(db);
    const doc = await getDoc(body.id);
    expect(doc.status).toBe('extracted');
    const vacancy = field(doc, 'vacancy_rate');
    expect(vacancy).toMatchObject({ value: '4.2', reviewState: 'pending' });
    expect(doc.currentVersion.parsedText!.slice(vacancy.evidenceStart!, vacancy.evidenceEnd!)).toBe(
      vacancy.evidence,
    );
    expect(field(doc, 'median_household_income')).toMatchObject({ value: null, evidence: null });
    expect(field(doc, 'median_household_income').gapReason).toBeTruthy();
    expect(doc.progress).toMatchObject({ versionNumber: 1, total: 6, pending: 6 });
  });

  it('approve and correct (correction is an annotation; original kept)', async () => {
    const { body } = await upload('invoice', 'invoice-001.pdf');
    await extractQueued(db);
    let doc = await getDoc(body.id);
    await http
      .post(`/values/${field(doc, 'invoice_number').id}/review`)
      .send({ action: 'approve' })
      .expect(201);
    await http
      .post(`/values/${field(doc, 'total_amount').id}/review`)
      .send({ action: 'correct', value: '$5,230.30', note: 'rounding' })
      .expect(201);
    await http
      .post(`/values/${field(doc, 'due_date').id}/review`)
      .send({ action: 'correct', value: 'soon' })
      .expect(422);
    await http
      .post(`/values/${field(doc, 'due_date').id}/review`)
      .send({ action: 'correct' })
      .expect(400);

    doc = await getDoc(body.id);
    expect(field(doc, 'total_amount')).toMatchObject({
      value: '5230.29',
      effectiveValue: '5230.30',
      reviewState: 'corrected',
    });
    expect(field(doc, 'total_amount').review).toMatchObject({ note: 'rounding' });
    expect((await http.get(`/documents/${body.id}/progress`).expect(200)).body).toEqual({
      versionNumber: 1,
      total: 5,
      pending: 3,
      approved: 1,
      corrected: 1,
      carriedOver: 0,
    });
  });
});

describe('re-extraction (invoice v1 → v2)', () => {
  it('carries over unchanged reviews and asks for exactly the changed fields', async () => {
    const { body } = await upload('invoice', 'invoice-001.pdf');
    await extractQueued(db);
    const v1 = await getDoc(body.id);
    for (const v of v1.currentVersion.values)
      await http.post(`/values/${v.id}/review`).send({ action: 'approve' }).expect(201);

    const up = await http
      .post(`/documents/${body.id}/versions`)
      .attach('file', fixture('invoice-001.v2.pdf'), 'invoice-001.v2.pdf')
      .expect(202);
    // While v2 is queued, v1 stays the reviewable version.
    expect(up.body).toMatchObject({
      status: 'queued',
      reviewableVersionNumber: 1,
      progress: { versionNumber: 1, approved: 5 },
    });

    await extractQueued(db);
    const v2 = await getDoc(body.id);
    expect(v2).toMatchObject({
      status: 'extracted',
      reviewableVersionNumber: 2,
      currentVersion: { versionNumber: 2, baseVersionNumber: 1 },
    });
    expect(v2.progress).toMatchObject({ total: 5, pending: 2, carriedOver: 3, approved: 0 });
    const pending = v2.currentVersion.values
      .filter((v) => v.reviewState === 'pending')
      .map((v) => v.field);
    expect(pending.sort()).toEqual(['due_date', 'total_amount']);
    expect(field(v2, 'total_amount')).toMatchObject({
      value: '6126.45',
      evidenceChanged: true,
      previous: { versionNumber: 1, value: '5230.29', review: { action: 'approve' } },
    });
    expect(field(v2, 'issue_date').review!.carriedFrom).toMatchObject({ versionNumber: 1 });

    // v1 is history: still queryable with its reviews, but read-only.
    const old = (await http.get(`/documents/${body.id}/versions/1`).expect(200)).body;
    expect(old).toMatchObject({ reviewable: false, isCurrent: false, progress: { approved: 5 } });
    await http.post(`/values/${old.values[0].id}/review`).send({ action: 'approve' }).expect(409);
    expect(v2.versions.map((v: { versionNumber: number }) => v.versionNumber)).toEqual([2, 1]);
  });

  it('a new version while the previous is extracting supersedes it', async () => {
    const { body } = await upload('invoice', 'invoice-001.pdf');
    await claimVersion(db, body.currentVersion.id, 60_000);
    const res = await http
      .post(`/documents/${body.id}/versions`)
      .attach('file', fixture('invoice-001.v2.pdf'), 'v2.pdf')
      .expect(202);
    expect(res.body.versions.map((v: { status: string }) => v.status)).toEqual([
      'queued',
      'superseded',
    ]);
  });

  it('uploading the same bytes again is a no-op', async () => {
    const { body } = await upload('invoice', 'invoice-001.pdf');
    const res = await http
      .post(`/documents/${body.id}/versions`)
      .attach('file', fixture('invoice-001.pdf'), 'again.pdf')
      .expect(202);
    expect(res.body.versions).toHaveLength(1);
  });
});

describe('retry, list, 404s', () => {
  it('retry is only allowed for failed documents', async () => {
    const { body } = await upload('invoice', 'invoice-001.pdf');
    await http.post(`/documents/${body.id}/retry`).expect(409);
    await db.documentVersion.update({
      where: { id: body.currentVersion.id },
      data: { status: 'failed', lastError: 'boom' },
    });
    const res = await http.post(`/documents/${body.id}/retry`).expect(202);
    expect(res.body.status).toBe('queued');
  });

  it('lists documents with status and progress', async () => {
    await upload('invoice', 'invoice-001.pdf');
    await upload('lease', 'lease-excerpt-001.pdf');
    await extractQueued(db);
    const list = (await http.get('/documents').expect(200)).body as DocumentSummary[];
    expect(list).toHaveLength(2);
    expect(list.every((d) => d.status === 'extracted' && d.progress.pending === 5)).toBe(true);
  });

  it('serves the same routes under the public /api prefix (Vercel forwards it unchanged)', async () => {
    await upload('invoice', 'invoice-001.pdf');
    const res = await http.get('/api/documents').expect(200);
    expect(res.body).toHaveLength(1);
    await http.get('/api/health').expect(200);
    await http.get('/apiary').expect(404);
  });

  it('404s', async () => {
    await http.get('/documents/nope').expect(404);
    await http.get('/documents/nope/progress').expect(404);
    await http.post('/values/nope/review').send({ action: 'approve' }).expect(404);
  });

  it('serves the original PDF and the attempt debug log', async () => {
    const { body } = await upload('invoice', 'invoice-001.pdf');
    await extractQueued(db);
    const pdf = await http.get(`/documents/${body.id}/versions/1/file`).expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const attempts = (await http.get(`/documents/${body.id}/versions/1/attempts`).expect(200)).body;
    expect(attempts[0]).toMatchObject({ outcome: 'succeeded', llmProvider: 'fake' });
  });
});
