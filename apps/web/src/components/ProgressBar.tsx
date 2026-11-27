import type { ProgressCounts } from '@lomi/contracts';

const SEGMENTS: { key: keyof ProgressCounts; label: string; className: string }[] = [
  { key: 'approved', label: 'approved', className: 'bg-emerald-500' },
  { key: 'corrected', label: 'corrected', className: 'bg-indigo-500' },
  { key: 'carriedOver', label: 'carried over', className: 'bg-emerald-300' },
  { key: 'pending', label: 'pending', className: 'bg-amber-400' },
];

export function ProgressBar({
  progress,
  showLegend = false,
}: {
  progress: ProgressCounts;
  showLegend?: boolean;
}) {
  if (progress.total === 0) return <span className="text-sm text-slate-400">—</span>;
  return (
    <div className="min-w-40">
      <div className="flex h-2 overflow-hidden rounded bg-slate-100">
        {SEGMENTS.map((s) => {
          const n = progress[s.key] as number;
          return n ? (
            <div
              key={s.key}
              className={s.className}
              style={{ width: `${(n / progress.total) * 100}%` }}
              title={`${n} ${s.label}`}
            />
          ) : null;
        })}
      </div>
      {showLegend && (
        <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-600">
          {SEGMENTS.map((s) => (
            <span key={s.key}>
              <span className={`mr-1 inline-block h-2 w-2 rounded-full ${s.className}`} />
              {progress[s.key] as number} {s.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
