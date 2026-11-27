import { parseFieldValue, type FieldDefinition, type FieldType } from '@lomi/contracts';
import { llmOutputSchema, type LlmFieldResult } from './llm/types';
import { findVerbatim, numbersIn } from './text';

/** A field after validation: either a value backed by verbatim evidence, or a gap with a reason. */
export type ValidatedValue =
  | {
      field: string;
      fieldType: FieldType;
      value: string;
      gapReason: null;
      evidence: string;
      evidenceStart: number;
      evidenceEnd: number;
    }
  | {
      field: string;
      fieldType: FieldType;
      value: null;
      gapReason: string;
      evidence: null;
      evidenceStart: null;
      evidenceEnd: null;
    };

export class LlmOutputShapeError extends Error {
  constructor(readonly issues: string) {
    super(`LLM output did not match the expected shape: ${issues}`);
    this.name = 'LlmOutputShapeError';
  }
}

const NUMERIC_TYPES: ReadonlySet<FieldType> = new Set(['money', 'number', 'percent']);

function gap(def: FieldDefinition, reason: string): ValidatedValue {
  return {
    field: def.field,
    fieldType: def.type,
    value: null,
    gapReason: reason,
    evidence: null,
    evidenceStart: null,
    evidenceEnd: null,
  };
}

function clip(s: string, n = 120): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export function validateField(
  def: FieldDefinition,
  result: LlmFieldResult | undefined,
  text: string,
): ValidatedValue {
  if (!result) return gap(def, 'The model returned no result for this field.');

  const rawValue = result.value;
  if (
    !result.found ||
    rawValue === null ||
    rawValue === undefined ||
    String(rawValue).trim() === ''
  ) {
    return gap(def, result.reason?.trim() || 'Not found in the document.');
  }

  const parsed = parseFieldValue(def.type, rawValue);
  if (!parsed.ok) {
    return gap(
      def,
      `Extracted value "${clip(String(rawValue))}" is not a valid ${def.type} (${parsed.error}).`,
    );
  }

  const evidence = result.evidence?.trim();
  if (!evidence) {
    return gap(
      def,
      'The model returned a value without evidence; unverifiable values are not kept.',
    );
  }

  // The hallucination defence: the quote must exist in THIS version's parsed text.
  const match = findVerbatim(text, evidence);
  if (!match) {
    return gap(
      def,
      `Quoted evidence does not appear verbatim in the document, so the value was discarded: "${clip(evidence)}"`,
    );
  }

  // Cheap second check: a numeric value must actually be written in its own evidence.
  if (NUMERIC_TYPES.has(def.type) && !numbersIn(evidence).includes(Number(parsed.value))) {
    return gap(
      def,
      `Extracted value ${parsed.value} is not stated in the quoted evidence "${clip(evidence)}".`,
    );
  }

  return {
    field: def.field,
    fieldType: def.type,
    value: parsed.value,
    gapReason: null,
    evidence,
    evidenceStart: match.start,
    evidenceEnd: match.end,
  };
}

/** Validate raw LLM tool output against the field list and the version's text. One entry per field, always. */
export function validateExtraction(
  fields: readonly FieldDefinition[],
  output: unknown,
  text: string,
): ValidatedValue[] {
  const parsed = llmOutputSchema.safeParse(output);
  if (!parsed.success) throw new LlmOutputShapeError(parsed.error.message);
  return fields.map((def) =>
    validateField(
      def,
      parsed.data.fields.find((r) => r.field === def.field),
      text,
    ),
  );
}
