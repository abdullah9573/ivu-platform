// The worker process: scheduled maintenance (outbox relay, database checks,
// long-transaction alert, idempotency and session-denylist purges, OpenFGA
// drift check) and the domain-event consumer with its tenant jobs (the
// OpenFGA tuple sync and the identity jobs).
// Start with: node --import ./dist/platform/tracing/register.js dist/worker.js
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import {
  exitOnConfigError,
  parseWorkerConfig,
  removeMigratorSecret,
  removeWorkerForeignKeys,
  workerIdentityJobConfig,
  WorkerModule,
  type IdentityJobConfig,
  type WorkerConfig,
} from './platform/index.js';

function readConfig(): { config: WorkerConfig; identityJobs: IdentityJobConfig | undefined } {
  try {
    removeMigratorSecret(process.env);
    // The API's OpenFGA and cache-signing keys and the deploy key never
    // reach the worker (threat model FGA-1, VK-1).
    removeWorkerForeignKeys(process.env);
    // The identity jobs' Keycloak secret (task 14): read once, then removed
    // from the environment; required in production.
    const identityJobs = workerIdentityJobConfig(process.env);
    return { config: parseWorkerConfig(process.env), identityJobs };
  } catch (error) {
    return exitOnConfigError(error);
  }
}

async function bootstrap(): Promise<void> {
  // Fail fast: nothing starts when the configuration is invalid.
  const { config, identityJobs } = readConfig();
  const app = await NestFactory.createApplicationContext(
    WorkerModule.forRoot(config, { identityJobs }),
    { bufferLogs: true },
  );
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  await app.init();
}

await bootstrap();
