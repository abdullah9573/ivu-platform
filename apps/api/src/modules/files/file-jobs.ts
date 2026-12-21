import type {
  ConsumerQueue,
  EventSubscription,
  ModuleJobSet,
  OutboxEnvelope,
  TenantJobHandler,
  TenantSourceRow,
  WorkerConfig,
} from '../../platform/index.js';
import {
  FILE_VERIFICATION_JOB,
  FileVerificationJob,
} from './files/application/file-verification-job.js';
import type { MalwareScanner } from './scanning/domain/malware-scanner.js';
import { createMalwareScanner } from './scanning/infrastructure/malware-scanner-factory.js';
import type { ObjectStorage } from './storage/domain/object-storage.js';
import { S3ObjectStorage } from './storage/infrastructure/s3-object-storage.js';

// The files module's jobs in the worker (Milestone 1 task 6;
// module-jobs.ts): one tenant job queue `files` (tenant-fair, API-7), one
// verification job per `core.file.uploaded` event (job id
// `files.verify-upload--<event id>`; the consumer queues it once, OBX-4,
// and the job does nothing for a file that is already final).

/** The tenant job queue of the file jobs. */
export const FILES_QUEUE = 'files';

/**
 * Attempts of a verification job: the first run and 9 retries, waiting
 * 1 + 2 + ... + 256 s (about 8.5 minutes) in all: enough for GuardDuty to
 * tag a new version, or for a short storage outage.
 */
export const FILE_JOB_ATTEMPTS = 10;

/** What the file jobs need from the app shell. */
export interface FileJobOptions {
  readonly storage: ObjectStorage;
  readonly scanner: MalwareScanner;
}

/** The event that starts the verification job, queued on `queue`. */
export function fileSubscriptions(queue: ConsumerQueue): readonly EventSubscription[] {
  return [
    {
      consumer: FILE_VERIFICATION_JOB,
      eventTypes: ['core.file.uploaded'],
      jobName: FILE_VERIFICATION_JOB,
      sourceId: (event: OutboxEnvelope) => event.aggregateId,
      queue,
    },
  ];
}

/** The files module's job set for WorkerModule.forRoot(). */
export function fileJobSet(options: FileJobOptions): ModuleJobSet {
  return {
    queueName: FILES_QUEUE,
    attempts: FILE_JOB_ATTEMPTS,
    build: (context) => {
      const job = new FileVerificationJob({
        db: context.db,
        storage: options.storage,
        scanner: options.scanner,
      });
      return {
        handlers: [job.handler() as unknown as TenantJobHandler<TenantSourceRow>],
        subscriptions: (queue) => fileSubscriptions(queue),
        exhaustedAlertCodes: { [FILE_VERIFICATION_JOB]: 'files-verification-failed' },
      };
    },
  };
}

/**
 * The file jobs of the worker process (src/worker.ts): S3 storage of the
 * configured bucket and the configured scanner (GuardDuty, or the local
 * fake, refused outside development and test).
 */
export function workerFileJobs(
  config: Pick<
    WorkerConfig,
    'NODE_ENV' | 'MALWARE_SCANNER' | 'FILES_BUCKET' | 'AWS_REGION' | 'AWS_ENDPOINT_URL'
  >,
): ModuleJobSet[] {
  const storage = new S3ObjectStorage({
    bucket: config.FILES_BUCKET,
    region: config.AWS_REGION,
    ...(config.AWS_ENDPOINT_URL === undefined ? {} : { endpoint: config.AWS_ENDPOINT_URL }),
  });
  const scanner = createMalwareScanner(config, { storage, client: storage.client });
  return [fileJobSet({ storage, scanner })];
}
