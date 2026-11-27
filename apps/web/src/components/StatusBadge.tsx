import type { VersionStatus } from '@lomi/contracts';

const STYLE: Record<VersionStatus, string> = {
  queued: 'bg-slate-100 text-slate-700',
  extracting: 'bg-sky-100 text-sky-800 animate-pulse',
  extracted: 'bg-emerald-100 text-emerald-800',
  failed: 'bg-red-100 text-red-800',
  superseded: 'bg-slate-100 text-slate-500 line-through',
};

export function StatusBadge({ status }: { status: VersionStatus }) {
  return (
    <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${STYLE[status]}`}>
      {status}
    </span>
  );
}
