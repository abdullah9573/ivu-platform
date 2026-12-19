// The worker process: scheduled maintenance (outbox relay, database checks,
// long-transaction alert, idempotency purge) and, later, tenant jobs.
// Start with: node --import ./dist/platform/tracing/register.js dist/worker.js
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import {
  exitOnConfigError,
  parseWorkerConfig,
  removeIdentityJobSecret,
  removeMigratorSecret,
  WorkerModule,
  type WorkerConfig,
} from './platform/index.js';

function readConfig(): WorkerConfig {
  try {
    removeMigratorSecret(process.env);
    // The worker does not read the identity jobs' Keycloak secret until the
    // identity jobs are wired (TODO(M0-14)); until then it is removed here.
    removeIdentityJobSecret(process.env);
    return parseWorkerConfig(process.env);
  } catch (error) {
    return exitOnConfigError(error);
  }
}

async function bootstrap(): Promise<void> {
  // Fail fast: nothing starts when the configuration is invalid.
  const config = readConfig();
  const app = await NestFactory.createApplicationContext(WorkerModule.forRoot(config), {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  await app.init();
}

await bootstrap();
