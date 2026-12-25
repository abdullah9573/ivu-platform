import pg from 'pg';
import { inject } from 'vitest';
import { createDatabaseClients, type DatabaseClients } from '../clients.js';
import { API_DATABASE, API_HQ_DATABASE } from '../database.module.js';
import {
  CROSS_MODULE_ALLOWLIST,
  CrossModuleGuard,
  installCrossModuleGuard,
} from '../guard/cross-module-guard.js';
import { MIGRATOR_ROLE, type LoginRole } from '../roles.js';
import {
  connectClient,
  retryConnectionOpening,
  TEST_CONNECTION_TIMEOUT_MS,
} from './connection-retry.js';
import { APP_DATABASE } from './postgres-container.js';

export {
  TEST_CONNECTION_ATTEMPTS,
  TEST_CONNECTION_TIMEOUT_MS,
  retryConnectionOpening,
} from './connection-retry.js';

// Helpers for integration tests (*.int.spec.ts). Every pool created here has
// the cross-module guard installed (D9), so any test that reaches the
// database through these helpers fails on a cross-module statement or
// transaction.
//
// Databases: `ivu` is the migrated database shared by all test files; tests
// must not change it (the schema snapshot is taken from it). Each scratch
// database belongs to one test file, which may create fixtures in it.

export const SCRATCH_DATABASES = [
  'scratch_checks',
  'scratch_guard',
  'scratch_force',
  'scratch_deploy',
  'scratch_empty',
  'scratch_audit',
  'scratch_audit_tamper',
  'scratch_tenant_audit',
  'scratch_tenancy',
  'scratch_academic',
  'scratch_student_template',
  'scratch_section_template',
  'scratch_template',
  'scratch_kit',
  'scratch_outbox',
  'scratch_idempotency',
  'scratch_jobs',
  'scratch_worker',
  'scratch_identity',
  'scratch_identity_jobs',
  'scratch_memberships',
  'scratch_grants',
  'scratch_persons',
  'scratch_catalog',
  'scratch_authz',
  'scratch_authz_events',
  'scratch_tenant_api',
  'scratch_refdata',
  'scratch_m1_roles',
  'scratch_notifications',
  'scratch_staff_provisioning',
  'scratch_staff_admin',
  'scratch_self_service',
  'scratch_lifecycle',
  'scratch_privileged_removal',
  'scratch_hq_access',
  'scratch_files',
  'scratch_ledger',
  'scratch_finance_api',
  'scratch_enrollment_gate',
  'scratch_franchise_applications',
  'scratch_franchise_agreements',
  'scratch_billing',
  'scratch_billing_follow_ups',
  'scratch_student_fee_reads',
  'scratch_payments',
  'scratch_reconciliation',
  'scratch_refunds',
  'scratch_royalty_rules',
  'scratch_reports',
  'scratch_franchise_hq_view',
  'scratch_security_incidents',
  'scratch_leads',
  'scratch_leads_api',
  'scratch_academic_catalog',
  'scratch_privacy',
  'scratch_franchise_onboarding',
  'scratch_applications',
  'scratch_eligibility',
  'scratch_safeguarding',
  'scratch_offers',
  'scratch_helpdesk',
  'scratch_equivalence',
  'scratch_students',
  'scratch_evidence_reads',
  'scratch_course_registration',
  'scratch_student_record',
  'scratch_franchise_dashboard',
  'scratch_franchise_renewal',
  'scratch_franchise_exit',
  'scratch_tenant_offboarding',
  'scratch_drill_termination',
  'scratch_drill_exit',
  'scratch_drill_offboarding',
  'scratch_drill_payments',
  'scratch_enrolment_letters',
  'scratch_transfers',
  'scratch_transfer_rules',
  'scratch_cms_pilot_admissions',
  'scratch_cms_pilot_records',
  'scratch_cms_pilot_finance',
  'scratch_ai_runs',
  'scratch_ai_registry',
  'scratch_roster_events',
  'scratch_invitation_email',
  'scratch_cms_pilot_deposit',
] as const;
export type ScratchDatabase = (typeof SCRATCH_DATABASES)[number];

/**
 * Scratch databases whose module schemas (everything but `app`) are dropped
 * after the copy, for tests that build their own fixture schemas.
 */
export const FIXTURE_DATABASES: readonly ScratchDatabase[] = [
  'scratch_checks',
  'scratch_guard',
  'scratch_force',
];

/**
 * Scratch databases copied from the migrated database before the reference
 * data is applied (Milestone 1 task 1), for the tests of the first apply.
 * Every other database holds the committed reference data, as a deployed
 * cell does after `db:migrate` and `refdata:apply`.
 */
export const PRE_REFDATA_DATABASES: readonly ScratchDatabase[] = ['scratch_refdata'];
export type TestDatabase = typeof APP_DATABASE | ScratchDatabase;

export interface DatabaseTestInfo {
  readonly host: string;
  readonly port: number;
  readonly migratorPassword: string;
  /** Throwaway password set on every D17 login role for this run. */
  readonly loginPassword: string;
  /** Normalized schema dump of the migrated `ivu` database. */
  readonly schemaSnapshot: string;
  readonly migrationCount: number;
}

declare module 'vitest' {
  export interface ProvidedContext {
    database: DatabaseTestInfo;
  }
}

export function databaseInfo(): DatabaseTestInfo {
  return inject('database');
}

/** A single connected client (no pool), for setup and catalog queries. */
export async function connect(
  role: LoginRole | typeof MIGRATOR_ROLE,
  database: TestDatabase = APP_DATABASE,
): Promise<pg.Client> {
  const info = databaseInfo();
  return connectClient({
    host: info.host,
    port: info.port,
    database,
    user: role,
    password: role === MIGRATOR_ROLE ? info.migratorPassword : info.loginPassword,
  });
}

/** Writer and reader clients for a login role, with the guard installed. */
export function createTestClients(
  role: LoginRole,
  database: TestDatabase = APP_DATABASE,
  guard: CrossModuleGuard = new CrossModuleGuard({ allow: CROSS_MODULE_ALLOWLIST }),
): DatabaseClients {
  const info = databaseInfo();
  const settings = {
    host: info.host,
    port: info.port,
    database,
    user: role,
    password: info.loginPassword,
    ssl: false,
    max: 2,
    connectionTimeoutMillis: TEST_CONNECTION_TIMEOUT_MS,
  };
  const clients = createDatabaseClients({ role, writer: settings });
  retryConnectionOpening(clients.writerPool);
  retryConnectionOpening(clients.readerPool);
  installCrossModuleGuard(clients.writerPool, guard);
  installCrossModuleGuard(clients.readerPool, guard);
  return clients;
}

/**
 * Makes the app's own pools (AppModule, which a slice test boots from the
 * validated config) retry a connection that does not open, like the test
 * pools. Call it after compiling the testing module, before any request.
 */
export function retryAppConnectionOpening(moduleRef: { get(token: symbol): unknown }): void {
  for (const token of [API_DATABASE, API_HQ_DATABASE]) {
    const clients = moduleRef.get(token) as DatabaseClients;
    retryConnectionOpening(clients.writerPool);
    retryConnectionOpening(clients.readerPool);
  }
}
