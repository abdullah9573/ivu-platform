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
} as const;
