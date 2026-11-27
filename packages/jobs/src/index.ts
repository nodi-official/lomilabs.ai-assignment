import { Queue, type ConnectionOptions } from 'bullmq';

/**
 * Redis is a doorbell, not a ledger. A job says only "version X may have work"; whether it does,
 * and what happened, is decided by Postgres. Every job is safe to lose (the reconciler re-adds it)
 * and safe to duplicate (the worker's claim is a conditional UPDATE).
 */
export const EXTRACTION_QUEUE = 'extraction';

export interface ExtractionJobData {
  versionId: string;
}

/**
 * One BullMQ job id per (version, attempt number). BullMQ ignores `add` for an id that already
 * exists, so the API, retries and any number of reconcilers can enqueue the same work freely.
 */
export function extractionJobId(versionId: string, attempts: number): string {
  return `${versionId}-a${attempts}`;
}

export function redisConnection(
  url: string,
  overrides: Partial<ConnectionOptions> = {},
): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    ...overrides,
  } as ConnectionOptions;
}

export type ExtractionQueue = Queue<ExtractionJobData, void, 'extract'>;

/** Producer side. Fails fast when Redis is down instead of buffering (the DB row is the real outbox). */
export function createExtractionQueue(redisUrl: string): ExtractionQueue {
  return new Queue<ExtractionJobData, void, 'extract'>(EXTRACTION_QUEUE, {
    connection: redisConnection(redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1 }),
    defaultJobOptions: {
      attempts: 1, // business retries are tracked in Postgres, not here
      removeOnComplete: true,
      removeOnFail: 1000,
    },
  });
}

export async function enqueueExtraction(
  queue: ExtractionQueue,
  version: { id: string; attempts: number },
  timeoutMs = 2_000,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      queue.add(
        'extract',
        { versionId: version.id },
        { jobId: extractionJobId(version.id, version.attempts) },
      ),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`enqueue timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
