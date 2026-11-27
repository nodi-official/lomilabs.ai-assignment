import type { DocumentType, FieldDefinition, FieldType } from '@lomi/contracts';
import type { ExtractionPrompt } from './llm/types';

export const PROMPT_VERSION = 'extract-v1';

const TYPE_FORMAT: Record<FieldType, string> = {
  string: 'the text exactly as written (trimmed)',
  date: 'ISO date YYYY-MM-DD (convert e.g. "March 1, 2025" to "2025-03-01")',
  money: 'plain decimal number without currency symbol or thousands separators (e.g. "5230.29")',
  number: 'plain number (e.g. "twenty-four (24)" becomes "24")',
  percent: 'plain number in percent units without the % sign (e.g. "4.2%" becomes "4.2")',
};

const SYSTEM = `You extract structured values from business documents for a human review workflow.
Every value you return will be checked by a program and then by a person against the evidence you quote.

Rules:
1. Only report a value that is explicitly stated in the document. Never infer, compute or guess
   (for example: do not compute a due date from payment terms, or a total from line items).
2. "evidence" must be copied character-for-character from the document: the complete line or
   sentence that states the value, INCLUDING its label (e.g. "Due Date: 2025-10-14", not just
   "2025-10-14"). Do not paraphrase, abbreviate, fix typos, or join text from different places.
   A program verifies the quote appears verbatim; a quote that does not will be discarded.
3. If a field is not explicitly stated, return found=false, value=null, evidence=null and a short
   "reason" explaining what is missing.
4. If the document states several candidate values for a field, pick the one that answers the field
   for this document as a whole (e.g. the final total due, not a subtotal) and quote that line.
5. Return exactly one entry per requested field, using the field names given.`;

export function buildExtractionPrompt(
  documentType: DocumentType,
  fields: readonly FieldDefinition[],
  text: string,
): ExtractionPrompt {
  const fieldList = fields
    .map((f) => `- ${f.field} (${f.type}): value as ${TYPE_FORMAT[f.type]}`)
    .join('\n');

  const user = `Document type: ${documentType}

Fields to extract:
${fieldList}

<document>
${text}
</document>

Call the record_extraction tool with one entry per field.`;

  const toolSchema = {
    type: 'object',
    properties: {
      fields: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string', enum: fields.map((f) => f.field) },
            found: { type: 'boolean' },
            value: {
              type: ['string', 'null'],
              description: 'Normalized value, or null if not found',
            },
            evidence: {
              type: ['string', 'null'],
              description: 'Verbatim line/sentence from the document including the label, or null',
            },
            reason: {
              type: ['string', 'null'],
              description: 'Why the field was not found (when found=false)',
            },
          },
          required: ['field', 'found', 'value', 'evidence', 'reason'],
        },
      },
    },
    required: ['fields'],
  };

  return { system: SYSTEM, user, toolSchema, toolName: 'record_extraction' };
}
