import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { findDueQueued, reapExpiredLeases, type Db } from '@lomi/db';
import { enqueueExtraction, type ExtractionQueue } from '@lomi/jobs';
import { WORKER_CONFIG, type WorkerConfig } from './config';
import { DB, QUEUE } from './tokens';

/**
 * Makes Postgres and Redis converge, whatever happened to either:
 *  1. versions stuck `extracting` with an expired lease (worker killed) → back to `queued`/`failed`;
 *  2. every due `queued` version → (re)enqueued. Job ids are deterministic, so this is idempotent.
 * Runs at startup and on an interval; safe with any number of worker replicas.
 * After `FLUSHALL`, step 2 alone rebuilds the entire queue from Postgres.
 */
@Injectable()
export class ReconcilerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReconcilerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(QUEUE) private readonly queue: ExtractionQueue,
    @Inject(WORKER_CONFIG) private readonly cfg: WorkerConfig,
  ) {}

  onApplicationBootstrap(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.cfg.RECONCILE_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      this.logger.warn(`reconcile pass failed (will retry): ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async runOnce(): Promise<{ reaped: number; failed: number; enqueued: number }> {
    const { requeued, failed } = await reapExpiredLeases(this.db);
    for (const id of requeued)
      this.logger.warn(`version ${id}: lease expired (worker died?) → requeued`);
    for (const id of failed)
      this.logger.warn(`version ${id}: lease expired on final attempt → failed`);

    const due = await findDueQueued(this.db);
    let enqueued = 0;
    for (const version of due) {
      try {
        await enqueueExtraction(this.queue, version);
        enqueued++;
      } catch (err) {
        this.logger.warn(`could not enqueue ${version.id}: ${(err as Error).message}`);
        break; // Redis is down; next pass will try again.
      }
    }
    return { reaped: requeued.length, failed: failed.length, enqueued };
  }
}
