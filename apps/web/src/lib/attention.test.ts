import { describe, expect, it } from 'vitest';
import type { ProgressCounts, ValueView } from '@lomi/contracts';
import { headline, sortByAttention } from './attention';

const v = (field: string, over: Partial<ValueView>): ValueView => ({
  id: field,
  field,
  fieldType: 'string',
  value: 'x',
  gapReason: null,
  evidence: 'x',
  evidenceStart: 0,
  evidenceEnd: 1,
  effectiveValue: 'x',
  reviewState: 'pending',
  review: null,
  evidenceChanged: null,
  previous: null,
  ...over,
});
const progress = (p: Partial<ProgressCounts>): ProgressCounts => ({
  versionNumber: 2,
  total: 5,
  pending: 0,
  approved: 0,
  corrected: 0,
  carriedOver: 0,
  ...p,
});

describe('sortByAttention', () => {
  it('puts changed-pending first, carried-over last', () => {
    const sorted = sortByAttention([
      v('carried', { reviewState: 'carried_over', evidenceChanged: false }),
      v('approved', { reviewState: 'approved' }),
      v('gap', { value: null }),
      v('pending', {}),
      v('changed', { evidenceChanged: true }),
    ]);
    expect(sorted.map((x) => x.field)).toEqual([
      'changed',
      'pending',
      'gap',
      'approved',
      'carried',
    ]);
  });
});

describe('headline', () => {
  const base = { currentVersionNumber: 2, reviewableVersionNumber: 2, lastError: null };
  it('after re-extraction, says exactly what changed', () => {
    const values = [
      v('a', { evidenceChanged: true }),
      v('b', { evidenceChanged: true }),
      v('c', { reviewState: 'carried_over' }),
    ];
    expect(
      headline({
        ...base,
        status: 'extracted',
        progress: progress({ pending: 2, carriedOver: 3 }),
        values,
      }).text,
    ).toBe('2 values need review · 2 changed since v1 · 3 carried over unchanged.');
  });
  it('mentions the older reviewable version while a new one is in flight', () => {
    const h = headline({
      ...base,
      reviewableVersionNumber: 1,
      status: 'extracting',
      progress: progress({}),
      values: [],
    });
    expect(h.text).toBe('Extracting v2… v1 below is still reviewable.');
  });
  it('failure is a visible, red state', () => {
    expect(
      headline({
        ...base,
        status: 'failed',
        lastError: 'LLM 529',
        progress: progress({}),
        values: [],
      }),
    ).toMatchObject({ tone: 'danger' });
  });
  it('all done', () => {
    expect(
      headline({ ...base, status: 'extracted', progress: progress({ approved: 5 }), values: [] })
        .tone,
    ).toBe('ok');
  });
});
