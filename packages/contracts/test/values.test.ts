import { describe, expect, it } from 'vitest';
import { formatFieldValue, parseFieldValue } from '../src/values';

describe('parseFieldValue', () => {
  it.each([
    ['money', '$5,230.29', '5230.29'],
    ['money', '2350', '2350.00'],
    ['money', 'USD 1,985', '1985.00'],
    ['percent', '4.2%', '4.2'],
    ['percent', '3.80', '3.8'],
    ['number', '24', '24'],
    ['date', '2025-03-01', '2025-03-01'],
    ['string', '  INV-2025-0847 ', 'INV-2025-0847'],
  ] as const)('%s %j → %j', (type, input, expected) => {
    expect(parseFieldValue(type, input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ['date', 'March 1, 2025'],
    ['date', '2025-02-30'],
    ['money', '12.345'],
    ['money', 'about 5k'],
    ['number', 'twenty-four'],
    ['percent', 'n/a'],
    ['string', '   '],
  ] as const)('rejects %s %j', (type, input) => {
    expect(parseFieldValue(type, input).ok).toBe(false);
  });

  it('accepts finite numbers from JSON', () => {
    expect(parseFieldValue('number', 24)).toEqual({ ok: true, value: '24' });
  });
});

describe('formatFieldValue', () => {
  it('formats money and percent for display', () => {
    expect(formatFieldValue('money', '5230.29')).toBe('$5,230.29');
    expect(formatFieldValue('percent', '4.2')).toBe('4.2%');
    expect(formatFieldValue('date', null)).toBe('—');
  });
});
