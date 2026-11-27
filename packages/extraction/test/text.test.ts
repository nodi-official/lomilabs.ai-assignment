import { describe, expect, it } from 'vitest';
import { containsVerbatim, findVerbatim, normalizeForMatch, numbersIn } from '../src/text';

describe('normalizeForMatch', () => {
  it('collapses whitespace runs and line breaks, trims', () => {
    expect(normalizeForMatch('  Total   Due:\n\t$5,230.29 \n')).toBe('Total Due: $5,230.29');
  });
  it('maps typographic quotes, dashes and NBSP to ASCII', () => {
    expect(normalizeForMatch('Dana Okafor (“Tenant”) — Landlord’s consent')).toBe(
      'Dana Okafor ("Tenant") - Landlord\'s consent',
    );
  });
  it('does NOT normalize case, punctuation or digits', () => {
    expect(normalizeForMatch('$5,230.29')).not.toBe(normalizeForMatch('$5230.29'));
    expect(normalizeForMatch('Due Date')).not.toBe(normalizeForMatch('due date'));
  });
});

describe('findVerbatim', () => {
  const text = 'Invoice Number: INV-1\nIssue Date: 2025-09-14\nDue Date:   2025-10-14\n';

  it('finds a quote that spans re-flowed whitespace and maps offsets to the raw text', () => {
    const m = findVerbatim(text, 'Due Date: 2025-10-14');
    expect(m).not.toBeNull();
    expect(text.slice(m!.start, m!.end)).toBe('Due Date:   2025-10-14');
  });

  it('finds quotes that cross a line break', () => {
    expect(containsVerbatim(text, 'INV-1 Issue Date:')).toBe(true);
  });

  it('rejects a fabricated or altered quote', () => {
    expect(findVerbatim(text, 'Due Date: 2025-10-15')).toBeNull();
    expect(findVerbatim(text, 'Due date: 2025-10-14')).toBeNull();
    expect(findVerbatim(text, '')).toBeNull();
    expect(findVerbatim(text, '   ')).toBeNull();
  });

  it('counts occurrences', () => {
    expect(findVerbatim('a 2025 b 2025', '2025')?.occurrences).toBe(2);
  });
});

describe('numbersIn', () => {
  it('extracts numbers with thousands separators removed', () => {
    expect(numbersIn('Sales Tax (8.625%): $415.29, Total $5,230.29')).toEqual([
      8.625, 415.29, 5230.29,
    ]);
  });
});
