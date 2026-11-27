import { beforeAll, describe, expect, it } from 'vitest';
import { FIELD_DEFINITIONS } from '@lomi/contracts';
import { LlmOutputShapeError, validateExtraction, validateField } from '../src/validate';
import { FakeLlmClient } from '../src/llm/fake';
import { runExtraction } from '../src/run';
import { LlmError } from '../src/llm/types';
import { fixtureText } from './fixtures';

let invoice: string;
let lease: string;
let report: string;

beforeAll(async () => {
  invoice = await fixtureText('invoice-001.pdf');
  lease = await fixtureText('lease-excerpt-001.pdf');
  report = await fixtureText('market-report-excerpt-001.pdf');
});

const totalDef = { field: 'total_amount', type: 'money' } as const;

describe('validateField — hallucination defence', () => {
  it('keeps a value whose evidence appears verbatim, with offsets into the text', () => {
    const v = validateField(
      totalDef,
      { field: 'total_amount', found: true, value: '5230.29', evidence: 'Total Due: $5,230.29' },
      invoice,
    );
    expect(v.value).toBe('5230.29');
    expect(invoice.slice(v.evidenceStart!, v.evidenceEnd!)).toBe('Total Due: $5,230.29');
  });

  it('turns a value with fabricated evidence into a gap (value null + reason)', () => {
    const v = validateField(
      totalDef,
      {
        field: 'total_amount',
        found: true,
        value: '5230.29',
        evidence: 'Amount payable: $5,230.29',
      },
      invoice,
    );
    expect(v.value).toBeNull();
    expect(v.evidence).toBeNull();
    expect(v.gapReason).toMatch(/does not appear verbatim/);
  });

  it('rejects evidence quoted from a different version (v2 quote against v1 text)', () => {
    const v = validateField(
      totalDef,
      { field: 'total_amount', found: true, value: '6126.45', evidence: 'Total Due: $6,126.45' },
      invoice,
    );
    expect(v.value).toBeNull();
  });

  it('rejects a numeric value that is not written in its own (real) evidence', () => {
    const v = validateField(
      totalDef,
      { field: 'total_amount', found: true, value: '4815.00', evidence: 'Total Due: $5,230.29' },
      invoice,
    );
    expect(v.value).toBeNull();
    expect(v.gapReason).toMatch(/not stated in the quoted evidence/);
  });

  it('rejects a value with no evidence', () => {
    const v = validateField(
      totalDef,
      { field: 'total_amount', found: true, value: '5230.29', evidence: null },
      invoice,
    );
    expect(v.gapReason).toMatch(/without evidence/);
  });

  it('rejects a value in the wrong format', () => {
    const v = validateField(
      { field: 'due_date', type: 'date' },
      {
        field: 'due_date',
        found: true,
        value: 'October 14, 2025',
        evidence: 'Due Date: 2025-10-14',
      },
      invoice,
    );
    expect(v.gapReason).toMatch(/not a valid date/);
  });

  it('keeps the model reason for a field that is not found', () => {
    const v = validateField(
      totalDef,
      {
        field: 'total_amount',
        found: false,
        value: null,
        evidence: null,
        reason: 'No total stated.',
      },
      invoice,
    );
    expect(v).toMatchObject({ value: null, gapReason: 'No total stated.' });
  });

  it('a field the model omitted entirely is a gap, never dropped', () => {
    const out = validateExtraction(FIELD_DEFINITIONS.invoice, { fields: [] }, invoice);
    expect(out).toHaveLength(5);
    expect(out.every((v) => v.value === null && v.gapReason)).toBe(true);
  });

  it('throws a shape error for malformed output', () => {
    expect(() => validateExtraction(FIELD_DEFINITIONS.invoice, { nope: 1 }, invoice)).toThrow(
      LlmOutputShapeError,
    );
  });
});

describe('runExtraction with the fake LLM on the fixtures', () => {
  it('invoice: all five fields with verbatim evidence', async () => {
    const { values } = await runExtraction(new FakeLlmClient(), 'invoice', invoice);
    expect(Object.fromEntries(values.map((v) => [v.field, v.value]))).toEqual({
      invoice_number: 'INV-2025-0847',
      issue_date: '2025-09-14',
      due_date: '2025-10-14',
      vendor_name: 'MERIDIAN OFFICE SUPPLIES LLC',
      total_amount: '5230.29',
    });
  });

  it('lease: normalizes "March 1, 2025" and "twenty-four (24)"', async () => {
    const { values } = await runExtraction(new FakeLlmClient(), 'lease', lease);
    const byField = Object.fromEntries(values.map((v) => [v.field, v.value]));
    expect(byField).toMatchObject({
      tenant_name: 'Dana Okafor',
      lease_start: '2025-03-01',
      term_months: '24',
      monthly_rent: '2350.00',
      security_deposit: '3525.00',
    });
  });

  it('market report: median household income is a gap with a reason', async () => {
    const { values } = await runExtraction(new FakeLlmClient(), 'market_report', report);
    const income = values.find((v) => v.field === 'median_household_income')!;
    expect(income.value).toBeNull();
    expect(income.gapReason).toBeTruthy();
    expect(values.filter((v) => v.value !== null)).toHaveLength(5);
  });

  it('a hallucinated quote from the model becomes a gap', async () => {
    const llm = new FakeLlmClient({
      overrides: {
        vendor_name: {
          evidence: 'Meridian Office Supplies, Inc.',
          value: 'Meridian Office Supplies, Inc.',
        },
      },
    });
    const { values } = await runExtraction(llm, 'invoice', invoice);
    expect(values.find((v) => v.field === 'vendor_name')).toMatchObject({ value: null });
  });

  it('retries a malformed payload once, then fails permanently', async () => {
    let calls = 0;
    const bad = {
      name: 'bad',
      extract: async () => ({
        output: { wrong: true },
        raw: {},
        model: 'x',
        inputTokens: null,
        outputTokens: null,
      }),
    };
    const counting = {
      ...bad,
      extract: async () => {
        calls++;
        return bad.extract();
      },
    };
    await expect(runExtraction(counting, 'invoice', invoice)).rejects.toMatchObject({
      name: 'LlmError',
      transient: false,
    });
    expect(calls).toBe(2);
  });

  it('propagates transient adapter errors', async () => {
    await expect(
      runExtraction(new FakeLlmClient({ fail: 'transient' }), 'invoice', invoice),
    ).rejects.toBeInstanceOf(LlmError);
  });
});
