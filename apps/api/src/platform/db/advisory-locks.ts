// PostgreSQL advisory locks taken by our SQL (review SEC-N3). Every lock
// uses the two-key form `pg_advisory_xact_lock(namespace, key)` with the IVU
// namespace below, so a lock from another tool or a hashed one-key lock can
// never collide with ours. The keys are reserved here and in
// apps/api/AGENTS.md; the SQL that takes a lock writes the numbers as
// literals, and a test compares them with this file.

/** 'I', 'V', 'U' as ASCII codes (73, 86, 85). */
export const ADVISORY_LOCK_NAMESPACE = 738_685;

export const ADVISORY_LOCK_KEYS = {
  /** core.create_tenant() and core.reparent_tenant(): the tenant tree (D13). */
  coreTenantTree: 1,
  /** AuditSealer.sealOnce(): one sealer per database (D12, task 9). */
  auditSealer: 2,
  /**
   * core.role_grants_guard(): approving a role grant, so the separation-of-
   * duties check sees every earlier approval (D16, task 12). One key for all
   * persons: approvals are rare human actions.
   */
  coreRoleGrants: 3,
  /** OutboxRelay.relayOnce() on core.outbox: one active relay (D13, task 10). */
  coreOutboxRelay: 4,
  /**
   * executeIdempotent(): a keyed lock class, not a single lock. Requests with
   * one (tenant, principal, key) serialise on
   * `pg_advisory_xact_lock(IDEMPOTENCY_LOCK_CLASS, hashtext(...))` (D13, SF-5).
   */
  idempotencyKeys: 5,
  /**
   * AuthzTupleSync (platform/authz): one OpenFGA tuple sync or drift repair
   * at a time, so a full repair never writes back a tuple an event-driven
   * sync has just deleted (D16, task 13).
   */
  authzTupleSync: 6,
  /**
   * IdentityJobLock (platform/auth/identity-jobs): a keyed lock class, not a
   * single lock. The identity jobs of one person (MFA enrolment, login-policy
   * sync, offboarding) run one at a time across worker instances, so a sync
   * never acts on a level a concurrent job is changing (task 12 review R2-N3,
   * task 14). Session-level, held while the job calls Keycloak.
   */
  identityJobs: 7,
  /**
   * applyRefdata() (platform/refdata): one reference-data apply at a time
   * (Milestone 1 task 1). Session-level, because one apply runs one
   * transaction per module schema (D9) and the lock must cover them all.
   */
  refdataSync: 8,
  /**
   * createSelfUpload() (modules/files, Milestone 1 task 19): a keyed lock
   * class, not a single lock. The self uploads of one person are counted and
   * inserted one at a time, so parallel requests cannot pass the daily cap
   * together (commit security review of task 19). Transaction-level.
   */
  selfUploads: 9,
  /**
   * createApplication() (modules/franchise, Milestone 1 task 19): a keyed
   * lock class. One person's new franchise applications are counted and
   * inserted one at a time, so the open-application rule and the 30-day cap
   * cannot be raced (security review of task 19). Transaction-level.
   */
  franchiseApplications: 10,
  /**
   * Requests and decisions of the two-person removal of HQ privileged
   * holders (Milestone 1 task 4, PR #41 review N1, N2): transaction-level,
   * one at a time, so crossed requests and the per-requester limits cannot
   * race. Taken inside core.request_privileged_removal(),
   * core.approve_privileged_removal() and core.reject_privileged_removal().
   */
  privilegedRemoval: 12,
  /**
   * finance.lock_book_periods(): a keyed lock class, not a single lock. The
   * period opens and status changes of one book run one at a time, so an
   * open never slips a period in front of a concurrent close (Milestone 1
   * task 17 review B1). Keys 11 and 13 to 15 are left for other
   * Milestone 1 tasks.
   */
  ledgerBookPeriods: 16,
} as const;

/**
 * First key of the idempotency lock class (key 5): the IVU namespace digits
 * followed by 5, so it cannot meet the single-namespace locks above. The
 * second key is a hash of the scoped key; two keys sharing a hash only wait
 * for each other, which is harmless.
 */
export const IDEMPOTENCY_LOCK_CLASS = 7_386_855;

/**
 * First key of the identity-job lock class (key 7): the IVU namespace digits
 * followed by 7. The second key is hashtext(person id); two people sharing
 * a hash only wait for each other, which is harmless.
 */
export const IDENTITY_JOB_LOCK_CLASS = 7_386_857;

/**
 * First key of the ledger period lock class (key 16): the IVU namespace
 * digits followed by 16. The second key is hashtext(tenant id); two books
 * sharing a hash only wait for each other, which is harmless.
 */
export const LEDGER_PERIOD_LOCK_CLASS = 73_868_516;

/**
 * First key of the self-upload lock class (key 9): the IVU namespace digits
 * followed by 9. The second key is hashtext(person id); two people sharing a
 * hash only wait for each other, which is harmless.
 */
export const SELF_UPLOAD_LOCK_CLASS = 7_386_859;

/**
 * First key of the franchise-application lock class (key 10): the IVU
 * namespace digits followed by 10. The second key is hashtext(person id).
 */
export const FRANCHISE_APPLICATION_LOCK_CLASS = 73_868_510;
