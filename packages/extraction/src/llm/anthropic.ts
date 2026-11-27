import Anthropic from '@anthropic-ai/sdk';
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse } from './types';

export interface AnthropicClientOptions {
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export class AnthropicLlmClient implements LlmClient {
  readonly name = 'anthropic';
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicClientOptions) {
    // SDK-level retries off: retry policy is owned by the worker (and visible in Postgres).
    this.client = new Anthropic({
      apiKey: options.apiKey,
      maxRetries: 0,
      timeout: options.timeoutMs ?? 60_000,
    });
  }

  async extract({ prompt }: LlmRequest): Promise<LlmResponse> {
    let response: Anthropic.Message;
    try {
      response = await this.client.messages.create({
        model: this.options.model,
        max_tokens: 2048,
        temperature: 0,
        system: prompt.system,
        tools: [
          {
            name: prompt.toolName,
            description: 'Record the extracted field values with verbatim evidence.',
            input_schema: prompt.toolSchema as Anthropic.Tool.InputSchema,
          },
        ],
        tool_choice: { type: 'tool', name: prompt.toolName },
        messages: [{ role: 'user', content: prompt.user }],
      });
    } catch (err) {
      throw toLlmError(err);
    }

    const toolUse = response.content.find((block) => block.type === 'tool_use');
    if (!toolUse || toolUse.type !== 'tool_use') {
      throw new LlmError(
        `model did not call ${prompt.toolName} (stop_reason=${response.stop_reason})`,
        false,
      );
    }
    return {
      output: toolUse.input,
      raw: response,
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  }
}

function toLlmError(err: unknown): LlmError {
  if (err instanceof Anthropic.APIConnectionError) {
    return new LlmError(`LLM connection error: ${err.message}`, true, { cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? 0;
    const transient = status === 408 || status === 409 || status === 429 || status >= 500;
    return new LlmError(`LLM API error ${status}: ${err.message}`, transient, { cause: err });
  }
  return new LlmError(`LLM call failed: ${(err as Error).message}`, false, { cause: err });
}
