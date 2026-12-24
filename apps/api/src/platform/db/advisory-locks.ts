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
   * setSessionDate() (modules/sis, Milestone 1 task 22): a keyed lock
   * class. The key dates of one session change one at a time, so two
   * parallel changes cannot each pass the order check against the other's
   * old value (CMS-SIS-03). Transaction-level.
   */
  sessionDates: 14,
  /**
   * finance.lock_book_periods(): a keyed lock class, not a single lock. The
   * period opens and status changes of one book run one at a time, so an
   * open never slips a period in front of a concurrent close (Milestone 1
   * task 17 review B1).
   */
  ledgerBookPeriods: 16,
  /**
   * franchise.check_territory_overlap(): a keyed lock class, not a single
   * lock. The territory rights of one area tree are granted one at a time, so
   * two parallel grants cannot both pass the exclusive-overlap check (FMS-03;
   * Milestone 1 task 20). Transaction-level.
   */
  territoryRights: 15,
  /**
   * The privacy holds lock (Milestone 1 task 46; SEC-08): placing or
   * releasing a legal hold, approving an erasure, the identity step of an
   * erasure (core.erase_person_identity() through privacy.request_allows()),
   * destroying a person's key and the retention purges run one at a time, so
   * a hold placed meanwhile is either seen or waits. One key for all: holds
   * and erasures are rare human actions and purges are short. The tenant
   * offboarding (Milestone 1 task 52) takes it too: privacy.tenant_on_hold()
   * (the checklist guard at the local-copies stamp),
   * admissions.claim_offboarding_lead() and
   * admissions.mark_offboarding_lead_shredded() (the step), and
   * admissions.claim_offboarded_lead() and
   * admissions.mark_offboarded_lead_shredded() (the worker after a hold).
   * Transaction-level.
   */
  privacyHolds: 24,
  /**
   * The download links of one export (Milestone 1 task 46): a keyed lock
   * class, first key 73868525, second hashtext(export id), taken by
   * privacy.guard_dsr_export_link_change() so parallel link requests cannot
   * pass the daily limit together. Transaction-level.
   */
  exportLinks: 25,
  /**
   * admissions.check_duplicate_lead() and the first-contact step of
   * admissions.guard_lead_change_v2(): a keyed lock class, not a single lock.
   * The duplicate checks and contacted steps of one tenant run one at a
   * time, so their per-minute and daily limits count every earlier one (threat
   * model PG-12; Milestone 1 task 23). A new lead and
   * admissions.set_lead_daily_cap() take it too, so the tenant's daily lead
   * limit is read and counted after every earlier creation and change
   * (Milestone 1 task 23b). Transaction-level.
   */
  duplicateLeadChecks: 11,
  /**
   * admissions.check_duplicate_lead(): a keyed lock class, one lock per
   * lead. A check locks its own lead and every matching lead in sorted
   * order before it counts the dispute caps, so two checks from two
   * franchises cannot both open past a cap and never deadlock (security
   * review of PR #75; Milestone 1 task 23). Transaction-level.
   */
  leadDisputePairs: 13,
  /**
   * finance.open_checkout_session(): a keyed lock class, one lock per
   * invoice. The checkouts of one invoice open one at a time, so two
   * retries with different keys cannot both start a live checkout for the
   * same balance (CMS-FIN-02, FINF-04; Milestone 1 task 31).
   * Transaction-level.
   */
  invoiceCheckouts: 19,
  /**
   * franchise.check_domain_unique(): a keyed lock class, not a single lock.
   * Claims of one domain name run one at a time, so two franchises cannot
   * both add or keep the same name (FMS-07; Milestone 1 task 21).
   * Transaction-level.
   */
  tenantDomains: 21,
  /**
   * admissions.guard_application_change(): a keyed lock class, not a single
   * lock. One person's new applications are counted and inserted one at a
   * time, so parallel requests cannot pass the 30-day cap together
   * (Milestone 1 task 24). Transaction-level.
   */
  personApplications: 26,
  /**
   * core.link_applicant() and core.reconcile_applicant_links(): a keyed lock
   * class, one lock per application. The person links of one application
   * are brought in line one call at a time (Milestone 1 task 24, commit
   * security review). Transaction-level.
   */
  applicantLinks: 27,
  /**
   * finance.lock_reconciliation(): a keyed lock class, one lock per provider
   * account. Every statement import, run, posting, adjustment and close of
   * one provider account runs one at a time, so a payment is never
   * reconciled by two runs and a close sees a stable picture (FINF-05;
   * Milestone 1 task 32). Transaction-level.
   */
  providerReconciliation: 28,
  /**
   * admissions.flag_duplicate_persons() and admissions.decide_duplicate_person():
   * a keyed lock class, one lock per person, taken in sorted person order.
   * The duplicate-person flags of one person are raised and decided one at
   * a time (Milestone 1 task 25). Always taken after the privacy holds
   * lock (24), never before it. Transaction-level.
   */
  duplicatePersons: 29,
  /**
   * core.request_data_export(): a keyed lock class, one lock per requester.
   * One person's export requests are counted and inserted one at a time, so
   * parallel requests cannot pass the rate limit together (TEN-05;
   * Milestone 1 task 57). Transaction-level.
   */
  dataExportRequests: 31,
  /**
   * admissions.refresh_public_catalog_listing(): a keyed lock class, one
   * lock per catalog entry. The sync trigger and the worker's repair change
   * an entry's public listing one at a time, so a repair never re-adds the
   * listing of an entry a concurrent transaction is withdrawing (Milestone
   * 1 task 22c). Transaction-level.
   */
  publicCatalogListings: 32,
  /**
   * The eligibility definers (admissions.record_eligibility_check(),
   * evaluate_eligibility(), the exception steps, confirm_applicant_identity()
   * and the decision guard): a keyed lock class, one lock per application.
   * The eligibility writes of one application run one at a time, so a
   * finding never lands beside the rule's decision and the decision chain
   * never forks (OPS-03; Milestone 1 task 26). The offer definers (task 27)
   * and the equivalence definers with their decision guard (task 56) take
   * the same lock: an equivalence result is an eligibility write.
   * Transaction-level.
   */
  applicationEligibility: 33,
  /**
   * services.safeguarding_report_allowed() and, since the hardening,
   * services.safeguarding_report_precheck() (count and record the attempt)
   * and services.report_safeguarding_concern(), and since task 45b their
   * _v2 copies, which the API calls: a keyed lock class, one lock
   * per reporter (hashtext of their HMAC). The attempts and reports of one
   * person are counted one at a time, so the per-person limit holds under parallel requests
   * (Milestone 1 task 45). Transaction-level.
   */
  safeguardingReports: 35,
  /**
   * services.eligible_case_officers() and services.eligible_case_officers_v2()
   * (the one the API calls since the hardening): a keyed lock class, one lock per
   * lead (hashtext of their person id). A lead's reads of eligible officers
   * are counted and recorded one at a time, so parallel requests cannot pass
   * the limit of 30 an hour (Milestone 1 task 45). Transaction-level.
   */
  eligibleOfficerReads: 36,
  /**
   * services.helpdesk_lock_person(): a keyed lock class, not a single lock.
   * The new tickets and messages of one person are counted and recorded one
   * at a time, so parallel requests never pass the per-person limits
   * (Milestone 1 task 55).
   */
  helpdeskPerson: 50,
  /**
   * The student record of one person (sis.enroll_accepted_application(),
   * core.link_student(); Milestone 1 task 28): a keyed lock class, one lock
   * per person. Two accepted applications of one person never race their
   * student record, and the person links are brought in line after the
   * enrollment's commit, never beside it. Transaction-level; the order is
   * key 33 of the application, then key 29 of the person
   * (admissions.enrollment_facts(): no duplicate-person flag lands beside
   * the enrollment), then key 37. Student transfers (task 30) take it in
   * sis.request_transfer(), sis.move_transfer_links(),
   * sis.complete_due_transfer() and sis.repair_transfer_links() (after the
   * transfer's row lock where they hold one), so a link move never races
   * an enrollment.
   */
  studentRecords: 37,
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

/**
 * First key of the duplicate-lead check lock class (key 11): the IVU
 * namespace digits followed by 11. The second key is hashtext(tenant id); two
 * tenants sharing a hash only wait for each other, which is harmless.
 */
export const DUPLICATE_LEAD_CHECK_LOCK_CLASS = 73_868_511;

/**
 * First key of the lead dispute lock class (key 13): the IVU namespace
 * digits followed by 13. The second key is hashtext(lead id).
 */
export const LEAD_DISPUTE_LOCK_CLASS = 73_868_513;

/**
 * First key of the session-date lock class (key 14): the IVU namespace
 * digits followed by 14. The second key is hashtext(session id); two
 * sessions sharing a hash only wait for each other, which is harmless.
 */
export const SESSION_DATES_LOCK_CLASS = 73_868_514;

/**
 * First key of the territory-rights lock class (key 15): the IVU namespace
 * digits followed by 15. The second key is hashtext(root territory id); two
 * trees sharing a hash only wait for each other, which is harmless.
 */
export const TERRITORY_RIGHTS_LOCK_CLASS = 73_868_515;

/**
 * First key of the invoice-checkout lock class (key 19): the IVU namespace
 * digits followed by 19. The second key is hashtext(invoice id); two
 * invoices sharing a hash only wait for each other, which is harmless.
 */
export const INVOICE_CHECKOUT_LOCK_CLASS = 73_868_519;
/**
 * First key of the domain-claim lock class (key 21): the IVU namespace
 * digits followed by 21. The second key is hashtext(domain); two names
 * sharing a hash only wait for each other, which is harmless.
 */
export const TENANT_DOMAIN_LOCK_CLASS = 73_868_521;
/**
 * First key of the export-link lock class (key 25): the IVU namespace digits
 * followed by 25. The second key is hashtext(export id); two exports sharing
 * a hash only wait for each other, which is harmless.
 */
export const EXPORT_LINK_LOCK_CLASS = 73_868_525;
/**
 * First key of the person-applications lock class (key 26): the IVU
 * namespace digits followed by 26. The second key is hashtext(person id);
 * two persons sharing a hash only wait for each other, which is harmless.
 */
export const PERSON_APPLICATION_LOCK_CLASS = 73_868_526;
/**
 * First key of the applicant-links lock class (key 27): the IVU namespace
 * digits followed by 27. The second key is hashtext(application id); two
 * applications sharing a hash only wait for each other, which is harmless.
 */
export const APPLICANT_LINK_LOCK_CLASS = 73_868_527;
/**
 * First key of the provider reconciliation lock class (key 28): the IVU
 * namespace digits followed by 28. The second key is hashtext(provider
 * account id); two accounts sharing a hash only wait for each other, which is
 * harmless.
 */
export const PROVIDER_RECONCILIATION_LOCK_CLASS = 73_868_528;
/**
 * First key of the duplicate-person lock class (key 29): the IVU namespace
 * digits followed by 29. The second key is hashtext(person id); two persons
 * sharing a hash only wait for each other, which is harmless.
 */
export const DUPLICATE_PERSON_LOCK_CLASS = 73_868_529;
/**
 * First key of the data-export request lock class (key 31): the IVU
 * namespace digits followed by 31. The second key is hashtext(requester
 * id); two people sharing a hash only wait for each other, which is harmless.
 */
export const DATA_EXPORT_REQUEST_LOCK_CLASS = 73_868_531;

/**
 * First key of the public catalog listing lock class (key 32): the IVU
 * namespace digits followed by 32. The second key is hashtext(entry id);
 * two entries sharing a hash only wait for each other, which is harmless.
 */
export const PUBLIC_CATALOG_LISTING_LOCK_CLASS = 73_868_532;

/**
 * First key of the application-eligibility lock class (key 33): the IVU
 * namespace digits followed by 33. The second key is hashtext(application
 * id); two applications sharing a hash only wait for each other, which is
 * harmless. Since Milestone 1 task 27 the offer, waitlist and appeal
 * definers take it too (admissions.offers_application()), so an offer never
 * races an eligibility or identity step of the same application; since task
 * 27b the condition waiver definers and their chain guard as well.
 */
export const APPLICATION_ELIGIBILITY_LOCK_CLASS = 73_868_533;

/**
 * First key of the safeguarding report lock class (key 35): the IVU
 * namespace digits followed by 35. The second key is hashtext(the hex of the
 * reporter's HMAC); two reporters sharing a hash only wait for each other,
 * which is harmless (services.report_safeguarding_concern(), Milestone 1
 * task 45: the per-person report limit).
 */
export const SAFEGUARDING_REPORT_LOCK_CLASS = 73_868_535;

/**
 * First key of the eligible-officer read lock class (key 36): the IVU
 * namespace digits followed by 36. The second key is hashtext(lead person
 * id); two leads sharing a hash only wait for each other, which is harmless
 * (services.eligible_case_officers(), Milestone 1 task 45).
 */
export const ELIGIBLE_OFFICER_READ_LOCK_CLASS = 73_868_536;

/**
 * First key of the helpdesk person lock class (key 50): the IVU namespace
 * digits followed by 50. The second key is hashtext(person id); two people
 * sharing a hash only wait for each other, which is harmless
 * (services.helpdesk_lock_person(), Milestone 1 task 55: the per-person
 * limits on new tickets and messages).
 */
export const HELPDESK_PERSON_LOCK_CLASS = 73_868_550;

/**
 * First key of the student-record lock class (key 37): the IVU namespace
 * digits followed by 37. The second key is hashtext(person id); two persons
 * sharing a hash only wait for each other, which is harmless. Also taken by
 * sis.request_enrolment_letter() to count a student's letter requests
 * (Milestone 1 task 58).
 */
export const STUDENT_RECORD_LOCK_CLASS = 73_868_537;

/**
 * First key of the course offering seat lock class (key 70): the IVU
 * namespace digits followed by 70. The second key is hashtext(offering id);
 * a deferral takes both offerings in sorted order. Every add, drop,
 * withdrawal, deferral and waitlist step of an offering takes it
 * (Milestone 1 task 29), so its capacity is never exceeded.
 */
export const COURSE_OFFERING_SEAT_LOCK_CLASS = 73_868_570;
