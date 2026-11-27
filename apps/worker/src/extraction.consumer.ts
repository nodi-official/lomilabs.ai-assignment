import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Worker } from 'bullmq';
import { EXTRACTION_QUEUE, redisConnection, type ExtractionJobData } from '@lomi/jobs';
import { WORKER_CONFIG, type WorkerConfig } from './config';
import { ExtractionService } from './extraction.service';

/** Thin BullMQ adapter: a job is only a doorbell carrying a version id. */
@Injectable()
export class ExtractionConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ExtractionConsumer.name);
  private worker?: Worker<ExtractionJobData>;

  constructor(
    private readonly extraction: ExtractionService,
    @Inject(WORKER_CONFIG) private readonly cfg: WorkerConfig,
  ) {}

  onApplicationBootstrap(): void {
    this.worker = new Worker<ExtractionJobData>(
      EXTRACTION_QUEUE,
      async (job) => {
        await this.extraction.process(job.data.versionId);
      },
      {
        connection: redisConnection(this.cfg.REDIS_URL, { maxRetriesPerRequest: null }),
        concurrency: this.cfg.WORKER_CONCURRENCY,
        // Our own lease (in Postgres) is the source of truth for liveness; BullMQ's stalled-job
        // recovery may re-deliver a job, which the claim gate turns into a no-op.
        lockDuration: this.cfg.LEASE_MS,
      },
    );
    this.worker.on('error', (err) => this.logger.warn(`queue connection error: ${err.message}`));
    this.worker.on('failed', (job, err) =>
      this.logger.error(`job ${job?.id} crashed: ${err.message}`),
    );
    this.logger.log(
      `consuming "${EXTRACTION_QUEUE}" with concurrency ${this.cfg.WORKER_CONCURRENCY}`,
    );
  }

  /** On SIGTERM, finish in-flight extractions (docker gives us ~10 s); a hard kill is covered by the lease. */
  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
  }
}
