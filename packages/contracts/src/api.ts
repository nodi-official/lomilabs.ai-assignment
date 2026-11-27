import { z } from 'zod';
import { DOCUMENT_TYPES, type DocumentType, type FieldType } from './fields';

// ---- Requests ----------------------------------------------------------------

export const createDocumentSchema = z.object({
  type: z.enum(DOCUMENT_TYPES),
  title: z.string().trim().min(1).max(200).optional(),
});
export type CreateDocumentRequest = z.infer<typeof createDocumentSchema>;

export const reviewRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve'),
    note: z.string().trim().max(2000).optional(),
  }),
  z.object({
    action: z.literal('correct'),
    value: z.string().trim().min(1, 'a corrected value is required'),
    note: z.string().trim().max(2000).optional(),
  }),
]);
export type ReviewRequest = z.infer<typeof reviewRequestSchema>;

// ---- Responses ---------------------------------------------------------------

export const VERSION_STATUSES = [
  'queued',
  'extracting',
  'extracted',
  'failed',
  'superseded',
] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];

/** Derived from the latest review row; never stored. */
export type ReviewState = 'pending' | 'approved' | 'corrected' | 'carried_over';

export interface ProgressCounts {
  /** The version these counts describe (the reviewable one); null if nothing is extracted yet. */
  versionNumber: number | null;
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
}

export interface ReviewView {
  id: string;
  action: 'approve' | 'correct';
  correctedValue: string | null;
  note: string | null;
  createdAt: string;
  /** Present when this review was copied from an earlier version. */
  carriedFrom: { reviewId: string; versionNumber: number } | null;
}

export interface PreviousValueView {
  valueId: string;
  versionNumber: number;
  value: string | null;
  gapReason: string | null;
  evidence: string | null;
  review: ReviewView | null;
}

export interface ValueView {
  id: string;
  field: string;
  fieldType: FieldType;
  /** What the LLM extracted (after validation). null = gap. */
  value: string | null;
  gapReason: string | null;
  evidence: string | null;
  /** Offsets into the version's parsed text, for highlighting. */
  evidenceStart: number | null;
  evidenceEnd: number | null;
  /** correction ?? value */
  effectiveValue: string | null;
  reviewState: ReviewState;
  review: ReviewView | null;
  /** null on a document's first extracted version. */
  evidenceChanged: boolean | null;
  previous: PreviousValueView | null;
}

export interface AttemptView {
  attemptNo: number;
  outcome: 'running' | 'succeeded' | 'failed' | 'abandoned' | 'superseded';
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  model: string | null;
}

export interface VersionSummary {
  id: string;
  versionNumber: number;
  fileName: string;
  status: VersionStatus;
  createdAt: string;
  extractedAt: string | null;
  lastError: string | null;
  attempts: number;
}

export interface VersionDetail extends VersionSummary {
  documentId: string;
  isCurrent: boolean;
  /** Reviews are only accepted on the current version. */
  reviewable: boolean;
  baseVersionNumber: number | null;
  parsedText: string | null;
  values: ValueView[];
  progress: ProgressCounts;
  extractionAttempts: AttemptView[];
}

export interface DocumentSummary {
  id: string;
  type: DocumentType;
  title: string;
  createdAt: string;
  /** Status of the current (latest) version. */
  status: VersionStatus;
  currentVersion: VersionSummary;
  /**
   * Latest extracted version — the one reviewers act on. Equals the current version once it is
   * extracted; while a newer version is queued/extracting/failed it is the previous one.
   */
  reviewableVersionNumber: number | null;
  progress: ProgressCounts;
}

export interface DocumentDetail extends Omit<DocumentSummary, 'currentVersion'> {
  currentVersion: VersionDetail;
  versions: VersionSummary[];
}

/** Full debugging record of one extraction attempt (prompt + raw LLM response). */
export interface AttemptDebugView extends AttemptView {
  llmProvider: string | null;
  promptVersion: string | null;
  prompt: unknown;
  rawResponse: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
}

export interface ApiError {
  statusCode: number;
  error: string;
  message: string;
  details?: unknown;
}
