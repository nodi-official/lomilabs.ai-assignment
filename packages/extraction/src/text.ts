/**
 * Verbatim matching between an LLM-quoted passage and a version's parsed text.
 *
 * "Verbatim" forgives exactly one class of difference: layout. PDF text extraction emits
 * arbitrary line breaks and runs of spaces, and LLMs re-flow them when quoting. So we:
 *   - apply Unicode NFKC (non-breaking spaces, ligatures, full-width forms),
 *   - map typographic quotes/dashes to ASCII,
 *   - collapse every whitespace run to a single space and trim.
 * Case, punctuation, digits and word order are NOT normalized: "$5,230.29" ≠ "$5230.29".
 */

const CHAR_MAP: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '−': '-',
  '­': '', // soft hyphen
};

export interface NormalizedText {
  value: string;
  /** For each char of `value`, the raw index where its source char starts. */
  starts: number[];
  /** For each char of `value`, the raw index just after its source char ends. */
  ends: number[];
}

export function normalizeWithMap(raw: string): NormalizedText {
  const out: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  for (const ch of raw) {
    const start = i;
    i += ch.length;
    if (/\s/u.test(ch)) {
      if (out.length > 0 && out[out.length - 1] !== ' ') {
        out.push(' ');
        starts.push(start);
        ends.push(i);
      }
      continue;
    }
    const mapped = CHAR_MAP[ch] ?? ch.normalize('NFKC');
    for (const m of mapped) {
      // NFKC can itself produce spaces (e.g. U+00A0) — treat them as whitespace.
      if (/\s/u.test(m)) {
        if (out.length > 0 && out[out.length - 1] !== ' ') {
          out.push(' ');
          starts.push(start);
          ends.push(i);
        }
        continue;
      }
      out.push(m);
      starts.push(start);
      ends.push(i);
    }
  }
  if (out[out.length - 1] === ' ') {
    out.pop();
    starts.pop();
    ends.pop();
  }
  return { value: out.join(''), starts, ends };
}

export function normalizeForMatch(raw: string): string {
  return normalizeWithMap(raw).value;
}

export interface VerbatimMatch {
  /** Offsets into the RAW text (for highlighting). */
  start: number;
  end: number;
  occurrences: number;
}

/** Locate `quote` in `text` under the normalization above; null if absent. */
export function findVerbatim(text: string, quote: string): VerbatimMatch | null {
  const q = normalizeForMatch(quote);
  if (q.length === 0) return null;
  const t = normalizeWithMap(text);
  const idx = t.value.indexOf(q);
  if (idx === -1) return null;
  let occurrences = 0;
  for (let from = 0; ;) {
    const at = t.value.indexOf(q, from);
    if (at === -1) break;
    occurrences++;
    from = at + 1;
  }
  return {
    start: t.starts[idx]!,
    end: t.ends[idx + q.length - 1]!,
    occurrences,
  };
}

export function containsVerbatim(text: string, quote: string): boolean {
  return findVerbatim(text, quote) !== null;
}

/** Every number written in a passage, with thousands separators removed. "$5,230.29 (8.625%)" → [5230.29, 8.625] */
export function numbersIn(passage: string): number[] {
  const matches = passage.match(/-?\d[\d,]*(\.\d+)?/g) ?? [];
  return matches.map((m) => Number(m.replace(/,/g, ''))).filter((n) => Number.isFinite(n));
}
