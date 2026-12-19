// The worker process: scheduled maintenance (outbox relay, database checks,
// long-transaction alert, idempotency purge, OpenFGA drift check) and the
// domain-event consumer with its tenant jobs (the OpenFGA tuple sync).
// Start with: node --import ./dist/platform/tracing/register.js dist/worker.js
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import {
  exitOnConfigError,
  parseWorkerConfig,
  removeIdentityJobSecret,
  removeMigratorSecret,
  removeWorkerForeignKeys,
  WorkerModule,
  type WorkerConfig,
} from './platform/index.js';

function readConfig(): WorkerConfig {
  try {
    removeMigratorSecret(process.env);
    // The worker does not read the identity jobs' Keycloak secret until the
    // identity jobs are wired (TODO(M0-14)); until then it is removed here.
    removeIdentityJobSecret(process.env);
    // The API's OpenFGA and cache-signing keys and the deploy key never
    // reach the worker (threat model FGA-1, VK-1).
    removeWorkerForeignKeys(process.env);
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
