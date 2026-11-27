import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { createDb, type Db } from '@lomi/db';
import { createExtractionQueue, type ExtractionQueue } from '@lomi/jobs';
import { API_CONFIG, DB, loadConfig, QUEUE, type ApiConfig } from './config';
import { DocumentsController } from './documents.controller';
import { DocumentsQuery } from './documents.query';
import { EnqueuerService } from './enqueuer.service';
import { HealthController } from './health.controller';
import { ValuesController } from './values.controller';

@Module({
  imports: [
    // Memory storage: the PDF goes straight into Postgres in the same request.
    MulterModule.registerAsync({
      useFactory: () => ({ limits: { fileSize: loadConfig().MAX_UPLOAD_BYTES, files: 1 } }),
    }),
  ],
  controllers: [DocumentsController, ValuesController, HealthController],
  providers: [
    { provide: API_CONFIG, useFactory: () => loadConfig() },
    {
      provide: DB,
      inject: [API_CONFIG],
      useFactory: (cfg: ApiConfig) => createDb(cfg.DATABASE_URL),
    },
    {
      provide: QUEUE,
      inject: [API_CONFIG],
      useFactory: (cfg: ApiConfig) => createExtractionQueue(cfg.REDIS_URL),
    },
    DocumentsQuery,
    EnqueuerService,
  ],
})
export class AppModule implements OnApplicationShutdown {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(QUEUE) private readonly queue: ExtractionQueue,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await this.queue.close().catch(() => undefined);
    await this.db.$disconnect();
  }
}
