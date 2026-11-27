import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { createDb, type Db } from '@lomi/db';
import { createExtractionQueue, type ExtractionQueue } from '@lomi/jobs';
import { loadConfig, WORKER_CONFIG, type WorkerConfig } from './config';
import { ExtractionConsumer } from './extraction.consumer';
import { ExtractionService } from './extraction.service';
import { createLlmClient } from './llm.factory';
import { ReconcilerService } from './reconciler.service';
import { DB, LLM, QUEUE } from './tokens';

@Module({
  providers: [
    { provide: WORKER_CONFIG, useFactory: () => loadConfig() },
    {
      provide: DB,
      inject: [WORKER_CONFIG],
      useFactory: (cfg: WorkerConfig) => createDb(cfg.DATABASE_URL),
    },
    { provide: LLM, inject: [WORKER_CONFIG], useFactory: createLlmClient },
    {
      provide: QUEUE,
      inject: [WORKER_CONFIG],
      useFactory: (cfg: WorkerConfig) => createExtractionQueue(cfg.REDIS_URL),
    },
    ExtractionService,
    ReconcilerService,
    ExtractionConsumer,
  ],
})
export class WorkerModule implements OnApplicationShutdown {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(QUEUE) private readonly queue: ExtractionQueue,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await this.queue.close();
    await this.db.$disconnect();
  }
}
