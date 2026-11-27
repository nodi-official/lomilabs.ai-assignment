import { FIELD_DEFINITIONS, type DocumentType } from '@lomi/contracts';
import { buildExtractionPrompt, PROMPT_VERSION } from './prompt';
import { LlmError, type ExtractionPrompt, type LlmClient, type LlmResponse } from './llm/types';
import { LlmOutputShapeError, validateExtraction, type ValidatedValue } from './validate';

export interface ExtractionResult {
  promptVersion: string;
  prompt: ExtractionPrompt;
  /** Every LLM response for this attempt (more than one if the shape was repaired). */
  responses: LlmResponse[];
  values: ValidatedValue[];
}

/**
 * Prompt → LLM → validate. A malformed tool payload is retried once; after that it is a
 * permanent failure (re-running the same prompt will not fix a model that ignores the schema).
 * Throws LlmError on failure; `responses` gathered so far are attached for debugging.
 */
export async function runExtraction(
  llm: LlmClient,
  documentType: DocumentType,
  text: string,
): Promise<ExtractionResult> {
  const fields = FIELD_DEFINITIONS[documentType];
  const prompt = buildExtractionPrompt(documentType, fields, text);
  const responses: LlmResponse[] = [];

  for (let shapeAttempt = 1; shapeAttempt <= 2; shapeAttempt++) {
    const response = await llm.extract({ documentType, fields, text, prompt });
    responses.push(response);
    try {
      const values = validateExtraction(fields, response.output, text);
      return { promptVersion: PROMPT_VERSION, prompt, responses, values };
    } catch (err) {
      if (!(err instanceof LlmOutputShapeError) || shapeAttempt === 2) {
        throw Object.assign(new LlmError((err as Error).message, false, { cause: err }), {
          responses,
          prompt,
        });
      }
    }
  }
  /* c8 ignore next */
  throw new LlmError('unreachable', false);
}
