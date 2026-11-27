import { beforeAll, describe, expect, it } from 'vitest';
import { isEvidenceUnchanged } from '../src/carryover';
import { runExtraction } from '../src/run';
import { FakeLlmClient } from '../src/llm/fake';
import { fixtureText } from './fixtures';

let v1: string;
let v2: string;

beforeAll(async () => {
  v1 = await fixtureText('invoice-001.pdf');
  v2 = await fixtureText('invoice-001.v2.pdf');
});

describe('carry-over on the revised invoice (v1 → v2)', () => {
  it('flags exactly due_date and total_amount as changed', async () => {
    const llm = new FakeLlmClient();
    const prior = (await runExtraction(llm, 'invoice', v1)).values;
    const next = (await runExtraction(llm, 'invoice', v2)).values;
    const changed = next
      .filter((n) => {
        const p = prior.find((x) => x.field === n.field)!;
        return !isEvidenceUnchanged(p, n, v2);
      })
      .map((n) => n.field);
    expect(changed.sort()).toEqual(['due_date', 'total_amount']);
  });

  it('is robust to the model quoting a different span on the second run', async () => {
    // v1 quoted the whole line; on v2 the model quotes only the number. Still unchanged.
    const prior = { value: 'INV-2025-0847', evidence: 'Invoice Number: INV-2025-0847' };
    expect(isEvidenceUnchanged(prior, { value: 'INV-2025-0847' }, v2)).toBe(true);
  });

  it('is robust to the whole text shifting (inserted paragraphs, reflow)', () => {
    const shifted = `NEW COVER PAGE\n\n${v1.replace(/\n/g, '\n\n   ')}`;
    expect(
      isEvidenceUnchanged(
        { value: '2025-09-14', evidence: 'Issue Date: 2025-09-14' },
        { value: '2025-09-14' },
        shifted,
      ),
    ).toBe(true);
  });

  it('old passage still present but the value now read elsewhere ⇒ changed', () => {
    expect(
      isEvidenceUnchanged(
        { value: '2025-09-14', evidence: 'Issue Date: 2025-09-14' },
        { value: '2025-09-15' },
        v2,
      ),
    ).toBe(false);
  });

  it('gap handling: both gaps unchanged, gap↔value changed', () => {
    expect(isEvidenceUnchanged({ value: null, evidence: null }, { value: null }, v2)).toBe(true);
    expect(isEvidenceUnchanged({ value: null, evidence: null }, { value: 'x' }, v2)).toBe(false);
    expect(isEvidenceUnchanged({ value: 'x', evidence: 'x' }, { value: null }, v2)).toBe(false);
  });
});
