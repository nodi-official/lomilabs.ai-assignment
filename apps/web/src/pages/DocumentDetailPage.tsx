import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { DocumentText } from '../components/DocumentText';
import { ProgressBar } from '../components/ProgressBar';
import { StatusBadge } from '../components/StatusBadge';
import { UploadButton } from '../components/UploadButton';
import { ValueCard } from '../components/ValueCard';
import { api, IN_FLIGHT } from '../lib/api';
import { headline, sortByAttention, type Tone } from '../lib/attention';

const TONE: Record<Tone, string> = {
  info: 'border-sky-200 bg-sky-50 text-sky-900',
  warn: 'border-amber-200 bg-amber-50 text-amber-900',
  danger: 'border-red-200 bg-red-50 text-red-900',
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-900',
};

export function DocumentDetailPage() {
  const { id = '' } = useParams();
  const [search, setSearch] = useSearchParams();
  const qc = useQueryClient();
  const [activeId, setActiveId] = useState<string | null>(null);

  const doc = useQuery({
    queryKey: ['document', id],
    queryFn: () => api.getDocument(id),
    refetchInterval: (q) => (q.state.data && IN_FLIGHT.has(q.state.data.status) ? 2_000 : false),
  });

  const d = doc.data;
  const current = d?.currentVersion;
  // Which version's values to show: ?v=N, else the current one if extracted, else the latest extracted one.
  const requested = search.get('v') ? Number(search.get('v')) : null;
  const shownNumber =
    requested ??
    (current?.status === 'extracted'
      ? current.versionNumber
      : (d?.reviewableVersionNumber ?? current?.versionNumber));
  const needsFetch = !!d && shownNumber !== undefined && shownNumber !== current?.versionNumber;
  const other = useQuery({
    queryKey: ['document', id, 'version', shownNumber],
    queryFn: () => api.getVersion(id, shownNumber!),
    enabled: needsFetch,
  });
  const shown = needsFetch ? other.data : current;

  const invalidate = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['document', id] }),
      qc.invalidateQueries({ queryKey: ['documents'] }),
    ]);
  const newVersion = useMutation({
    mutationFn: (f: File) => api.addVersion(id, f),
    onSuccess: () => {
      setSearch({});
      return invalidate();
    },
  });
  const retry = useMutation({ mutationFn: () => api.retry(id), onSuccess: invalidate });

  const values = useMemo(() => (shown ? sortByAttention(shown.values) : []), [shown]);

  if (doc.isLoading) return <p className="text-slate-500">Loading…</p>;
  if (doc.error || !d || !current)
    return <p className="text-red-600">Could not load document: {(doc.error as Error)?.message}</p>;

  const banner = headline({
    status: current.status,
    currentVersionNumber: current.versionNumber,
    reviewableVersionNumber: d.reviewableVersionNumber,
    progress: d.progress,
    values: d.reviewableVersionNumber === current.versionNumber ? current.values : [],
    lastError: current.lastError,
  });
  const historical = shown && !shown.reviewable && shown.versionNumber !== current.versionNumber;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link to="/" className="text-sm text-slate-500 hover:underline">
            ← All documents
          </Link>
          <h1 className="text-2xl font-semibold">{d.title}</h1>
          <div className="mt-1 flex items-center gap-2 text-sm text-slate-600">
            <span>{d.type.replace('_', ' ')}</span>·<span>current v{current.versionNumber}</span>
            <StatusBadge status={current.status} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          {current.status === 'failed' && (
            <button
              onClick={() => retry.mutate()}
              disabled={retry.isPending}
              className="rounded bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
            >
              Retry extraction
            </button>
          )}
          <UploadButton
            label="Upload new version"
            onFile={(f) => newVersion.mutate(f)}
            disabled={newVersion.isPending}
          />
        </div>
      </div>
      {newVersion.error && (
        <p className="text-sm text-red-600">{(newVersion.error as Error).message}</p>
      )}

      <div className={`rounded border px-4 py-3 font-medium ${TONE[banner.tone]}`}>
        {banner.text}
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-1 text-sm">
          <span className="text-slate-500">Version:</span>
          {d.versions.map((v) => (
            <button
              key={v.id}
              onClick={() =>
                setSearch(
                  v.versionNumber === current.versionNumber ? {} : { v: String(v.versionNumber) },
                )
              }
              className={`rounded px-2 py-0.5 ${v.versionNumber === shown?.versionNumber ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50'}`}
              title={v.status}
            >
              v{v.versionNumber}
              {v.status !== 'extracted' ? ` (${v.status})` : ''}
            </button>
          ))}
        </div>
        {shown && shown.progress.total > 0 && <ProgressBar progress={shown.progress} showLegend />}
      </div>

      {historical && (
        <div className="rounded border border-slate-200 bg-slate-100 px-4 py-2 text-sm text-slate-700">
          Viewing v{shown.versionNumber} — read-only history. Reviews happen on the latest extracted
          version.
        </div>
      )}

      {shown && shown.status !== 'extracted' && (
        <div className="rounded border border-dashed border-slate-300 px-4 py-8 text-center text-slate-500">
          {IN_FLIGHT.has(shown.status)
            ? 'Values will appear here as soon as extraction finishes.'
            : `No values: this version is ${shown.status}.`}
        </div>
      )}

      {shown && shown.status === 'extracted' && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="space-y-3">
            {values.map((v) => (
              <ValueCard
                key={v.id}
                value={v}
                documentId={id}
                reviewable={shown.reviewable}
                active={v.id === activeId}
                onFocus={() => setActiveId(v.id)}
              />
            ))}
          </div>
          <div className="lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-auto">
            <div className="mb-2 flex items-center justify-between text-xs text-slate-500">
              <span>
                Parsed text of v{shown.versionNumber} · click a highlight to jump to its value
              </span>
              <span className="flex gap-3">
                <a
                  className="hover:underline"
                  href={api.fileUrl(id, shown.versionNumber)}
                  target="_blank"
                  rel="noreferrer"
                >
                  PDF
                </a>
                <a
                  className="hover:underline"
                  href={api.attemptsUrl(id, shown.versionNumber)}
                  target="_blank"
                  rel="noreferrer"
                >
                  LLM log
                </a>
              </span>
            </div>
            <DocumentText
              text={shown.parsedText ?? ''}
              values={shown.values}
              activeId={activeId}
              onSelect={setActiveId}
            />
          </div>
        </div>
      )}

      {shown && shown.extractionAttempts.length > 0 && (
        <details className="text-sm text-slate-600">
          <summary className="cursor-pointer">
            Extraction history for v{shown.versionNumber} ({shown.extractionAttempts.length}{' '}
            attempt(s))
          </summary>
          <ul className="mt-2 space-y-1">
            {shown.extractionAttempts.map((a) => (
              <li key={a.attemptNo}>
                #{a.attemptNo} <span className="font-medium">{a.outcome}</span> ·{' '}
                {new Date(a.startedAt).toLocaleString()}
                {a.model ? ` · ${a.model}` : ''}
                {a.error ? <span className="text-red-700"> · {a.error}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
