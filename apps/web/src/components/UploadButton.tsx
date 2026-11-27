import { useRef } from 'react';

/** A button that opens a file picker for a single PDF. */
export function UploadButton({
  label,
  onFile,
  disabled,
  className,
}: {
  label: string;
  onFile: (f: File) => void;
  disabled?: boolean;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="application/pdf"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
          e.target.value = '';
        }}
      />
      <button
        disabled={disabled}
        onClick={() => input.current?.click()}
        className={
          className ??
          'rounded border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:opacity-50'
        }
      >
        {label}
      </button>
    </>
  );
}
