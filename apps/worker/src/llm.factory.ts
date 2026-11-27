import { AnthropicLlmClient, FakeLlmClient, LlmError, type LlmClient } from '@lomi/extraction';
import type { WorkerConfig } from './config';

/** A provider that is misconfigured fails each extraction visibly (and retryably) instead of crashing the worker. */
class MisconfiguredLlmClient implements LlmClient {
  readonly name = 'misconfigured';
  constructor(private readonly reason: string) {}
  async extract(): Promise<never> {
    throw new LlmError(this.reason, false);
  }
}

export function createLlmClient(cfg: WorkerConfig): LlmClient {
  if (cfg.LLM_PROVIDER === 'fake') {
    return new FakeLlmClient({ delayMs: cfg.FAKE_LLM_DELAY_MS, fail: cfg.FAKE_LLM_FAIL ?? null });
  }
  if (!cfg.ANTHROPIC_API_KEY) {
    return new MisconfiguredLlmClient(
      'ANTHROPIC_API_KEY is not configured (set it, or LLM_PROVIDER=fake), then retry',
    );
  }
  return new AnthropicLlmClient({
    apiKey: cfg.ANTHROPIC_API_KEY,
    model: cfg.ANTHROPIC_MODEL,
    timeoutMs: cfg.LLM_TIMEOUT_MS,
  });
}
