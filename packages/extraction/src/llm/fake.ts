import type { FieldDefinition } from '@lomi/contracts';
import {
  LlmError,
  type LlmClient,
  type LlmFieldResult,
  type LlmRequest,
  type LlmResponse,
} from './types';

/**
 * Deterministic stand-in for an LLM: label-based regexes that behave like a well-prompted model on
 * the fixture documents. Used by tests and by `LLM_PROVIDER=fake` so the stack runs without a key.
 *
 * Knobs (env, read by the worker): FAKE_LLM_DELAY_MS to widen the "mid-extraction" window for
 * restart/FLUSHALL drills, FAKE_LLM_FAIL=transient|permanent to exercise failure handling.
 */
const PATTERNS: Record<string, RegExp> = {
  invoice_number: /^.*Invoice Number:\s*(\S+).*$/m,
  issue_date: /^.*Issue Date:\s*(\d{4}-\d{2}-\d{2}).*$/m,
  due_date: /^.*Due Date:\s*(\d{4}-\d{2}-\d{2}).*$/m,
  vendor_name: /^\s*([A-Z][A-Z &.,]+(?:LLC|INC|LTD|CORP)\.?)\s*$/m,
  total_amount: /^.*Total Due:\s*\$([\d,]+\.\d{2}).*$/m,
  tenant_name: /^.*and\s+([A-Z][a-z]+ [A-Z][a-z]+)\s+\("Tenant"\).*$/m,
  monthly_rent: /^.*monthly rent of \$([\d,]+\.\d{2}).*$/m,
  security_deposit: /^.*sum of \$([\d,]+\.\d{2}) as a security deposit.*$/m,
  term_months: /^.*\((\d+)\)\s*$/m,
  report_quarter: /^.*Reporting Period:\s*(Q\d \d{4}).*$/m,
  market_area: /^.*Market Area:\s*(.+?)\s*$/m,
  vacancy_rate: /^.*vacancy rate declined to (\d+(?:\.\d+)?)%.*$/m,
  average_rent_1br: /^.*one-bedroom unit reached \$([\d,]+).*$/m,
  year_over_year_rent_growth: /^.*year-over-year increase of (\d+(?:\.\d+)?)%.*$/m,
};

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

function extractField(def: FieldDefinition, text: string): LlmFieldResult {
  if (def.field === 'lease_start') {
    const m = /^.*commencing on (\w+) (\d{1,2}), (\d{4}).*$/m.exec(text);
    if (m) {
      const month = MONTHS.indexOf(m[1]!.toLowerCase()) + 1;
      const value = `${m[3]}-${String(month).padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
      return { field: def.field, found: true, value, evidence: m[0].trim(), reason: null };
    }
  }
  const pattern = PATTERNS[def.field];
  const m = pattern?.exec(text);
  if (!m) {
    return {
      field: def.field,
      found: false,
      value: null,
      evidence: null,
      reason: `No "${def.field.replace(/_/g, ' ')}" is stated in the document.`,
    };
  }
  return {
    field: def.field,
    found: true,
    value: m[1]!.replace(/,/g, '').trim(),
    evidence: m[0].trim(),
    reason: null,
  };
}

export interface FakeLlmOptions {
  delayMs?: number;
  fail?: 'transient' | 'permanent' | null;
  /** Override results per field (tests: hallucinated evidence, missing fields, …). */
  overrides?: Record<string, Partial<LlmFieldResult> | 'omit'>;
}

export class FakeLlmClient implements LlmClient {
  readonly name = 'fake';
  constructor(private readonly options: FakeLlmOptions = {}) {}

  async extract({ fields, text }: LlmRequest): Promise<LlmResponse> {
    if (this.options.delayMs) await new Promise((r) => setTimeout(r, this.options.delayMs));
    if (this.options.fail) {
      throw new LlmError(
        `fake LLM configured to fail (${this.options.fail})`,
        this.options.fail === 'transient',
      );
    }
    const results: LlmFieldResult[] = [];
    for (const def of fields) {
      const override = this.options.overrides?.[def.field];
      if (override === 'omit') continue;
      results.push({ ...extractField(def, text), ...override });
    }
    const output = { fields: results };
    return {
      output,
      raw: { provider: 'fake', output },
      model: 'fake-llm',
      inputTokens: null,
      outputTokens: null,
    };
  }
}
