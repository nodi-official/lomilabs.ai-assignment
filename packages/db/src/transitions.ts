/**
 * Every write that moves a document version through its lifecycle lives here.
 *
 *   queued ──claim──▶ extracting ──complete──▶ extracted
 *     ▲                  │  │
 *     │  transient error │  └──permanent error / attempts exhausted──▶ failed ──retry──▶ queued
 *     └──────────────────┘     (also: lease expired → reaper)
 *   queued | extracting ──new version uploaded──▶ superseded
 *
 * Rules that make this safe without trusting Redis:
 *  1. Transitions are conditional UPDATEs (`WHERE status = … AND claim_token = …`), so a stale or
 *     duplicate actor's write simply matches zero rows.
 *  2. A claim carries a fencing token; a worker can only heartbeat / complete / fail while its token
 *     is still the one on the row.
 *  3. Writes that read-then-write across a document (new version, completion with carry-over,
 *     review) serialize on `SELECT … FROM documents … FOR UPDATE`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type DocumentType, type DocumentVersion, type Review } from '@prisma/client';
import { parseFieldValue, type FieldType, type ReviewRequest } from '@lomi/contracts';
import type { Db } from './client';
import { ClaimLostError, ConflictError, NotFoundError, ValidationError } from './errors';

type Tx = Prisma.TransactionClient;

export const DEFAULT_ATTEMPT_LIMIT = 3;
const IN_FLIGHT = ['queued', 'extracting'] as const;

/** Version columns without the (potentially large) PDF bytes and parsed text. */
export const versionSummarySelect = {
  id: true,
  documentId: true,
  versionNumber: true,
  fileName: true,
  fileSize: true,
  fileSha256: true,
  status: true,
  attempts: true,
  attemptLimit: true,
  lastError: true,
  baseVersionId: true,
  createdAt: true,
  updatedAt: true,
  extractedAt: true,
} satisfies Prisma.DocumentVersionSelect;
export type VersionSummaryRow = Prisma.DocumentVersionGetPayload<{
  select: typeof versionSummarySelect;
}>;

async function lockDocument(tx: Tx, documentId: string): Promise<void> {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundError(`document ${documentId} not found`);
}

export interface UploadedFile {
  name: string;
  bytes: Uint8Array;
}

function fileColumns(file: UploadedFile) {
  return {
    fileName: file.name,
    fileSize: file.bytes.byteLength,
    fileSha256: createHash('sha256').update(file.bytes).digest('hex'),
    fileBytes: Buffer.from(file.bytes) as Uint8Array<ArrayBuffer>,
  };
}

// ---------------------------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------------------------

export async function createDocument(
  db: Db,
  input: { id?: string; type: DocumentType; title: string; file: UploadedFile },
): Promise<{ documentId: string; version: VersionSummaryRow }> {
  return db.$transaction(async (tx) => {
    const document = await tx.document.create({
      data: { id: input.id, type: input.type, title: input.title },
    });
    const version = await tx.documentVersion.create({
      data: { documentId: document.id, versionNumber: 1, ...fileColumns(input.file) },
      select: versionSummarySelect,
    });
    return { documentId: document.id, version };
  });
}

export interface AddVersionResult {
  version: VersionSummaryRow;
  /** false when the upload was byte-identical to the current version (idempotent no-op). */
  created: boolean;
  supersededVersionIds: string[];
}

/**
 * New version of an existing document. Policy: SUPERSEDE — any queued/extracting version of this
 * document is marked `superseded`; the worker holding it will fail its fenced commit and discard
 * its results. Re-uploading the same bytes as the current version is a no-op.
 */
export async function addVersion(
  db: Db,
  documentId: string,
  file: UploadedFile,
): Promise<AddVersionResult> {
  const columns = fileColumns(file);
  return db.$transaction(async (tx) => {
    await lockDocument(tx, documentId);
    const latest = await tx.documentVersion.findFirst({
      where: { documentId },
      orderBy: { versionNumber: 'desc' },
      select: versionSummarySelect,
    });
    if (latest && latest.fileSha256 === columns.fileSha256) {
      return { version: latest, created: false, supersededVersionIds: [] };
    }

    const inFlight = await tx.documentVersion.findMany({
      where: { documentId, status: { in: [...IN_FLIGHT] } },
      select: { id: true },
    });
    const supersededVersionIds = inFlight.map((v) => v.id);
    if (supersededVersionIds.length > 0) {
      await tx.documentVersion.updateMany({
        where: { id: { in: supersededVersionIds } },
        data: { status: 'superseded', claimToken: null, leaseUntil: null },
      });
      await tx.extractionAttempt.updateMany({
        where: { versionId: { in: supersededVersionIds }, outcome: 'running' },
        data: {
          outcome: 'superseded',
          finishedAt: new Date(),
          error: 'a newer version was uploaded',
        },
      });
    }

    const version = await tx.documentVersion.create({
      data: { documentId, versionNumber: (latest?.versionNumber ?? 0) + 1, ...columns },
      select: versionSummarySelect,
    });
    return { version, created: true, supersededVersionIds };
  });
}

// ---------------------------------------------------------------------------------------------
// Worker side: claim → heartbeat → complete | fail
// ---------------------------------------------------------------------------------------------

export interface Claim {
  versionId: string;
  documentId: string;
  documentType: DocumentType;
  token: string;
  attemptNo: number;
  fileBytes: Uint8Array;
  parsedText: string | null;
}

/** Atomically take a queued version. Returns null if it isn't claimable (done, taken, superseded, backing off). */
export async function claimVersion(
  db: Db,
  versionId: string,
  leaseMs: number,
): Promise<Claim | null> {
  const token = randomUUID();
  const now = new Date();
  return db.$transaction(async (tx) => {
    const { count } = await tx.documentVersion.updateMany({
      where: {
        id: versionId,
        status: 'queued',
        OR: [{ notBefore: null }, { notBefore: { lte: now } }],
      },
      data: {
        status: 'extracting',
        claimToken: token,
        leaseUntil: new Date(now.getTime() + leaseMs),
        notBefore: null,
        attempts: { increment: 1 },
      },
    });
    if (count === 0) return null;
    const v = await tx.documentVersion.findUniqueOrThrow({
      where: { id: versionId },
      select: {
        id: true,
        documentId: true,
        attempts: true,
        fileBytes: true,
        parsedText: true,
        document: { select: { type: true } },
      },
    });
    await tx.extractionAttempt.create({
      data: { versionId, attemptNo: v.attempts, claimToken: token },
    });
    return {
      versionId,
      documentId: v.documentId,
      documentType: v.document.type,
      token,
      attemptNo: v.attempts,
      fileBytes: v.fileBytes,
      parsedText: v.parsedText,
    };
  });
}

/** Extend the lease. false ⇒ the claim is gone (superseded / reaped) and the worker should stop. */
export async function heartbeat(
  db: Db,
  claim: Pick<Claim, 'versionId' | 'token'>,
  leaseMs: number,
): Promise<boolean> {
  const { count } = await db.documentVersion.updateMany({
    where: { id: claim.versionId, status: 'extracting', claimToken: claim.token },
    data: { leaseUntil: new Date(Date.now() + leaseMs) },
  });
  return count === 1;
}

export async function storeParsedText(
  db: Db,
  claim: Pick<Claim, 'versionId' | 'token'>,
  text: string,
): Promise<void> {
  const { count } = await db.documentVersion.updateMany({
    where: { id: claim.versionId, status: 'extracting', claimToken: claim.token },
    data: { parsedText: text },
  });
  if (count === 0) throw new ClaimLostError(claim.versionId);
}

/** Debug record of one attempt: what we sent and what came back. */
export interface AttemptLog {
  llmProvider?: string;
  model?: string | null;
  promptVersion?: string;
  prompt?: unknown;
  rawResponse?: unknown;
  inputTokens?: number | null;
  outputTokens?: number | null;
  durationMs?: number;
}

function attemptLogData(log: AttemptLog) {
  return {
    llmProvider: log.llmProvider,
    model: log.model ?? undefined,
    promptVersion: log.promptVersion,
    prompt: log.prompt === undefined ? undefined : (log.prompt as Prisma.InputJsonValue),
    rawResponse:
      log.rawResponse === undefined ? undefined : (log.rawResponse as Prisma.InputJsonValue),
    inputTokens: log.inputTokens ?? undefined,
    outputTokens: log.outputTokens ?? undefined,
    durationMs: log.durationMs,
  };
}

export interface NewValue {
  field: string;
  fieldType: FieldType;
  value: string | null;
  gapReason: string | null;
  evidence: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
}

/** Injected so this package stays free of extraction logic (see @lomi/extraction isEvidenceUnchanged). */
export type EvidenceUnchangedFn = (
  prior: { value: string | null; evidence: string | null },
  next: { value: string | null },
  nextText: string,
) => boolean;

export interface CompleteResult {
  baseVersionId: string | null;
  carriedOver: number;
  changed: number;
}

/**
 * Commit an extraction: values + carry-over + status flip, all-or-nothing, fenced by the claim token.
 * Runs under the document lock so a review landing on the base version concurrently is either
 * fully before (and carried over) or rejected afterwards (base no longer reviewable).
 */
export async function completeExtraction(
  db: Db,
  input: {
    claim: Pick<Claim, 'versionId' | 'token' | 'attemptNo'>;
    values: NewValue[];
    log: AttemptLog;
    isEvidenceUnchanged: EvidenceUnchangedFn;
  },
): Promise<CompleteResult> {
  const { claim } = input;
  return db.$transaction(
    async (tx) => {
      const version = await tx.documentVersion.findUniqueOrThrow({
        where: { id: claim.versionId },
        select: { documentId: true, versionNumber: true, parsedText: true },
      });
      await lockDocument(tx, version.documentId);

      const base = await tx.documentVersion.findFirst({
        where: {
          documentId: version.documentId,
          status: 'extracted',
          versionNumber: { lt: version.versionNumber },
        },
        orderBy: { versionNumber: 'desc' },
        select: {
          id: true,
          values: { include: { reviews: { orderBy: { createdAt: 'desc' }, take: 1 } } },
        },
      });

      const { count } = await tx.documentVersion.updateMany({
        where: { id: claim.versionId, status: 'extracting', claimToken: claim.token },
        data: {
          status: 'extracted',
          claimToken: null,
          leaseUntil: null,
          lastError: null,
          extractedAt: new Date(),
          baseVersionId: base?.id ?? null,
        },
      });
      if (count === 0) throw new ClaimLostError(claim.versionId);

      const text = version.parsedText ?? '';
      let carriedOver = 0;
      let changed = 0;
      for (const v of input.values) {
        const prior = base?.values.find((p) => p.field === v.field);
        const unchanged = prior ? input.isEvidenceUnchanged(prior, v, text) : null;
        const created = await tx.extractedValue.create({
          data: {
            versionId: claim.versionId,
            ...v,
            previousValueId: prior?.id ?? null,
            evidenceChanged: unchanged === null ? null : !unchanged,
          },
        });
        const priorReview = prior?.reviews[0];
        if (unchanged && priorReview) {
          await tx.review.create({
            data: {
              valueId: created.id,
              action: priorReview.action,
              correctedValue: priorReview.correctedValue,
              note: priorReview.note,
              carriedFromReviewId: priorReview.id,
            },
          });
          carriedOver++;
        }
        if (unchanged === false) changed++;
      }

      await tx.extractionAttempt.updateMany({
        where: { versionId: claim.versionId, attemptNo: claim.attemptNo },
        data: { outcome: 'succeeded', finishedAt: new Date(), ...attemptLogData(input.log) },
      });
      return { baseVersionId: base?.id ?? null, carriedOver, changed };
    },
    { timeout: 15_000 },
  );
}

export type FailOutcome = 'requeued' | 'failed' | 'lost';

/**
 * Record a failed attempt. Transient errors go back to `queued` with exponential backoff while the
 * attempt budget lasts; anything else (or an exhausted budget) is a visible, retryable `failed`.
 */
export async function failExtraction(
  db: Db,
  input: {
    claim: Pick<Claim, 'versionId' | 'token' | 'attemptNo'>;
    error: string;
    transient: boolean;
    backoffMs: number;
    log?: AttemptLog;
  },
): Promise<FailOutcome> {
  const { claim } = input;
  return db.$transaction(async (tx) => {
    const v = await tx.documentVersion.findUnique({
      where: { id: claim.versionId },
      select: { attempts: true, attemptLimit: true },
    });
    const retry = !!v && input.transient && v.attempts < v.attemptLimit;
    const { count } = await tx.documentVersion.updateMany({
      where: { id: claim.versionId, status: 'extracting', claimToken: claim.token },
      data: retry
        ? {
            status: 'queued',
            claimToken: null,
            leaseUntil: null,
            lastError: input.error,
            notBefore: new Date(Date.now() + input.backoffMs * 2 ** Math.max(0, v!.attempts - 1)),
          }
        : { status: 'failed', claimToken: null, leaseUntil: null, lastError: input.error },
    });
    await tx.extractionAttempt.updateMany({
      where: { versionId: claim.versionId, attemptNo: claim.attemptNo, outcome: 'running' },
      data: {
        outcome: count === 1 ? 'failed' : 'abandoned',
        finishedAt: new Date(),
        error: input.error,
        ...attemptLogData(input.log ?? {}),
      },
    });
    if (count === 0) return 'lost';
    return retry ? 'requeued' : 'failed';
  });
}

/** Attach debug info (prompt / raw response) to an attempt whose claim was lost, without touching the version. */
export async function finishLostAttempt(
  db: Db,
  claim: Pick<Claim, 'versionId' | 'attemptNo'>,
  log: AttemptLog,
): Promise<void> {
  await db.extractionAttempt.updateMany({
    where: { versionId: claim.versionId, attemptNo: claim.attemptNo, outcome: 'running' },
    data: {
      outcome: 'abandoned',
      finishedAt: new Date(),
      error: 'claim lost before commit; results discarded',
      ...attemptLogData(log),
    },
  });
  // If it was superseded the row already says so; just make sure the debug payload is kept.
  await db.extractionAttempt.updateMany({
    where: {
      versionId: claim.versionId,
      attemptNo: claim.attemptNo,
      rawResponse: { equals: Prisma.DbNull },
    },
    data: attemptLogData(log),
  });
}

// ---------------------------------------------------------------------------------------------
// Reconciler side
// ---------------------------------------------------------------------------------------------

/** Versions that should be on the queue right now (the outbox). */
export async function findDueQueued(
  db: Db,
  limit = 100,
): Promise<Pick<DocumentVersion, 'id' | 'attempts'>[]> {
  return db.documentVersion.findMany({
    where: { status: 'queued', OR: [{ notBefore: null }, { notBefore: { lte: new Date() } }] },
    orderBy: { createdAt: 'asc' },
    take: limit,
    select: { id: true, attempts: true },
  });
}

/**
 * Workers that died mid-extraction stop heartbeating; once the lease expires the version goes back
 * to `queued` (or `failed` if its attempt budget is spent). Fenced on the token we read, so a worker
 * that was merely slow and heartbeats in between is left alone.
 */
export async function reapExpiredLeases(
  db: Db,
  limit = 100,
): Promise<{ requeued: string[]; failed: string[] }> {
  const expired = await db.documentVersion.findMany({
    where: { status: 'extracting', leaseUntil: { lt: new Date() } },
    select: { id: true, claimToken: true, attempts: true, attemptLimit: true },
    take: limit,
  });
  const requeued: string[] = [];
  const failed: string[] = [];
  for (const v of expired) {
    const exhausted = v.attempts >= v.attemptLimit;
    const error = `worker stopped responding during attempt ${v.attempts} (lease expired)`;
    const { count } = await db.documentVersion.updateMany({
      where: {
        id: v.id,
        status: 'extracting',
        claimToken: v.claimToken,
        leaseUntil: { lt: new Date() },
      },
      data: exhausted
        ? { status: 'failed', claimToken: null, leaseUntil: null, lastError: error }
        : { status: 'queued', claimToken: null, leaseUntil: null, lastError: error },
    });
    if (count === 0) continue;
    await db.extractionAttempt.updateMany({
      where: { versionId: v.id, claimToken: v.claimToken!, outcome: 'running' },
      data: { outcome: 'abandoned', finishedAt: new Date(), error },
    });
    (exhausted ? failed : requeued).push(v.id);
  }
  return { requeued, failed };
}

// ---------------------------------------------------------------------------------------------
// User actions
// ---------------------------------------------------------------------------------------------

/** Manual retry of a failed current version: back to `queued` with a fresh attempt budget. */
export async function retryDocument(db: Db, documentId: string): Promise<VersionSummaryRow> {
  return db.$transaction(async (tx) => {
    await lockDocument(tx, documentId);
    const latest = await tx.documentVersion.findFirst({
      where: { documentId },
      orderBy: { versionNumber: 'desc' },
      select: { id: true, status: true, attempts: true },
    });
    if (!latest) throw new NotFoundError(`document ${documentId} has no versions`);
    if (latest.status !== 'failed') {
      throw new ConflictError(
        `only a failed version can be retried (current is ${latest.status})`,
        'not_failed',
      );
    }
    return tx.documentVersion.update({
      where: { id: latest.id },
      data: {
        status: 'queued',
        notBefore: null,
        attemptLimit: latest.attempts + DEFAULT_ATTEMPT_LIMIT,
      },
      select: versionSummarySelect,
    });
  });
}

/** The version reviewers act on: the latest extracted one. Older extracted versions are read-only history. */
export async function reviewableVersionId(tx: Tx | Db, documentId: string): Promise<string | null> {
  const v = await tx.documentVersion.findFirst({
    where: { documentId, status: 'extracted' },
    orderBy: { versionNumber: 'desc' },
    select: { id: true },
  });
  return v?.id ?? null;
}

/** Append a review. Corrections are validated with the same parser that validates LLM output. */
export async function reviewValue(db: Db, valueId: string, input: ReviewRequest): Promise<Review> {
  return db.$transaction(async (tx) => {
    const value = await tx.extractedValue.findUnique({
      where: { id: valueId },
      select: {
        id: true,
        fieldType: true,
        versionId: true,
        version: { select: { documentId: true, versionNumber: true } },
      },
    });
    if (!value) throw new NotFoundError(`value ${valueId} not found`);
    await lockDocument(tx, value.version.documentId);
    if ((await reviewableVersionId(tx, value.version.documentId)) !== value.versionId) {
      throw new ConflictError(
        `version ${value.version.versionNumber} has been replaced by a newer extracted version and is read-only`,
        'version_not_reviewable',
      );
    }
    let correctedValue: string | null = null;
    if (input.action === 'correct') {
      const parsed = parseFieldValue(value.fieldType, input.value);
      if (!parsed.ok) throw new ValidationError(`invalid ${value.fieldType}: ${parsed.error}`);
      correctedValue = parsed.value;
    }
    return tx.review.create({
      data: { valueId, action: input.action, correctedValue, note: input.note || null },
    });
  });
}
