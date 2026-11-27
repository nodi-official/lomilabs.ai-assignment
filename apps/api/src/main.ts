import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
// Imported statically (not left to Nest's dynamic require) so serverless file tracing includes it.
import { ExpressAdapter } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { loadConfig } from './config';

async function bootstrap(): Promise<void> {
  const cfg = loadConfig();
  const app = configureApp(
    await NestFactory.create(AppModule, new ExpressAdapter(), { bodyParser: true }),
    cfg,
  );
  await app.listen(cfg.PORT, '0.0.0.0');
  Logger.log(`API listening on :${cfg.PORT}`, 'Bootstrap');
}

void bootstrap();
