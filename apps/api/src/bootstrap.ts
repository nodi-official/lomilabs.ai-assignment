import type { INestApplication } from '@nestjs/common';
import { ErrorsFilter } from './errors.filter';
import type { ApiConfig } from './config';

/** Shared by main.ts and the tests so both run the exact same HTTP pipeline. */
export function configureApp(
  app: INestApplication,
  cfg: Pick<ApiConfig, 'CORS_ORIGIN'>,
): INestApplication {
  app.useGlobalFilters(new ErrorsFilter());
  if (cfg.CORS_ORIGIN) app.enableCors({ origin: cfg.CORS_ORIGIN.split(',') });
  app.enableShutdownHooks();
  return app;
}
