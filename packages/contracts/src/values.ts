import type { FieldType } from './fields';

/**
 * Canonical storage format per field type:
 *   string  → trimmed, non-empty
 *   date    → YYYY-MM-DD (must be a real calendar date)
 *   money   → plain decimal, max 2 dp, no currency symbol or separators ("5230.29")
 *   number  → plain decimal ("24")
 *   percent → plain decimal in percent units ("4.2" means 4.2%)
 *
 * `parseFieldValue` is lenient on input ("$5,230.29", "4.2%") and strict on output. It is used
 * both to validate LLM output and to validate a reviewer's correction, so the two can never drift.
 */
export type ParseResult = { ok: true; value: string } | { ok: false; error: string };

const DECIMAL = /^-?\d+(\.\d+)?$/;

function stripNumeric(raw: string): string {
  return raw
    .trim()
    .replace(/^\$/, '')
    .replace(/^USD\s*/i, '')
    .replace(/,/g, '')
    .replace(/%$/, '')
    .trim();
}

function canonicalDecimal(s: string): string {
  // "024.50" → "24.5", "5230.29" stays, "24.0" → "24"
  const n = Number(s);
  return String(n);
}

export function parseFieldValue(type: FieldType, raw: unknown): ParseResult {
  if (typeof raw === 'number' && Number.isFinite(raw)) raw = String(raw);
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'value is empty' };
  }
  const input = raw.trim();
  switch (type) {
    case 'string':
      return { ok: true, value: input };
    case 'date': {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
      if (!m) return { ok: false, error: 'expected a date as YYYY-MM-DD' };
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
        return { ok: false, error: 'not a real calendar date' };
      }
      return { ok: true, value: input };
    }
    case 'money': {
      const s = stripNumeric(input);
      if (!/^-?\d+(\.\d{1,2})?$/.test(s))
        return { ok: false, error: 'expected an amount like 5230.29' };
      return { ok: true, value: Number(s).toFixed(2) };
    }
    case 'number': {
      const s = stripNumeric(input);
      if (!DECIMAL.test(s)) return { ok: false, error: 'expected a number' };
      return { ok: true, value: canonicalDecimal(s) };
    }
    case 'percent': {
      const s = stripNumeric(input);
      if (!DECIMAL.test(s)) return { ok: false, error: 'expected a percentage like 4.2' };
      return { ok: true, value: canonicalDecimal(s) };
    }
  }
}

/** Human-readable rendering for the UI. */
export function formatFieldValue(type: FieldType, value: string | null): string {
  if (value === null) return '—';
  switch (type) {
    case 'money':
      return `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'percent':
      return `${value}%`;
    default:
      return value;
  }
}
