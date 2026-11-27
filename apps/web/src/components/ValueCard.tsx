import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  formatFieldValue,
  parseFieldValue,
  type ReviewView,
  type ValueView,
} from '@lomi/contracts';
import { api } from '../lib/api';

const label = (field: string) => field.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

function Badge({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${className}`}
    >
      {children}
    </span>
  );
}

function reviewText(r: ReviewView, type: ValueView['fieldType']) {
  return r.action === 'approve'
    ? 'approved'
    : `corrected to ${formatFieldValue(type, r.correctedValue)}`;
}

export function ValueCard({
  value: v,
  documentId,
  reviewable,
  active,
  onFocus,
}: {
  value: ValueView;
  documentId: string;
  reviewable: boolean;
  active: boolean;
  onFocus: () => void;
}) {
  const qc = useQueryClient();
  const [correcting, setCorrecting] = useState(false);
  const [changing, setChanging] = useState(false);
  const [draft, setDraft] = useState(v.effectiveValue ?? '');
  const [note, setNote] = useState('');
  const review = useMutation({
    mutationFn: (body: Parameters<typeof api.review>[1]) => api.review(v.id, body),
    onSuccess: () => {
      setCorrecting(false);
      setNote('');
      return Promise.all([
        qc.invalidateQueries({ queryKey: ['document', documentId] }),
        qc.invalidateQueries({ queryKey: ['documents'] }),
      ]);
    },
  });
  const draftCheck = parseFieldValue(v.fieldType, draft);
  const pending = v.reviewState === 'pending';
  const isGap = v.value === null;

  const border = pending
    ? v.evidenceChanged
      ? 'border-l-orange-500'
      : 'border-l-amber-400'
    : 'border-l-emerald-400';

  return (
    <div
      onClick={onFocus}
      className={`rounded border border-l-4 bg-white p-3 shadow-sm ${border} ${active ? 'ring-2 ring-amber-300' : 'border-slate-200'}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-slate-600">{label(v.field)}</span>
        <span className="text-[11px] text-slate-400">{v.fieldType}</span>
        <span className="ml-auto flex gap-1">
          {v.evidenceChanged && pending && (
            <Badge className="bg-orange-100 text-orange-800">
              changed since v{v.previous?.versionNumber}
            </Badge>
          )}
          {isGap && <Badge className="bg-slate-200 text-slate-700">gap</Badge>}
          {pending && <Badge className="bg-amber-100 text-amber-800">needs review</Badge>}
          {v.reviewState === 'approved' && (
            <Badge className="bg-emerald-100 text-emerald-800">approved</Badge>
          )}
          {v.reviewState === 'corrected' && (
            <Badge className="bg-indigo-100 text-indigo-800">corrected</Badge>
          )}
          {v.reviewState === 'carried_over' && (
            <Badge className="bg-emerald-50 text-emerald-700">
              carried over from v{v.review?.carriedFrom?.versionNumber} ·{' '}
              {v.review?.action === 'correct' ? 'corrected' : 'approved'}
            </Badge>
          )}
        </span>
      </div>

      <div className="mt-1 text-lg font-semibold">
        {v.effectiveValue !== null ? (
          formatFieldValue(v.fieldType, v.effectiveValue)
        ) : (
          <span className="text-slate-400">not found</span>
        )}
        {v.review?.correctedValue !== null &&
          v.review?.correctedValue !== undefined &&
          v.value !== null && (
            <span
              className="ml-2 text-sm font-normal text-slate-400 line-through"
              title="extracted by the LLM"
            >
              {formatFieldValue(v.fieldType, v.value)}
            </span>
          )}
      </div>

      {isGap ? (
        <p className="mt-2 rounded bg-slate-100 px-2 py-1 text-sm text-slate-700">
          <span className="font-medium">Why it's a gap:</span> {v.gapReason}
        </p>
      ) : (
        <blockquote className="mt-2 border-l-2 border-slate-300 pl-2 font-mono text-xs text-slate-600">
          “{v.evidence}”
        </blockquote>
      )}

      {v.review?.note && <p className="mt-1 text-xs text-slate-500">Note: {v.review.note}</p>}

      {v.previous && v.evidenceChanged && (
        <div className="mt-2 rounded bg-orange-50 px-2 py-1 text-xs text-orange-900">
          <div>
            <span className="font-semibold">Previously in v{v.previous.versionNumber}:</span>{' '}
            {v.previous.value !== null
              ? formatFieldValue(v.fieldType, v.previous.value)
              : `gap (${v.previous.gapReason})`}
            {v.previous.review
              ? ` — ${reviewText(v.previous.review, v.fieldType)}`
              : ' — not reviewed'}
            {v.previous.review?.note ? ` (“${v.previous.review.note}”)` : ''}
          </div>
          {v.previous.evidence && (
            <div className="font-mono text-orange-800/80">“{v.previous.evidence}”</div>
          )}
        </div>
      )}

      {reviewable && !pending && !changing && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            setChanging(true);
          }}
          className="mt-2 text-xs text-slate-500 hover:underline"
        >
          Change review
        </button>
      )}

      {reviewable && (pending || changing) && (
        <div className="mt-3" onClick={(e) => e.stopPropagation()}>
          {!correcting ? (
            <div className="flex gap-2">
              <button
                disabled={review.isPending}
                onClick={() => review.mutate({ action: 'approve' })}
                className="rounded bg-emerald-600 px-3 py-1 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {isGap ? 'Confirm not in document' : 'Approve'}
              </button>
              <button
                onClick={() => setCorrecting(true)}
                className="rounded border border-slate-300 px-3 py-1 text-sm font-medium hover:bg-slate-50"
              >
                {isGap ? 'Enter value' : 'Correct'}
              </button>
            </div>
          ) : (
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (draftCheck.ok)
                  review.mutate({ action: 'correct', value: draft, note: note || undefined });
              }}
            >
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={`Correct ${v.fieldType}`}
                className="rounded border border-slate-300 px-2 py-1 text-sm"
              />
              {draft && !draftCheck.ok && (
                <span className="text-xs text-red-600">{draftCheck.error}</span>
              )}
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Note (optional)"
                className="rounded border border-slate-300 px-2 py-1 text-sm"
              />
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={!draftCheck.ok || review.isPending}
                  className="rounded bg-indigo-600 px-3 py-1 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  Save correction
                </button>
                <button
                  type="button"
                  onClick={() => setCorrecting(false)}
                  className="px-2 text-sm text-slate-600"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
          {review.error && (
            <p className="mt-1 text-xs text-red-600">{(review.error as Error).message}</p>
          )}
        </div>
      )}
    </div>
  );
}
