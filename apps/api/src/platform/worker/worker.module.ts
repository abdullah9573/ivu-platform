import {
  Inject,
  Injectable,
  Logger,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { SNSClient } from '@aws-sdk/client-sns';
import { SQSClient } from '@aws-sdk/client-sqs';
import { loggingAlertSink, type AlertSink } from '../alerts/alerts.js';
import {
  IDENTITY_JOB_ATTEMPTS,
  IDENTITY_JOB_EXHAUSTED_ALERTS,
  IDENTITY_JOBS_QUEUE,
  identityJobHandlers,
  identityJobSubscriptions,
} from '../auth/identity-jobs/identity-job-handlers.js';
import { IdentityJobLock, IdentityJobStore } from '../auth/identity-jobs/identity-job-store.js';
import { LoginPolicySyncJob, MfaEnrolmentJob } from '../auth/identity-jobs/mfa-enrolment-job.js';
import { OffboardingJob } from '../auth/identity-jobs/offboarding-job.js';
import { SignOutJob, StaffProvisioningJob } from '../auth/identity-jobs/staff-provisioning-job.js';
import { KeycloakIdentityAdmin } from '../auth/keycloak-identity-admin.js';
import { OpenFgaTupleStore } from '../authz/openfga/openfga-clients.js';
import {
  AUTHZ_SYNC_QUEUE,
  AUTHZ_SYNC_SUBSCRIPTIONS,
  authzSyncHandlers,
} from '../authz/sync/authz-sync-jobs.js';
import { AuthzTupleSync } from '../authz/sync/authz-tuple-sync.js';
import {
  createLocalFakeSigner,
  DEV_SIGNING_KEY_FILE,
} from '../audit/development/local-fake-signer.js';
import { InMemoryAuditAnchor } from '../audit/development/in-memory-anchor.js';
import {
  DEVELOPMENT_AUDIT_CLUSTER_CODE,
  workerDatabaseTls,
  type IdentityJobConfig,
  type WorkerConfig,
} from '../config/config.js';
import { createDatabaseClients, type DatabaseClients } from '../db/clients.js';
import { DomainEventConsumer } from '../jobs/domain-event-consumer.js';
import { SqsEventSource, alertOnDeadLetters } from '../jobs/sqs-event-source.js';
import { TenantJobQueue } from '../jobs/tenant-job-queue.js';
import { TenantJobWorker } from '../jobs/tenant-job-worker.js';
import { bullConnection } from '../jobs/valkey-connection.js';
import { createPersonalDataKeyStore } from '../key-store/key-store-factory.js';
import type { PersonalDataKeyStore } from '../key-store/key-store.js';
import { SnsEventPublisher } from '../outbox/relay/sns-event-publisher.js';
import { PlatformModule } from '../platform.module.js';
import type { ModuleJobSet } from './module-jobs.js';
import { WorkerRuntime, type WorkerAuditDependencies } from './worker-runtime.js';

// The worker process's Nest module (architecture: one NestJS code base, an
// API process and a worker process). It opens one pool per login role the
// scheduled work needs (D17, D21), the BullMQ connection as the worker's
// Valkey ACL user, and the SNS client, then starts the WorkerRuntime.

/** Injection token of the validated worker configuration. */
export const WORKER_CONFIG = Symbol('WORKER_CONFIG');
/** Injection token of the worker's identity job settings (undefined: jobs off). */
const IDENTITY_JOB_CONFIG = Symbol('IDENTITY_JOB_CONFIG');
/** Injection token of the job sets business modules bring (module-jobs.ts). */
const MODULE_JOB_SETS = Symbol('MODULE_JOB_SETS');
/** Injection token of the worker's personal-data key store. */
const WORKER_KEY_STORE = Symbol('WORKER_KEY_STORE');

/** Worker options beyond the validated base configuration. */
export interface WorkerModuleOptions {
  /** The identity jobs' Keycloak settings (workerIdentityJobConfig); unset turns them off. */
  readonly identityJobs?: IdentityJobConfig | undefined;
  /**
   * Job sets of business modules, built by the app shell (src/worker.ts),
   * because platform/ never imports modules/ (Milestone 1 task 7: email
   * notifications).
   */
  readonly moduleJobs?: readonly ModuleJobSet[];
  /**
   * The personal-data key store the staff provisioning job decrypts with;
   * defaults to createPersonalDataKeyStore(NODE_ENV) (Milestone 1 task 3).
   * src/worker.ts passes the same instance to the email jobs (task 7).
   */
  readonly keyStore?: PersonalDataKeyStore;
}

/** Credentials for the local AWS emulator only; AWS uses the task role. */
const EMULATOR_CREDENTIALS = { accessKeyId: 'test', secretAccessKey: 'test' } as const;

/**
 * Bounded SNS calls (reviews SF-4, R2-S1): 3 s to connect and 10 s per
 * attempt, at most 2 attempts; together with the relay's 30 s budget per
 * pass the relay's transaction ends inside app_outbox_relay's 60 s idle and
 * statement limits.
 */
const SNS_REQUEST_HANDLER = {
  connectionTimeout: 3_000,
  requestTimeout: 10_000,
  throwOnRequestTimeout: true,
} as const;

/**
 * SQS calls of the event consumer: a receive long-polls up to 10 s
 * (SqsEventSource), so each attempt may take up to 20 s.
 */
const SQS_REQUEST_HANDLER = {
  connectionTimeout: 3_000,
  requestTimeout: 20_000,
  throwOnRequestTimeout: true,
} as const;

@Injectable()
class WorkerLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Worker');
  private runtime: WorkerRuntime | undefined;
  private clients: DatabaseClients[] = [];
  private sns: SNSClient | undefined;
  private sqs: SQSClient | undefined;
  private queues: TenantJobQueue[] = [];

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(IDENTITY_JOB_CONFIG) private readonly identityJobs: IdentityJobConfig | undefined,
    @Inject(MODULE_JOB_SETS) private readonly moduleJobSets: readonly ModuleJobSet[],
    @Inject(WORKER_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  /** Makes the worker's database clients per role, each kept for the shutdown. */
  private poolFactory(): (
    role: 'app_worker' | 'app_outbox_relay' | 'app_audit_sealer',
    password: string,
  ) => DatabaseClients {
    const config = this.config;
    return (
      role: 'app_worker' | 'app_outbox_relay' | 'app_audit_sealer',
      password: string,
    ): DatabaseClients => {
      const clients = createDatabaseClients({
        role,
        writer: {
          host: config.DATABASE_HOST,
          port: config.DATABASE_PORT,
          database: config.DATABASE_NAME,
          user: role,
          password,
          ssl: workerDatabaseTls(config) ? { rejectUnauthorized: true } : false,
          max: 4,
          connectionTimeoutMillis: config.DATABASE_CONNECTION_TIMEOUT_MS,
        },
      });
      this.clients.push(clients);
      return clients;
    };
  }

  /**
   * The options of an SNS or SQS client of the worker: at most one retry inside a call (the
   * relay's 30 s budget bounds the whole pass, review R2-S1), and the local
   * emulator's endpoint when one is set.
   */
  private awsOptions(requestHandler: typeof SNS_REQUEST_HANDLER | typeof SQS_REQUEST_HANDLER) {
    const config = this.config;
    return {
      region: config.AWS_REGION,
      requestHandler,
      maxAttempts: 2,
      ...(config.AWS_ENDPOINT_URL === undefined
        ? {}
        : { endpoint: config.AWS_ENDPOINT_URL, credentials: EMULATOR_CREDENTIALS }),
    };
  }

  /** The OpenFGA tuple sync, after checking the pinned model and the method limits. */
  private async authzSyncFor(worker: DatabaseClients, alert: AlertSink): Promise<AuthzTupleSync> {
    const config = this.config;
    const store = new OpenFgaTupleStore({
      apiUrl: config.OPENFGA_API_URL,
      storeId: config.OPENFGA_STORE_ID,
      authorizationModelId: config.OPENFGA_AUTHORIZATION_MODEL_ID,
      credentials: {
        tokenUrl: config.OPENFGA_TOKEN_URL,
        audience: config.OPENFGA_TOKEN_AUDIENCE,
        clientId: config.OPENFGA_SYNC_CLIENT_ID,
        clientSecret: config.OPENFGA_SYNC_CLIENT_SECRET,
      },
      timeoutMs: config.OPENFGA_SYNC_TIMEOUT_MS,
    });
    // The sync never writes tuples for an unreviewed model (FGA-2), and never
    // runs against an OpenFGA that would let it write models (FGA-1).
    await store.verifyPinnedModel();
    await store.verifyMethodLimits();
    return new AuthzTupleSync({
      db: worker.writer,
      store,
      alert: (event) => alert({ source: 'authz', code: event.code, message: event.message }),
    });
  }

  /** The worker's Valkey connection for its queues (its own ACL user). */
  private valkeyConnection() {
    const config = this.config;
    return bullConnection({
      host: config.VALKEY_HOST,
      port: config.VALKEY_PORT,
      username: config.VALKEY_WORKER_USERNAME,
      password: config.VALKEY_WORKER_PASSWORD,
      tls: config.VALKEY_TLS,
    });
  }

  /** Keeps a queue for the shutdown and returns it. */
  private keptQueue(queue: TenantJobQueue): TenantJobQueue {
    this.queues.push(queue);
    return queue;
  }

  async onApplicationBootstrap(): Promise<void> {
    const config = this.config;
    const pool = this.poolFactory();
    const worker = pool('app_worker', config.DATABASE_WORKER_PASSWORD);
    const relay = pool('app_outbox_relay', config.DATABASE_OUTBOX_RELAY_PASSWORD);
    this.sns = new SNSClient(this.awsOptions(SNS_REQUEST_HANDLER));
    // Domain events (task 13): the consumer turns membership, grant and
    // tenant-tree events into tenant jobs of the OpenFGA tuple sync, which
    // runs as app_worker with the sync worker's own OpenFGA client (FGA-1;
    // roles `reader` and `writer`, Milestone 1 task 5).
    // In AWS the worker needs sqs:SendMessage on its own queue for the
    // re-send of a full tenant's events (Milestone 1 task 10).
    const alert = loggingAlertSink();
    const connection = this.valkeyConnection();
    const authzSync = await this.authzSyncFor(worker, alert);
    const authzQueue = this.keptQueue(new TenantJobQueue(AUTHZ_SYNC_QUEUE, connection));
    const sqs = (this.sqs = new SQSClient(this.awsOptions(SQS_REQUEST_HANDLER)));
    const identity = this.identityJobWiring(pool, worker, connection, alert);
    const modules = this.moduleJobWiring(worker, connection, alert);
    const consumer = new DomainEventConsumer(
      new SqsEventSource(sqs, config.DOMAIN_EVENTS_QUEUE_URL),
      authzQueue,
      [
        ...AUTHZ_SYNC_SUBSCRIPTIONS,
        ...(identity?.subscriptions ?? []),
        ...modules.flatMap((module) => module.subscriptions),
      ],
      { alert },
    );
    const authzWorker = new TenantJobWorker(
      authzQueue,
      connection,
      worker.writer,
      authzSyncHandlers(authzSync),
      { alert },
    );
    const audit = this.auditDependencies(pool);
    this.runtime = new WorkerRuntime({
      connection,
      workerPool: worker.writerPool,
      relayPool: relay.writerPool,
      publisher: new SnsEventPublisher(this.sns, config.DOMAIN_EVENTS_TOPIC_ARN),
      alert,
      tenantQueues: [
        authzQueue,
        ...(identity === undefined ? [] : [identity.queue]),
        ...modules.map((module) => module.queue),
      ],
      authzSync,
      moduleTasks: modules.flatMap((module) => module.tasks),
      events: {
        consumer,
        workers: [
          authzWorker,
          ...(identity === undefined ? [] : [identity.worker]),
          ...modules.map((module) => module.worker),
        ],
        checkDeadLetters: async () => {
          await alertOnDeadLetters(sqs, config.DOMAIN_EVENTS_DLQ_URL, alert);
        },
      },
      ...(audit === undefined ? {} : { audit }),
    });
    await this.runtime.start();
    this.logger.log(`worker started with ${this.runtime.tasks.length} scheduled tasks`);
  }

  /**
   * The identity jobs (task 14; decision log 2026-12-19, R2-S3, R2-N3,
   * R6-S2): MFA enrolment, login-policy sync, offboarding and, from
   * Milestone 1 task 3, staff provisioning and sign-out, on their own
   * tenant job queue, with the Keycloak admin client whose secret only the
   * worker holds. Without the secret (allowed outside production only) they
   * do not run, and the worker says so.
   */
  private identityJobWiring(
    pool: (role: 'app_worker', password: string) => DatabaseClients,
    worker: DatabaseClients,
    connection: ReturnType<typeof bullConnection>,
    alert: AlertSink,
  ):
    | {
        readonly queue: TenantJobQueue;
        readonly worker: TenantJobWorker;
        readonly subscriptions: ReturnType<typeof identityJobSubscriptions>;
      }
    | undefined {
    const settings = this.identityJobs;
    if (settings === undefined) {
      this.logger.warn(
        'identity jobs are not running: IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET is not set (/.env.identity-jobs); grant, offboarding, new-staff and sign-out events are acknowledged without their identity jobs, which are not started later',
      );
      return undefined;
    }
    const keycloak = new KeycloakIdentityAdmin({
      jwksUri: settings.AUTH_JWKS_URI,
      clientId: settings.IDENTITY_JOBS_KEYCLOAK_ADMIN_CLIENT_ID,
      clientSecret: settings.IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET,
    });
    const store = new IdentityJobStore(worker.writer);
    // The person locks sit on their own small pool, so a job holding one
    // never takes a connection the jobs' own transactions need.
    const locks = pool('app_worker', this.config.DATABASE_WORKER_PASSWORD);
    const issuer = this.config.AUTH_ISSUER;
    const queue = new TenantJobQueue(IDENTITY_JOBS_QUEUE, connection, {
      attempts: IDENTITY_JOB_ATTEMPTS,
    });
    this.queues.push(queue);
    const jobWorker = new TenantJobWorker(
      queue,
      connection,
      worker.writer,
      identityJobHandlers({
        mfaEnrolment: new MfaEnrolmentJob(store, keycloak, issuer),
        loginPolicySync: new LoginPolicySyncJob(store, keycloak, issuer),
        offboarding: new OffboardingJob(store, keycloak, issuer),
        staffProvisioning: new StaffProvisioningJob(store, keycloak, this.keyStore, issuer),
        signOut: new SignOutJob(store, keycloak, issuer),
        lock: new IdentityJobLock(locks.writerPool),
        alert,
      }),
      { alert, concurrency: 2, exhaustedAlertCodes: IDENTITY_JOB_EXHAUSTED_ALERTS },
    );
    return { queue, worker: jobWorker, subscriptions: identityJobSubscriptions(queue) };
  }

  /**
   * The job sets of business modules (module-jobs.ts, Milestone 1 task 7):
   * each on its own tenant job queue, with its handlers run as app_worker
   * through TenantJobWorker (re-read under RLS, VK-2), its subscriptions on
   * the event consumer and its scheduled tasks in the runtime.
   */
  private moduleJobWiring(
    worker: DatabaseClients,
    connection: ReturnType<typeof bullConnection>,
    alert: AlertSink,
  ): {
    readonly queue: TenantJobQueue;
    readonly worker: TenantJobWorker;
    readonly subscriptions: ReturnType<ReturnType<ModuleJobSet['build']>['subscriptions']>;
    readonly tasks: NonNullable<ReturnType<ModuleJobSet['build']>['scheduledTasks']>;
  }[] {
    return this.moduleJobSets.map((set) => {
      const queue = new TenantJobQueue(set.queueName, connection, {
        ...(set.attempts === undefined ? {} : { attempts: set.attempts }),
      });
      this.queues.push(queue);
      const jobs = set.build({ db: worker.writer, pool: worker.writerPool, alert });
      const jobWorker = new TenantJobWorker(queue, connection, worker.writer, jobs.handlers, {
        alert,
        ...(set.concurrency === undefined ? {} : { concurrency: set.concurrency }),
        ...(jobs.exhaustedAlertCodes === undefined
          ? {}
          : { exhaustedAlertCodes: jobs.exhaustedAlertCodes }),
      });
      return {
        queue,
        worker: jobWorker,
        subscriptions: jobs.subscriptions(queue),
        tasks: jobs.scheduledTasks ?? [],
      };
    });
  }

  /**
   * Audit sealing (D12, SEC-07). In development the worker seals with the
   * local fake signer (key kept in apps/api/.local/) and the in-memory anchor
   * (lead decision 2026-12-19); the fake refuses any other environment. In
   * every other environment sealing waits for the KMS signer and the S3
   * Object Lock anchor.
   */
  private auditDependencies(
    pool: (role: 'app_audit_sealer', password: string) => DatabaseClients,
  ): WorkerAuditDependencies | undefined {
    const config = this.config;
    if (config.NODE_ENV !== 'development') {
      // TODO(M1-13): pass the KMS signer and the S3 anchor here (was M0
      // task 15, moved to Milestone 1 task 13).
      this.logger.warn('audit sealing is not scheduled: it needs the KMS signer and S3 anchor');
      return undefined;
    }
    // A TLS database is a shared or remote one, never a developer's own
    // container: the fakes must not seal it (review R2-N2).
    if (workerDatabaseTls(config)) {
      this.logger.warn('audit sealing is not scheduled: the local fakes never seal a TLS database');
      return undefined;
    }
    if (config.DATABASE_AUDIT_SEALER_PASSWORD === undefined) {
      this.logger.warn('audit sealing is not scheduled: DATABASE_AUDIT_SEALER_PASSWORD is not set');
      return undefined;
    }
    const { signer, verifier } = createLocalFakeSigner({
      environment: config.NODE_ENV,
      keyFile: DEV_SIGNING_KEY_FILE,
    });
    return {
      sealerPool: pool('app_audit_sealer', config.DATABASE_AUDIT_SEALER_PASSWORD).writerPool,
      clusterCode: config.AUDIT_CLUSTER_CODE ?? DEVELOPMENT_AUDIT_CLUSTER_CODE,
      signer,
      signatures: verifier,
      anchor: new InMemoryAuditAnchor({ environment: config.NODE_ENV }),
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.runtime?.close();
    await Promise.all(this.queues.map((queue) => queue.close()));
    await Promise.all(this.clients.map((clients) => clients.close()));
    this.sns?.destroy();
    this.sqs?.destroy();
  }
}

/** Root module of the worker process. */
@Module({})
export class WorkerModule {
  static forRoot(config: WorkerConfig, options: WorkerModuleOptions = {}): DynamicModule {
    return {
      module: WorkerModule,
      imports: [PlatformModule.forRoot(config)],
      providers: [
        { provide: WORKER_CONFIG, useValue: config },
        { provide: IDENTITY_JOB_CONFIG, useValue: options.identityJobs },
        { provide: MODULE_JOB_SETS, useValue: options.moduleJobs ?? [] },
        {
          provide: WORKER_KEY_STORE,
          useValue: options.keyStore ?? createPersonalDataKeyStore(config.NODE_ENV),
        },
        WorkerLifecycle,
      ],
    };
  }
}
