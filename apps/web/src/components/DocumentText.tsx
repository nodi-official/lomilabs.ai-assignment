import { useEffect, useMemo, useRef } from 'react';
import type { ValueView } from '@lomi/contracts';

interface Span {
  start: number;
  end: number;
  valueId: string;
}

/** The parsed text of the version being reviewed, with every quoted passage highlighted. */
export function DocumentText({
  text,
  values,
  activeId,
  onSelect,
}: {
  text: string;
  values: ValueView[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  const activeRef = useRef<HTMLElement | null>(null);

  const segments = useMemo(() => {
    const spans: Span[] = values
      .filter((v) => v.evidenceStart !== null && v.evidenceEnd !== null)
      .map((v) => ({ start: v.evidenceStart!, end: v.evidenceEnd!, valueId: v.id }))
      .sort((a, b) => a.start - b.start);
    const out: { text: string; valueId?: string }[] = [];
    let pos = 0;
    for (const s of spans) {
      if (s.start < pos) continue; // overlapping quote: the first one wins the highlight
      if (s.start > pos) out.push({ text: text.slice(pos, s.start) });
      out.push({ text: text.slice(s.start, s.end), valueId: s.valueId });
      pos = s.end;
    }
    out.push({ text: text.slice(pos) });
    return out;
  }, [text, values]);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeId]);

  return (
    <pre className="whitespace-pre-wrap rounded border border-slate-200 bg-white p-4 font-mono text-[12px] leading-5 text-slate-700">
      {segments.map((s, i) =>
        s.valueId ? (
          <mark
            key={i}
            ref={s.valueId === activeId ? activeRef : undefined}
            onClick={() => onSelect(s.valueId!)}
            className={`cursor-pointer rounded-sm ${s.valueId === activeId ? 'bg-amber-300 text-slate-900 ring-2 ring-amber-400' : 'bg-amber-100 text-slate-800'}`}
          >
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </pre>
  );
}
