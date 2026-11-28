import type { INestApplication } from '@nestjs/common';
import { ErrorsFilter } from './errors.filter';
import type { ApiConfig } from './config';

/** Shared by main.ts and the tests so both run the exact same HTTP pipeline. */
export function configureApp(
  app: INestApplication,
  cfg: Pick<ApiConfig, 'CORS_ORIGIN'>,
): INestApplication {
  // The API is public under /api. nginx (docker compose) strips that prefix before proxying;
  // Vercel forwards the path unchanged. Accept both so routes stay `/documents` everywhere.
  app.use(function stripApiPrefix(req: { url: string }, _res: unknown, next: () => void) {
    if (req.url === '/api' || req.url.startsWith('/api/') || req.url.startsWith('/api?')) {
      req.url = req.url.slice(4) || '/';
    }
    next();
  });
  app.useGlobalFilters(new ErrorsFilter());
  if (cfg.CORS_ORIGIN) app.enableCors({ origin: cfg.CORS_ORIGIN.split(',') });
  app.enableShutdownHooks();
  return app;
}
