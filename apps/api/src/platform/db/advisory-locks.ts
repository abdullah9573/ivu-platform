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
} as const;

/**
 * First key of the idempotency lock class (key 5): the IVU namespace digits
 * followed by 5, so it cannot meet the single-namespace locks above. The
 * second key is a hash of the scoped key; two keys sharing a hash only wait
 * for each other, which is harmless.
 */
export const IDEMPOTENCY_LOCK_CLASS = 7_386_855;
