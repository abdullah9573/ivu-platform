// The worker process: scheduled maintenance (outbox relay, database checks,
// long-transaction alert, idempotency and session-denylist purges, OpenFGA
// drift check) and the domain-event consumer with its tenant jobs (the
// OpenFGA tuple sync, the identity jobs and, from Milestone 1 tasks 6 and 7,
// the file checks and the email notifications).
// Start with: node --import ./dist/platform/tracing/register-worker.js dist/worker.js
import 'reflect-metadata';
import { Logger as NestLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { workerFileJobs } from './modules/files/index.js';
import { admissionsJobSet } from './modules/admissions/index.js';
import { sisJobSet } from './modules/sis/index.js';
import { classroomJobSet } from './modules/classroom/index.js';
import { financeJobSet } from './modules/finance/index.js';
import { franchiseJobSet } from './modules/franchise/index.js';
import { hqAccessJobSet } from './modules/identity/index.js';
import { helpdeskJobSet } from './modules/services/index.js';
import { workerNotificationJobs } from './modules/notifications/index.js';
import { privacyJobSet } from './modules/privacy/index.js';
import {
  exitOnConfigError,
  parseWorkerConfig,
  removeMigratorSecret,
  removeRefdataSyncSecret,
  removeWorkerForeignKeys,
  workerIdentityJobConfig,
  createPersonalDataKeyStore,
  WorkerModule,
  type IdentityJobConfig,
  type ModuleJobSet,
  type PersonalDataKeyStore,
  type WorkerConfig,
} from './platform/index.js';

function readConfig(): { config: WorkerConfig; identityJobs: IdentityJobConfig | undefined } {
  try {
    removeMigratorSecret(process.env);
    removeRefdataSyncSecret(process.env);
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

/**
 * The module job sets: the email jobs (Milestone 1 task 7;
 * workerNotificationJobs() stops startup only when no key store is passed,
 * review S2/D4) and the file checks (task 6; the fake malware scanner is
 * refused outside development and test) and the privacy retention purges
 * (task 46).
 */
function moduleJobs(
  config: WorkerConfig,
  keyStore: PersonalDataKeyStore | undefined,
): ModuleJobSet[] {
  try {
    return [
      ...workerNotificationJobs(config, keyStore, new NestLogger('Worker')),
      ...workerFileJobs(config),
      // The privacy retention purges (Milestone 1 task 46).
      privacyJobSet(),
      // The teach-out funding re-check and the suspension review alert (task 21).
      franchiseJobSet(),
      // The repair of stale applicant person links and the deferred shred
      // of converted leads after a legal hold (task 24).
      admissionsJobSet(keyStore),
      // The enrollment sweep and the student person-link repair (task 28).
      sisJobSet(keyStore),
      // The classroom roster and offering projections (Milestone 2 task 16).
      classroomJobSet(),
      // The refund notices to students (Milestone 2 task 6).
      financeJobSet(),
      // The break-glass review opening and the export expiry (task 57).
      hqAccessJobSet(),
      // The routing of sensitive helpdesk cases that wait for a specialist (task 55).
      helpdeskJobSet(keyStore),
    ];
  } catch (error) {
    return exitOnConfigError(error);
  }
}

async function bootstrap(): Promise<void> {
  // Fail fast: nothing starts when the configuration is invalid.
  const { config, identityJobs } = readConfig();
  // One personal-data key store for the whole worker (Milestone 1 tasks 3
  // and 7): the staff provisioning job and the email jobs decrypt with the
  // same instance; never the local fake in production.
  const keyStore = createPersonalDataKeyStore(config.NODE_ENV);
  const app = await NestFactory.createApplicationContext(
    WorkerModule.forRoot(config, {
      identityJobs,
      keyStore,
      moduleJobs: moduleJobs(config, keyStore),
    }),
    { bufferLogs: true },
  );
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  await app.init();
}

await bootstrap();
