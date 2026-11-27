import { Inject, Injectable, Logger } from '@nestjs/common';
import { enqueueExtraction, type ExtractionQueue } from '@lomi/jobs';
import { QUEUE } from './config';

/**
 * Rings the doorbell after the Postgres commit. Best-effort by design: if Redis is down the
 * version is still `queued` in Postgres and the worker's reconciler will enqueue it. An upload
 * never fails — or waits — because of Redis.
 */
@Injectable()
export class EnqueuerService {
  private readonly logger = new Logger(EnqueuerService.name);
  constructor(@Inject(QUEUE) private readonly queue: ExtractionQueue) {}

  async notify(version: { id: string; attempts: number }): Promise<void> {
    try {
      await enqueueExtraction(this.queue, version, 1_000);
    } catch (err) {
      this.logger.warn(
        `enqueue of ${version.id} deferred to reconciler: ${(err as Error).message}`,
      );
    }
  }
}
