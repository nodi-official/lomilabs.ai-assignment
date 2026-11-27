import type { ProgressCounts, ValueView, VersionStatus } from '@lomi/contracts';

/**
 * What needs a reviewer, in order:
 *   0 changed since the previous version (pending)  — the re-review the revision caused
 *   1 pending values
 *   2 pending gaps
 *   3 corrected / approved on this version
 *   4 carried over unchanged
 */
export function attentionRank(v: ValueView): number {
  if (v.reviewState === 'pending') {
    if (v.evidenceChanged) return 0;
    return v.value === null ? 2 : 1;
  }
  if (v.reviewState === 'carried_over') return 4;
  return 3;
}

export function sortByAttention(values: ValueView[]): ValueView[] {
  return values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => attentionRank(a.v) - attentionRank(b.v) || a.i - b.i)
    .map(({ v }) => v);
}

export type Tone = 'info' | 'warn' | 'danger' | 'ok';

/** The one sentence a reviewer reads first. */
export function headline(input: {
  status: VersionStatus;
  currentVersionNumber: number;
  reviewableVersionNumber: number | null;
  progress: ProgressCounts;
  values: ValueView[];
  lastError: string | null;
}): { tone: Tone; text: string } {
  const { status, currentVersionNumber: cur, reviewableVersionNumber: rev, progress } = input;
  const olderNote = rev !== null && rev !== cur ? ` v${rev} below is still reviewable.` : '';
  if (status === 'queued')
    return { tone: 'info', text: `v${cur} is queued for extraction.${olderNote}` };
  if (status === 'extracting') return { tone: 'info', text: `Extracting v${cur}…${olderNote}` };
  if (status === 'failed')
    return {
      tone: 'danger',
      text: `Extraction of v${cur} failed: ${input.lastError ?? 'unknown error'}.${olderNote}`,
    };
  if (status === 'superseded') return { tone: 'info', text: `v${cur} was superseded.` };

  const changed = input.values.filter(
    (v) => v.reviewState === 'pending' && v.evidenceChanged,
  ).length;
  const gaps = input.values.filter((v) => v.reviewState === 'pending' && v.value === null).length;
  if (progress.pending === 0) return { tone: 'ok', text: 'All values reviewed.' };
  const parts = [
    `${progress.pending} value${progress.pending === 1 ? '' : 's'} need${progress.pending === 1 ? 's' : ''} review`,
  ];
  if (changed) parts.push(`${changed} changed since v${cur - 1}`);
  if (gaps) parts.push(`${gaps} not found in the document`);
  if (progress.carriedOver) parts.push(`${progress.carriedOver} carried over unchanged`);
  return { tone: 'warn', text: `${parts.join(' · ')}.` };
}
