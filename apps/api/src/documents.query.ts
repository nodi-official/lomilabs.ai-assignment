import { Inject, Injectable } from '@nestjs/common';
import {
  FIELD_DEFINITIONS,
  type AttemptDebugView,
  type DocumentDetail,
  type DocumentSummary,
  type ProgressCounts,
  type ReviewState,
  type ReviewView,
  type ValueView,
  type VersionDetail,
  type VersionSummary,
} from '@lomi/contracts';
import {
  NotFoundError,
  Prisma,
  versionSummarySelect,
  type Db,
  type VersionSummaryRow,
} from '@lomi/db';
import { DB } from './config';

/** Read models: shapes the HTTP responses. All writes live in @lomi/db transitions. */

const latestReview = {
  orderBy: { createdAt: 'desc' },
  take: 1,
  include: {
    carriedFrom: {
      select: { id: true, value: { select: { version: { select: { versionNumber: true } } } } },
    },
  },
} satisfies Prisma.ExtractedValue$reviewsArgs;

const valueInclude = {
  reviews: latestReview,
  previousValue: {
    include: { version: { select: { versionNumber: true } }, reviews: latestReview },
  },
} satisfies Prisma.ExtractedValueInclude;

type ReviewRow = Prisma.ReviewGetPayload<{ include: (typeof latestReview)['include'] }>;
type ValueRow = Prisma.ExtractedValueGetPayload<{ include: typeof valueInclude }>;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toReviewView(r: ReviewRow | undefined): ReviewView | null {
  if (!r) return null;
  return {
    id: r.id,
    action: r.action,
    correctedValue: r.correctedValue,
    note: r.note,
    createdAt: r.createdAt.toISOString(),
    carriedFrom: r.carriedFrom
      ? { reviewId: r.carriedFrom.id, versionNumber: r.carriedFrom.value.version.versionNumber }
      : null,
  };
}

export function reviewStateOf(
  r: { action: string; carriedFromReviewId: string | null } | undefined,
): ReviewState {
  if (!r) return 'pending';
  if (r.carriedFromReviewId) return 'carried_over';
  return r.action === 'correct' ? 'corrected' : 'approved';
}

export function progressOf(
  versionNumber: number | null,
  values: { reviews: { action: string; carriedFromReviewId: string | null }[] }[],
): ProgressCounts {
  const counts: ProgressCounts = {
    versionNumber,
    total: values.length,
    pending: 0,
    approved: 0,
    corrected: 0,
    carriedOver: 0,
  };
  for (const v of values) {
    const state = reviewStateOf(v.reviews[0]);
    if (state === 'pending') counts.pending++;
    else if (state === 'approved') counts.approved++;
    else if (state === 'corrected') counts.corrected++;
    else counts.carriedOver++;
  }
  return counts;
}

function toValueView(v: ValueRow): ValueView {
  const review = v.reviews[0];
  return {
    id: v.id,
    field: v.field,
    fieldType: v.fieldType,
    value: v.value,
    gapReason: v.gapReason,
    evidence: v.evidence,
    evidenceStart: v.evidenceStart,
    evidenceEnd: v.evidenceEnd,
    effectiveValue: review?.correctedValue ?? v.value,
    reviewState: reviewStateOf(review),
    review: toReviewView(review),
    evidenceChanged: v.evidenceChanged,
    previous: v.previousValue
      ? {
          valueId: v.previousValue.id,
          versionNumber: v.previousValue.version.versionNumber,
          value: v.previousValue.value,
          gapReason: v.previousValue.gapReason,
          evidence: v.previousValue.evidence,
          review: toReviewView(v.previousValue.reviews[0]),
        }
      : null,
  };
}

function toVersionSummary(v: VersionSummaryRow): VersionSummary {
  return {
    id: v.id,
    versionNumber: v.versionNumber,
    fileName: v.fileName,
    status: v.status,
    createdAt: v.createdAt.toISOString(),
    extractedAt: iso(v.extractedAt),
    lastError: v.lastError,
    attempts: v.attempts,
  };
}

function fieldOrder(type: keyof typeof FIELD_DEFINITIONS, field: string): number {
  const i = FIELD_DEFINITIONS[type].findIndex((f) => f.field === field);
  return i === -1 ? Number.MAX_SAFE_INTEGER : i;
}

@Injectable()
export class DocumentsQuery {
  constructor(@Inject(DB) private readonly db: Db) {}

  async list(): Promise<DocumentSummary[]> {
    const docs = await this.db.document.findMany({
      orderBy: { createdAt: 'desc' },
      include: { versions: { select: versionSummarySelect, orderBy: { versionNumber: 'desc' } } },
    });
    const reviewableIds = docs
      .map((d) => d.versions.find((v) => v.status === 'extracted')?.id)
      .filter((id): id is string => !!id);
    const values = await this.db.extractedValue.findMany({
      where: { versionId: { in: reviewableIds } },
      select: {
        versionId: true,
        reviews: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { action: true, carriedFromReviewId: true },
        },
      },
    });
    return docs.map((d) => {
      const current = d.versions[0]!;
      const reviewable = d.versions.find((v) => v.status === 'extracted');
      return {
        id: d.id,
        type: d.type,
        title: d.title,
        createdAt: d.createdAt.toISOString(),
        status: current.status,
        currentVersion: toVersionSummary(current),
        reviewableVersionNumber: reviewable?.versionNumber ?? null,
        progress: progressOf(
          reviewable?.versionNumber ?? null,
          reviewable ? values.filter((v) => v.versionId === reviewable.id) : [],
        ),
      };
    });
  }

  async get(documentId: string): Promise<DocumentDetail> {
    const doc = await this.db.document.findUnique({
      where: { id: documentId },
      include: { versions: { select: versionSummarySelect, orderBy: { versionNumber: 'desc' } } },
    });
    if (!doc) throw new NotFoundError(`document ${documentId} not found`);
    const current = doc.versions[0]!;
    const reviewable = doc.versions.find((v) => v.status === 'extracted');
    const currentVersion = await this.version(documentId, current.versionNumber);
    const progress =
      reviewable?.id === current.id ? currentVersion.progress : await this.progress(documentId);
    return {
      id: doc.id,
      type: doc.type,
      title: doc.title,
      createdAt: doc.createdAt.toISOString(),
      status: current.status,
      currentVersion,
      reviewableVersionNumber: reviewable?.versionNumber ?? null,
      progress,
      versions: doc.versions.map(toVersionSummary),
    };
  }

  async version(documentId: string, versionNumber: number): Promise<VersionDetail> {
    const v = await this.db.documentVersion.findUnique({
      where: { documentId_versionNumber: { documentId, versionNumber } },
      select: {
        ...versionSummarySelect,
        parsedText: true,
        document: { select: { type: true } },
        baseVersion: { select: { versionNumber: true } },
        values: { include: valueInclude },
        attemptsLog: {
          orderBy: { attemptNo: 'asc' },
          select: {
            attemptNo: true,
            outcome: true,
            error: true,
            startedAt: true,
            finishedAt: true,
            model: true,
          },
        },
      },
    });
    if (!v) throw new NotFoundError(`document ${documentId} has no version ${versionNumber}`);
    const latest = await this.db.documentVersion.aggregate({
      where: { documentId },
      _max: { versionNumber: true },
    });
    const reviewable = await this.db.documentVersion.findFirst({
      where: { documentId, status: 'extracted' },
      orderBy: { versionNumber: 'desc' },
      select: { id: true },
    });
    const values = [...v.values].sort(
      (a, b) => fieldOrder(v.document.type, a.field) - fieldOrder(v.document.type, b.field),
    );
    return {
      ...toVersionSummary(v),
      documentId,
      isCurrent: latest._max.versionNumber === v.versionNumber,
      reviewable: reviewable?.id === v.id,
      baseVersionNumber: v.baseVersion?.versionNumber ?? null,
      parsedText: v.parsedText,
      values: values.map(toValueView),
      progress: progressOf(v.status === 'extracted' ? v.versionNumber : null, values),
      extractionAttempts: v.attemptsLog.map((a) => ({
        ...a,
        startedAt: a.startedAt.toISOString(),
        finishedAt: iso(a.finishedAt),
      })),
    };
  }

  /** Progress of the reviewable (latest extracted) version. */
  async progress(documentId: string): Promise<ProgressCounts> {
    if (!(await this.db.document.findUnique({ where: { id: documentId }, select: { id: true } }))) {
      throw new NotFoundError(`document ${documentId} not found`);
    }
    const reviewable = await this.db.documentVersion.findFirst({
      where: { documentId, status: 'extracted' },
      orderBy: { versionNumber: 'desc' },
      select: {
        versionNumber: true,
        values: {
          select: {
            reviews: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { action: true, carriedFromReviewId: true },
            },
          },
        },
      },
    });
    return progressOf(reviewable?.versionNumber ?? null, reviewable?.values ?? []);
  }

  async attempts(documentId: string, versionNumber: number): Promise<AttemptDebugView[]> {
    const v = await this.db.documentVersion.findUnique({
      where: { documentId_versionNumber: { documentId, versionNumber } },
      select: { attemptsLog: { orderBy: { attemptNo: 'asc' } } },
    });
    if (!v) throw new NotFoundError(`document ${documentId} has no version ${versionNumber}`);
    return v.attemptsLog.map((a) => ({
      attemptNo: a.attemptNo,
      outcome: a.outcome,
      error: a.error,
      startedAt: a.startedAt.toISOString(),
      finishedAt: iso(a.finishedAt),
      model: a.model,
      llmProvider: a.llmProvider,
      promptVersion: a.promptVersion,
      prompt: a.prompt,
      rawResponse: a.rawResponse,
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      durationMs: a.durationMs,
    }));
  }

  async file(
    documentId: string,
    versionNumber: number,
  ): Promise<{ name: string; bytes: Uint8Array }> {
    const v = await this.db.documentVersion.findUnique({
      where: { documentId_versionNumber: { documentId, versionNumber } },
      select: { fileName: true, fileBytes: true },
    });
    if (!v) throw new NotFoundError(`document ${documentId} has no version ${versionNumber}`);
    return { name: v.fileName, bytes: v.fileBytes };
  }
}
