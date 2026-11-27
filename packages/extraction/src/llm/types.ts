import { z } from 'zod';
import type { DocumentType, FieldDefinition } from '@lomi/contracts';

/** What we ask the model to return for each field (enforced via tool-use JSON schema). */
export const llmFieldResultSchema = z.object({
  field: z.string(),
  found: z.boolean(),
  value: z.union([z.string(), z.number()]).nullable().optional(),
  evidence: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type LlmFieldResult = z.infer<typeof llmFieldResultSchema>;

export const llmOutputSchema = z.object({ fields: z.array(llmFieldResultSchema) });
export type LlmOutput = z.infer<typeof llmOutputSchema>;

export interface ExtractionPrompt {
  system: string;
  user: string;
  /** JSON schema for the forced tool call. */
  toolSchema: Record<string, unknown>;
  toolName: string;
}

export interface LlmRequest {
  documentType: DocumentType;
  fields: readonly FieldDefinition[];
  text: string;
  prompt: ExtractionPrompt;
}

export interface LlmResponse {
  /** The structured tool input, unvalidated. */
  output: unknown;
  /** Full provider response, stored for debugging. */
  raw: unknown;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface LlmClient {
  readonly name: string;
  extract(request: LlmRequest): Promise<LlmResponse>;
}

/** Thrown by adapters. `transient` errors (rate limit, 5xx, network) are retried; others fail the version. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'LlmError';
  }
}
