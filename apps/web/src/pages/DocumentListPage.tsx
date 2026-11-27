import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { DOCUMENT_TYPES, type DocumentType } from '@lomi/contracts';
import { ProgressBar } from '../components/ProgressBar';
import { StatusBadge } from '../components/StatusBadge';
import { api, IN_FLIGHT } from '../lib/api';

/**
 * Freshness: poll every 2 s only while some document is queued/extracting, otherwise stop.
 * Status changes a handful of times per document; SSE/WebSockets would add infrastructure for nothing.
 */
export function DocumentListPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const docs = useQuery({
    queryKey: ['documents'],
    queryFn: api.listDocuments,
    refetchInterval: (q) => (q.state.data?.some((d) => IN_FLIGHT.has(d.status)) ? 2_000 : false),
  });
  const [type, setType] = useState<DocumentType>('invoice');
  const [file, setFile] = useState<File | null>(null);
  const upload = useMutation({
    mutationFn: () => api.createDocument(type, file!),
    onSuccess: (doc) => {
      void qc.invalidateQueries({ queryKey: ['documents'] });
      navigate(`/documents/${doc.id}`);
    },
  });

  const toReview = docs.data?.reduce((n, d) => n + d.progress.pending, 0) ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Documents</h1>
          <p className="text-sm text-slate-600">
            {docs.data
              ? `${toReview} value${toReview === 1 ? '' : 's'} waiting for review across ${docs.data.length} documents.`
              : ' '}
          </p>
        </div>
        <form
          className="flex flex-wrap items-center gap-2 rounded border border-slate-200 bg-white p-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (file) upload.mutate();
          }}
        >
          <select
            value={type}
            onChange={(e) => setType(e.target.value as DocumentType)}
            className="rounded border border-slate-300 px-2 py-1 text-sm"
          >
            {DOCUMENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replace('_', ' ')}
              </option>
            ))}
          </select>
          <input
            type="file"
            accept="application/pdf"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="text-sm"
          />
          <button
            disabled={!file || upload.isPending}
            className="rounded bg-slate-900 px-3 py-1 text-sm font-medium text-white disabled:opacity-40"
          >
            Upload document
          </button>
          {upload.error && (
            <span className="text-xs text-red-600">{(upload.error as Error).message}</span>
          )}
        </form>
      </div>

      {docs.isLoading && <p className="text-slate-500">Loading…</p>}
      {docs.error && (
        <p className="text-red-600">Could not load documents: {(docs.error as Error).message}</p>
      )}

      {docs.data && (
        <table className="w-full overflow-hidden rounded border border-slate-200 bg-white text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2">Document</th>
              <th className="px-4 py-2">Type</th>
              <th className="px-4 py-2">Version</th>
              <th className="px-4 py-2">Extraction</th>
              <th className="px-4 py-2">Review</th>
            </tr>
          </thead>
          <tbody>
            {docs.data.map((d) => (
              <tr key={d.id} className="border-t border-slate-100 hover:bg-slate-50">
                <td className="px-4 py-3">
                  <Link
                    to={`/documents/${d.id}`}
                    className="font-medium text-slate-900 hover:underline"
                  >
                    {d.title}
                  </Link>
                </td>
                <td className="px-4 py-3 text-slate-600">{d.type.replace('_', ' ')}</td>
                <td className="px-4 py-3">v{d.currentVersion.versionNumber}</td>
                <td className="px-4 py-3">
                  <StatusBadge status={d.status} />
                  {d.status === 'failed' && (
                    <div className="mt-1 max-w-xs truncate text-xs text-red-700">
                      {d.currentVersion.lastError}
                    </div>
                  )}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <ProgressBar progress={d.progress} />
                    <span
                      className={
                        d.progress.pending ? 'font-medium text-amber-700' : 'text-emerald-700'
                      }
                    >
                      {d.progress.total === 0
                        ? ''
                        : d.progress.pending
                          ? `${d.progress.pending} to review`
                          : 'done'}
                    </span>
                    {d.reviewableVersionNumber !== null &&
                      d.reviewableVersionNumber !== d.currentVersion.versionNumber && (
                        <span className="text-xs text-slate-500">
                          (of v{d.reviewableVersionNumber})
                        </span>
                      )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
