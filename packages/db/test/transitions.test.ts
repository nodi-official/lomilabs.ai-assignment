import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { truncateAll } from '../src/testing';
import { ClaimLostError, ConflictError, ValidationError } from '../src/errors';
import {
  addVersion,
  claimVersion,
  completeExtraction,
  createDocument,
  failExtraction,
  findDueQueued,
  heartbeat,
  reapExpiredLeases,
  retryDocument,
  reviewValue,
} from '../src/transitions';
import { claimAndExtract, extractClaimed, pdf, testDb } from './helpers';

const db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => truncateAll(process.env.TEST_DATABASE_URL!));

const newInvoice = () =>
  createDocument(db, { type: 'invoice', title: 'Invoice', file: pdf('invoice-001.pdf') });

describe('claim', () => {
  it('is exclusive under concurrency: exactly one of many workers wins', async () => {
    const { version } = await newInvoice();
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => claimVersion(db, version.id, 60_000)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await db.extractionAttempt.count()).toBe(1);
  });

  it('respects backoff (notBefore)', async () => {
    const { version } = await newInvoice();
    await db.documentVersion.update({
      where: { id: version.id },
      data: { notBefore: new Date(Date.now() + 60_000) },
    });
    expect(await claimVersion(db, version.id, 60_000)).toBeNull();
    expect(await findDueQueued(db)).toHaveLength(0);
  });
});

describe('extracting the same version twice never duplicates values', () => {
  it('a second claim after completion is refused', async () => {
    const { version } = await newInvoice();
    await claimAndExtract(db, version.id);
    expect(await claimVersion(db, version.id, 60_000)).toBeNull();
    expect(await db.extractedValue.count({ where: { versionId: version.id } })).toBe(5);
  });

  it('a stale worker (lease reaped and version re-claimed) cannot commit', async () => {
    const { version } = await newInvoice();
    const stale = (await claimVersion(db, version.id, 1))!;
    await new Promise((r) => setTimeout(r, 10));
    expect(await reapExpiredLeases(db)).toEqual({ requeued: [version.id], failed: [] });
    const fresh = (await claimVersion(db, version.id, 60_000))!;
    expect(fresh.attemptNo).toBe(2);

    await expect(extractClaimed(db, stale)).rejects.toBeInstanceOf(ClaimLostError);
    expect(await heartbeat(db, stale, 60_000)).toBe(false);
    await extractClaimed(db, fresh);
    expect(await db.extractedValue.count()).toBe(5);
    const attempts = await db.extractionAttempt.findMany({ orderBy: { attemptNo: 'asc' } });
    expect(attempts.map((a) => a.outcome)).toEqual(['abandoned', 'succeeded']);
  });

  it('the unique constraint is the last line of defence', async () => {
    const { version } = await newInvoice();
    await claimAndExtract(db, version.id);
    await expect(
      db.extractedValue.create({
        data: {
          versionId: version.id,
          field: 'due_date',
          fieldType: 'date',
          value: null,
          gapReason: 'x',
        },
      }),
    ).rejects.toThrow();
  });
});

describe('failures are states', () => {
  it('transient error requeues with backoff, permanent error fails, retry gives a fresh budget', async () => {
    const { documentId, version } = await newInvoice();
    const c1 = (await claimVersion(db, version.id, 60_000))!;
    expect(
      await failExtraction(db, { claim: c1, error: 'LLM 529', transient: true, backoffMs: 1 }),
    ).toBe('requeued');
    await new Promise((r) => setTimeout(r, 5));
    const c2 = (await claimVersion(db, version.id, 60_000))!;
    expect(
      await failExtraction(db, {
        claim: c2,
        error: 'unparseable PDF',
        transient: false,
        backoffMs: 1,
      }),
    ).toBe('failed');

    const failed = await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } });
    expect(failed).toMatchObject({ status: 'failed', lastError: 'unparseable PDF', attempts: 2 });

    await retryDocument(db, documentId);
    await claimAndExtract(db, version.id);
    expect((await db.documentVersion.findUniqueOrThrow({ where: { id: version.id } })).status).toBe(
      'extracted',
    );
  });

  it('transient errors stop retrying once the attempt budget is spent', async () => {
    const { version } = await newInvoice();
    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      await db.documentVersion.update({ where: { id: version.id }, data: { notBefore: null } });
      const c = (await claimVersion(db, version.id, 60_000))!;
      outcomes.push(
        await failExtraction(db, { claim: c, error: 'timeout', transient: true, backoffMs: 1 }),
      );
    }
    expect(outcomes).toEqual(['requeued', 'requeued', 'failed']);
  });

  it('retry is refused unless the current version failed', async () => {
    const { documentId } = await newInvoice();
    await expect(retryDocument(db, documentId)).rejects.toBeInstanceOf(ConflictError);
  });

  it('an expired lease on the last attempt ends in failed, not stuck', async () => {
    const { version } = await newInvoice();
    await db.documentVersion.update({ where: { id: version.id }, data: { attemptLimit: 1 } });
    await claimVersion(db, version.id, 1);
    await new Promise((r) => setTimeout(r, 10));
    expect((await reapExpiredLeases(db)).failed).toEqual([version.id]);
  });
});

describe('new version while the previous one is in flight → supersede', () => {
  it('supersedes the in-flight version and its running worker cannot commit', async () => {
    const { documentId, version: v1 } = await newInvoice();
    const inFlight = (await claimVersion(db, v1.id, 60_000))!;
    const { version: v2, supersededVersionIds } = await addVersion(
      db,
      documentId,
      pdf('invoice-001.v2.pdf'),
    );

    expect(supersededVersionIds).toEqual([v1.id]);
    expect(v2).toMatchObject({ versionNumber: 2, status: 'queued' });
    await expect(extractClaimed(db, inFlight)).rejects.toBeInstanceOf(ClaimLostError);
    expect(await db.extractedValue.count({ where: { versionId: v1.id } })).toBe(0);
    expect(
      (await db.extractionAttempt.findFirstOrThrow({ where: { versionId: v1.id } })).outcome,
    ).toBe('superseded');

    // v2 has no extracted base, so it extracts fresh with nothing carried over.
    const result = await claimAndExtract(db, v2.id);
    expect(result).toMatchObject({ baseVersionId: null, carriedOver: 0 });
  });

  it('the database itself forbids two in-flight versions of one document', async () => {
    const { documentId, version } = await newInvoice();
    await expect(
      db.documentVersion.create({
        data: {
          documentId,
          versionNumber: 2,
          fileName: 'x',
          fileSize: 1,
          fileSha256: 'x',
          fileBytes: Buffer.from('x'),
        },
      }),
    ).rejects.toThrow();
    expect(version.status).toBe('queued');
  });

  it('re-uploading identical bytes is a no-op', async () => {
    const { documentId, version } = await newInvoice();
    const again = await addVersion(db, documentId, pdf('invoice-001.pdf'));
    expect(again).toMatchObject({ created: false, version: { id: version.id } });
    expect(await db.documentVersion.count()).toBe(1);
  });
});

describe('re-extraction carry-over (invoice v1 → v2)', () => {
  it('carries reviews whose evidence is unchanged and re-opens exactly the changed fields', async () => {
    const { documentId, version: v1 } = await newInvoice();
    await claimAndExtract(db, v1.id);
    const v1Values = await db.extractedValue.findMany({ where: { versionId: v1.id } });
    for (const v of v1Values) {
      if (v.field === 'vendor_name')
        await reviewValue(db, v.id, {
          action: 'correct',
          value: 'Meridian Office Supplies LLC',
          note: 'title case',
        });
      else await reviewValue(db, v.id, { action: 'approve' });
    }

    const { version: v2 } = await addVersion(db, documentId, pdf('invoice-001.v2.pdf'));
    const result = await claimAndExtract(db, v2.id);
    expect(result).toMatchObject({ baseVersionId: v1.id, carriedOver: 3, changed: 2 });

    const v2Values = await db.extractedValue.findMany({
      where: { versionId: v2.id },
      include: { reviews: true, previousValue: true },
    });
    const byField = Object.fromEntries(v2Values.map((v) => [v.field, v]));
    for (const f of ['due_date', 'total_amount']) {
      expect(byField[f]).toMatchObject({ evidenceChanged: true, reviews: [] });
      expect(byField[f]!.previousValue).not.toBeNull();
    }
    expect(byField.due_date!.value).toBe('2025-11-13');
    expect(byField.due_date!.previousValue!.value).toBe('2025-10-14');
    for (const f of ['invoice_number', 'issue_date', 'vendor_name']) {
      expect(byField[f]!.evidenceChanged).toBe(false);
      expect(byField[f]!.reviews).toHaveLength(1);
      expect(byField[f]!.reviews[0]!.carriedFromReviewId).not.toBeNull();
    }
    // The correction travels with the carried-over review.
    expect(byField.vendor_name!.reviews[0]).toMatchObject({
      action: 'correct',
      correctedValue: 'Meridian Office Supplies LLC',
    });

    // Nothing from v1 was deleted, and v1 is now read-only.
    expect(await db.review.count({ where: { value: { versionId: v1.id } } })).toBe(5);
    await expect(reviewValue(db, v1Values[0]!.id, { action: 'approve' })).rejects.toBeInstanceOf(
      ConflictError,
    );
  });

  it('a review made on v1 while v2 is extracting is carried over (document lock)', async () => {
    const { documentId, version: v1 } = await newInvoice();
    await claimAndExtract(db, v1.id);
    const { version: v2 } = await addVersion(db, documentId, pdf('invoice-001.v2.pdf'));
    const claim = (await claimVersion(db, v2.id, 60_000))!;
    // v1 is still the reviewable version while v2 is in flight.
    const issue = await db.extractedValue.findFirstOrThrow({
      where: { versionId: v1.id, field: 'issue_date' },
    });
    await reviewValue(db, issue.id, { action: 'approve' });
    await extractClaimed(db, claim);
    const carried = await db.extractedValue.findFirstOrThrow({
      where: { versionId: v2.id, field: 'issue_date' },
      include: { reviews: true },
    });
    expect(carried.reviews).toHaveLength(1);
  });
});

describe('reviews', () => {
  it('validates corrections with the field type and stores the canonical form', async () => {
    const { version } = await newInvoice();
    await claimAndExtract(db, version.id);
    const total = await db.extractedValue.findFirstOrThrow({ where: { field: 'total_amount' } });
    await expect(
      reviewValue(db, total.id, { action: 'correct', value: 'five grand' }),
    ).rejects.toBeInstanceOf(ValidationError);
    const r = await reviewValue(db, total.id, { action: 'correct', value: '$5,230.30' });
    expect(r.correctedValue).toBe('5230.30');
    // The original LLM value is untouched.
    expect((await db.extractedValue.findUniqueOrThrow({ where: { id: total.id } })).value).toBe(
      '5230.29',
    );
  });

  it('an extraction that produced only gaps is still committed and reviewable', async () => {
    const { version } = await newInvoice();
    const c = (await claimVersion(db, version.id, 60_000))!;
    await completeExtraction(db, {
      claim: c,
      values: [
        {
          field: 'due_date',
          fieldType: 'date',
          value: null,
          gapReason: 'x',
          evidence: null,
          evidenceStart: null,
          evidenceEnd: null,
        },
      ],
      log: {},
      isEvidenceUnchanged: () => false,
    });
    const v = await db.extractedValue.findFirstOrThrow();
    await expect(reviewValue(db, v.id, { action: 'approve' })).resolves.toBeTruthy();
  });

  it('the database rejects a value without evidence or a gap without a reason', async () => {
    const { version } = await newInvoice();
    await expect(
      db.extractedValue.create({
        data: {
          versionId: version.id,
          field: 'a',
          fieldType: 'string',
          value: 'x',
          evidence: null,
        },
      }),
    ).rejects.toThrow();
    await expect(
      db.extractedValue.create({
        data: {
          versionId: version.id,
          field: 'b',
          fieldType: 'string',
          value: null,
          gapReason: null,
        },
      }),
    ).rejects.toThrow();
  });
});
