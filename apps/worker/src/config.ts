import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  LLM_PROVIDER: z.enum(['anthropic', 'fake']).default('anthropic'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-5-5'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  FAKE_LLM_DELAY_MS: z.coerce.number().int().nonnegative().default(0),
  FAKE_LLM_FAIL: z.enum(['transient', 'permanent']).optional(),
  /** How long a claim survives without a heartbeat. Bounds recovery time after a crash. */
  LEASE_MS: z.coerce.number().int().positive().default(60_000),
  HEARTBEAT_MS: z.coerce.number().int().positive().default(15_000),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  RETRY_BACKOFF_MS: z.coerce.number().int().positive().default(5_000),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
});

export type WorkerConfig = z.infer<typeof schema>;
export const WORKER_CONFIG = Symbol('WORKER_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const cfg = schema.parse(env);
  if (cfg.HEARTBEAT_MS * 2 > cfg.LEASE_MS) {
    throw new Error(
      'HEARTBEAT_MS must be at most half of LEASE_MS so one missed beat does not lose the claim',
    );
  }
  return cfg;
}
