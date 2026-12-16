# Ledger, audit log, RBAC and privacy data design: industry practice vs IVU design

Scope: review of `docs/architecture/02-database-design.md` (D5, D7, D10, D17) and `docs/architecture/03-data-model.md` (§1.4, §2.1, §2.9, §2.10, §3, §4) against published designs from Modern Treasury, TigerBeetle, Square Books, Stripe, AWS CloudTrail, transparency.dev (Trillian), OCSF, OpenFGA/Auth0, ISO/IEC TS 27560 and crypto-shredding practice. Research date: 2026-12-17.

Short IVU recap (from our docs, for the report writer):
- Finance (§2.9): `ledger_accounts (tenant_id, code, name, type)` has **no currency column**. `journal_entries (AO)` has `posted_at`, `idempotency_key UNIQUE`, `reverses_entry_id`. `journal_lines (AO)` have signed `amount_minor` (+debit / -credit) plus `currency`, and a deferred trigger checks each entry sums to zero. Balances are `SUM(lines)` per account, with "month-end snapshots if sums get slow" (§5). `payments` has a single `invoice_id`, `provider_reference UNIQUE`. `settlements` holds one `exchange_rate_id`.
- Audit (D10, §2.10): one hash chain per tenant per day plus an HQ stream. `audit.streams` holds `head_seq`/`head_hash`. `audit.events (P, AO)` has `stream_id, seq, tenant_id, actor_kind, actor_id, action, target_type, target_id, correlation_id, change jsonb, prev_hash, hash`. Daily head anchored to S3 Object Lock. Audit is also the **only** status-history store (§3.1).
- RBAC (§2.1, §4): `roles` (HQ-defined, `scope_level`, `inherits_down`, `grantable_by_role_ids uuid[]`), `permissions` (codes from code), `role_permissions`, `role_conflicts` (SSD), `role_grants` (membership + role + validity + break-glass). OpenFGA tuples are generated through the outbox. Tokens carry identity only, and the context is cached in Valkey for 60 s.
- Privacy (D7, D17): `core.person_pii` with `encryption_key_id`, crypto-shredding for SEC-08, a `sensitive` schema with envelope encryption, and `persons.hashed_identity_key`. **I found no consent table, data-subject-request table or retention-schedule table in either document.** Consent exists only as `leads.consent_at` and `recordings.consent_complete bool`.

---

## 1. Financial ledgers: is "journal_lines with signed amount + currency, summed per account" adequate?

### Takeaway
The core (immutable, balanced double-entry, reversals, idempotency key, minor units) matches industry practice. It is **not yet adequate** for multi-currency franchise royalties and tuition, though. Six things are missing:
- a currency on the account, and per-currency balancing;
- separate effective (accounting) and recorded dates, with period close;
- a pending/posted model;
- a concurrency strategy for balance-checked accounts (account version or locked balance row);
- sub-ledgers for per-student receivables and deferred revenue;
- provider reconciliation and payment allocation tables.

### Cited Findings
**Account model and currency**
- TigerBeetle accounts carry `debits_pending`, `debits_posted`, `credits_pending` and `credits_posted` as separate balance fields. User-set fields are immutable after creation, and accounts cannot be deleted; "only the balance fields change, as transfers occur." — [TigerBeetle Account reference](https://docs.tigerbeetle.com/reference/account/)
- In TigerBeetle, `ledger` is "an identifier that partitions the sets of accounts that can transact with each other." A transfer "debit[s] a single account and credit[s] a single account on the same ledger." — [TigerBeetle Account](https://docs.tigerbeetle.com/reference/account/), [TigerBeetle Transfer](https://docs.tigerbeetle.com/reference/transfer/)
- TigerBeetle's currency-exchange recipe: "Distinct `ledger` values denote different currencies." An exchange is "two atomically linked different-ledger transfers" through a source and a destination **liquidity account**. Integer rounding should favour the liquidity account. The spread is a separate linked transfer rather than a changed rate, because that "implicitly records the exchange rate and spread at the time of the exchange." — [TigerBeetle Currency Exchange recipe](https://docs.tigerbeetle.com/coding/recipes/currency-exchange/)
- TigerBeetle account flags `debits_must_not_exceed_credits` and `credits_must_not_exceed_debits` reject transfers that would breach a balance invariant. The `history` flag retains the balance after every transfer, which enables `get_account_balances`. A `closed` flag rejects new transfers. — [TigerBeetle Account](https://docs.tigerbeetle.com/reference/account/)

**Pending vs posted, immutability, idempotency**
- TigerBeetle two-phase transfers work like this:
  - a `pending` transfer reserves funds, optionally with a `timeout`;
  - `post_pending_transfer` (amount ≤ pending) or `void_pending_transfer` resolves it, and a pending transfer "resolves at most once";
  - each resolution is a **new** transfer with its own id that references `pending_id`.
  Transfers are immutable, and errors are fixed with a correcting transfer. "There is at most one Transfer with a particular id," which gives idempotency. `linked` transfers "succeed or fail together." — [TigerBeetle Transfer](https://docs.tigerbeetle.com/reference/transfer/)
- Modern Treasury defines the posted balance as the sum of posted entries, and the pending balance as the sum of pending + posted entries. It also exposes an `available_balance_amount`. — [MT: Lock on Account Balance or Version](https://docs.moderntreasury.com/ledgers/docs/lock-on-account-balance-or-version) (definitions surfaced via search summary of the same doc set)
- Square Books keeps journal entries and book entries "effectively append-only and immutable once stored." It corrects mistakes with offsetting entries, which it calls "a feature" because the error trail remains. It uses the same signed convention as IVU (debits +, credits −). — [Square: Books, an immutable double-entry accounting database service](https://developer.squareup.com/blog/books-an-immutable-double-entry-accounting-database-service/)

**Balance computation and concurrency**
- Square Books: the `books` table (balances) is the **only mutable table**. Balances are cached, so a payout "requires no complex grouping or aggregation." "We keep a monotonic counter for each book reflecting its current version." Tenants are "shelves," and indexes are namespaced by `shelf_id`. — [Square Books](https://developer.squareup.com/blog/books-an-immutable-double-entry-accounting-database-service/)
- Modern Treasury uses an account `lock_version` that increments when the account's pending or posted balance changes. A writer may send `lock_version`, and "if the lock_version specified is not the same as the current lock_version, the transaction will fail." Writers may also send balance conditions (`gt/gte/eq/lte/lt` on pending/posted/available). A breach returns 422. MT chose optimistic locking because most ledger operations are reads and they did not want reads to block writes. — [MT docs: Lock on Account Balance or Version](https://docs.moderntreasury.com/ledgers/docs/lock-on-account-balance-or-version); [MT journal: Designing ledgers with optimistic locking](https://moderntreasury.com/journal/designing-ledgers-with-optimistic-locking)
- Modern Treasury records the account version on entries, so a past balance can be reconstructed. Read the account `posted_balance` and version, then select entries with `effective_at ≤ T` and `account_version ≤ v`, not discarded. "Performance will degrade around 100 Entries per second on individual Accounts" in the balance-enforcing mode, which is the hot-account problem. — [MT: How to Scale a Ledger, Part IV](https://www.moderntreasury.com/journal/how-to-scale-a-ledger-part-iv)

**Effective date vs recorded date**
- In Modern Treasury, `effective_at` is when the money movement happened in the external system, and `created_at` is when the ledger recorded it. "All Entries on a Transaction inherit the Transaction's `effective_at`." Using `effective_at`, the ledger can "support querying historical balances to ensure transactions appear in the correct order." — [MT: How to Scale a Ledger, Part IV](https://www.moderntreasury.com/journal/how-to-scale-a-ledger-part-iv)

**Stripe**
- Stripe's Ledger is an immutable event log that models systems as fund flows between accounts. It uses double-entry as "a mathematical proof of correctness" and underpins Stripe's Data Quality platform. I could not retrieve the full post (the URL I first tried returned 404), so details on its clearing-account reconciliation are **not verified here**. — [Stripe: Ledger, Stripe's system for tracking and validating money movement](https://stripe.dev/blog/ledger-stripe-system-for-tracking-and-validating-money-movement)

**Revenue recognition for tuition**
- Under ASC 606, tuition is generally recognised over the academic period, because "students simultaneously receive and consume the benefits." — [CLA practical guide](https://www.claconnect.com/en/resources/articles/2017/a-practical-guide-for-revenue-recognition-at-higher-education-institutions); [PwC NFP guide](https://viewpoint.pwc.com/dt/us/en/pwc/accounting_guides/not-for-profit-entities/Not-for-profit-entities/Nfp12_1/124_NFPspecific_9.html)
- Perdoceo bills tuition at term start and recognises it "on a straight-line basis over the academic term." Unpaid charges after a withdrawal that fail the "reasonably collectible" threshold are recognised only when cash is received. — [Perdoceo revenue disclosure](https://app.edgar.tools/companies/PRDO/disclosures/revenue)
- Strategic Education defers tuition and recognises it ratably over the period of instruction. American Public Education presents unearned tuition as deferred revenue. — [STRA disclosure](https://app.edgar.tools/companies/STRA/disclosures/revenue); [APEI disclosure](https://app.edgar.tools/companies/APEI/disclosures/revenue)
- Workday Student models deferred charges as revenue recognition schedules spread across the academic period. — [Workday doc](https://doc.workday.com/admin-guide/en-us/student/student-financials/student-charges/student-charges-concepts-and-examples/hfc1522097063564.html)

### Inferences (critique of IVU §2.9)

1. **Account currency is missing, and that is a correctness bug.** `journal_lines.currency` with no `ledger_accounts.currency` allows a PKR line and a USD line on the same account. `SUM(amount_minor)` per account is then meaningless. The zero-sum trigger also passes for +100 PKR / −100 USD.
   - Fix: add `ledger_accounts.currency NOT NULL` and a composite FK `journal_lines (ledger_account_id, currency) → ledger_accounts (id, currency)`. Change the trigger to "sums to zero **per currency** within each entry". This mirrors TigerBeetle's one-ledger-per-currency rule.

2. **FX needs explicit accounts.** A franchise collecting PKR and owing HQ a USD royalty should post like this:
   - in the PKR book: Dr Royalty expense / Cr FX clearing (PKR);
   - in the USD book: Dr FX clearing (USD) / Cr Royalty payable;
   - store `rate`, `exchange_rate_id` and the rounding residual on the entry, rounding in favour of the clearing account (TigerBeetle recipe).
   Later settlement at a different rate needs a realised FX gain/loss account. Our `settlements.exchange_rate_id` is necessary but not sufficient. The FX legs must be ledger lines, not just a reference.

3. **Add an effective date and period close.**
   - `journal_entries` has only `posted_at`. Add `effective_on date` (accounting date) next to `recorded_at`.
   - Add `finance.accounting_periods (tenant_id, period, status open/closing/closed)`, plus a trigger that refuses entries whose `effective_on` falls in a closed period. Corrections then post into the current open period (prior-period adjustment).
   - Royalty settlements for "period_start..period_end" and month-end reporting depend on this.

4. **Pending vs posted.** IVU journals are append-only, so a status column that flips pending→posted would break D7. There are two sound options:
   - **(a) recommended for IVU:** keep the ledger *posted-only*. Pending card or bank payments live in `finance.payments`, and the ledger is posted only on provider success or settlement.
   - **(b)** the TigerBeetle-style pattern: pending entry, then a separate post or void entry that references it (`pending_entry_id`), with balances computed separately for posted and pending.
   - Either way, write the choice down as a rule. Today the doc is silent.

5. **Balances and concurrency.** `SUM()` over append-only lines is correct, and it is fine for low-volume reporting accounts. It cannot enforce invariants under concurrency, such as "refund ≤ amount paid", "payout ≤ available balance" or "student credit cannot go negative". Two concurrent transactions both read the old sum (Postgres READ COMMITTED). Pattern:
   - add a mutable `finance.account_balances (account_id PK, posted_minor, pending_minor, version bigint)`;
   - update it in the same transaction as the lines, using `UPDATE ... SET version = version + 1 WHERE id = $1 AND version = $2` (optimistic) or `SELECT ... FOR UPDATE` (pessimistic);
   - store `account_version` on each `journal_line`, as Modern Treasury does, so the balance at any version is reproducible;
   - this is exactly what Square Books ("only mutable table") and Modern Treasury (`lock_version`) do;
   - **do not** maintain a locked balance row for hot aggregate accounts (HQ royalty income, provider clearing), because that serialises all writes (MT cites about 100 entries/s per account). Compute those by sum or via async snapshots, and flag accounts with `enforce_balance bool`.

6. **Per-student accounts receivable is missing.** Today the ledger has only tenant-level accounts, so "what does student X owe" cannot be answered from the ledger. Options:
   - per-student AR sub-accounts (`ledger_accounts.holder_type/holder_id`), as in the Modern Treasury per-user account style;
   - or a `party_id` dimension on `journal_lines` under an AR control account.
   Per-holder accounts work better with the balance row and version above. Then `invoices` and `payments` reconcile to the ledger instead of being a second source of truth for "balance due".

7. **Deferred revenue is missing.** Tuition invoiced at term start should post Dr AR (student) / Cr Deferred tuition revenue. A `finance.revenue_schedules (invoice_line_id, term_start, term_end, method straight_line, recognised_to)` job then posts Dr Deferred / Cr Tuition revenue per period. Withdrawals and refunds reverse the unrecognised portion. This matches ASC 606 practice in US for-profit universities (Perdoceo, Strategic Education). IFRS 15, likely relevant for Pakistani and Jordanian entities, has the same over-time recognition concept, but I did not fetch a source for it (see Gaps). Royalties computed on "net receipts" vs "recognised revenue" give different numbers, so the royalty basis must say which.

8. **Payments model gaps.**
   - `payments.invoice_id` (single) cannot represent one payment covering several invoices, overpayments, unapplied cash or partial allocation. Add `payment_allocations (payment_id, invoice_id, amount_minor)`, plus a student credit/unapplied account.
   - `provider_reference UNIQUE` should be `UNIQUE (provider, provider_reference)`.
   - Refunds and chargebacks should be their own rows (`refunds`, `disputes`) with ledger entries, not a status flip on `payments` that loses the original success state.
   - `invoices.status = void` on an issued invoice is not acceptable in most tax regimes. Issue **credit notes** with their own numbers.

9. **Reconciliation with providers is missing.** Add:
   - `finance.provider_statements` and `provider_statement_lines`, imported from payout and balance-transaction reports;
   - a `reconciliation_matches` table;
   - a per-provider-per-currency **clearing account** that must net to zero after each payout.
   This is the standard pattern for proving that internal ledger = bank/PSP. It is the same principle as Stripe's fund-flow validation, but I could not verify Stripe's exact mechanics.

10. **Idempotency scope.** `journal_entries.idempotency_key UNIQUE` is global. Make it `UNIQUE (tenant_id, idempotency_key)` and store a request hash, so that a retry with a different payload is an error, not a silent success. This is TigerBeetle's `exists_with_different_amount` behaviour.

11. **Ledger per tenant and cross-tenant entries.** `tenant_id` as "ledger owner" is good: it matches Square's "shelves". But a royalty settlement affects two books (the franchise payable and the HQ receivable). Model this as two entries in two ledgers linked by `settlement_id` (intercompany accounts), written by an HQ-scoped service role. RLS for a franchise user would otherwise block the HQ side. Write the rule down.

12. **Tax.** `invoice_lines.tax_code`/`tax_minor` is fine for capture. It also needs a versioned `tax_rates (jurisdiction, code, rate_bp, valid_from/to)` table and tax-payable ledger accounts per jurisdiction. Otherwise `tax_minor` cannot be re-derived or audited.

13. **Size.** `journal_lines` is not partitioned in D8. At university scale this is probably fine for years, but add `(tenant_id, ledger_account_id, effective_on)` indexing and plan snapshotting (`account_balance_snapshots` AO, per day per account) rather than "if sums get slow".

### Gaps
- I could not fetch Stripe's ledger post body (URL changed to stripe.dev). Uber (LedgerStore) and Airbnb payments-ledger designs, and Formance's data model, were not researched in this session for lack of tool budget. Their known patterns are not cited here.
- Modern Treasury's exact transaction status set (pending/posted/archived) and whether a ledger account has a single currency were not confirmed by the pages fetched. Treat those as unverified.
- No source was fetched on IFRS 15 specifically, or on Pakistani/Jordanian tax-invoice rules (credit notes, invoice immutability). A local accountant should confirm.

---

## 2. Audit logs: is a per-tenant-per-day hash chain sound?

### Takeaway
Tamper evidence anchored to S3 Object Lock is the right idea, and it mirrors CloudTrail. Computing `prev_hash` **inside the business transaction**, against a single head row per tenant per day, has three problems:
- it serialises all audited writes of a tenant (and all HQ writes) until commit;
- it couples audit availability to business commits;
- it creates gap and order ambiguity.

The industry pattern is to append events cheaply, then have a single sequencer seal them into signed, chained digests or Merkle checkpoints. CloudTrail hourly digests and Trillian-style logs work this way. Audit records should follow an OCSF-like schema and should not hold raw PII.

### Cited Findings
- CloudTrail creates a SHA-256 hash for every log file. "Every hour, CloudTrail also creates and delivers a file that references the log files for the last hour and contains a hash of each," called a digest file. Each digest is RSA-signed. "Each digest file also contains the digital signature of the previous digest file if one exists." The design lets you "assert positively that no log files were delivered to your account during a given period of time." Digests are stored separately from logs so different security policies can apply. — [AWS CloudTrail log file integrity validation](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-log-file-validation-intro.html)
- Verifiable logs (Trillian / Certificate Transparency) use a Merkle tree: "a record can't be modified, added or deleted without resulting in a completely new tree head hash." Inclusion proofs verify a single record against a tree head without the whole log. Consistency proofs verify "that the later version includes everything in the earlier version, in the same order." Tree heads are signed. Auditors must keep copies of historical tree heads to detect a log rebuilt from scratch. — [transparency.dev: Verifiable data structures](https://transparency.dev/verifiable-data-structures/)
- OCSF API Activity (class 6003) **requires**: `activity_id` (Create/Read/Update/Delete/Other), `actor`, `api`, `cloud`, `metadata`, `severity_id`, `src_endpoint`, `time`. It **recommends**: `http_request`, `resources`, `status_id/status/status_code/status_detail`, `dst_endpoint`, `message`, `timezone_offset`. — [OCSF schema 1.3.0 API Activity](https://schema.ocsf.io/1.3.0/classes/api_activity)
- Crypto-shredding is commonly proposed so that immutable logs and event stores can coexist with erasure. Per-subject data inside immutable records is encrypted with a per-subject key, and the key is destroyed. — [Verraes: Eventsourcing patterns, crypto-shredding](https://verraes.net/2019/05/eventsourcing-patterns-throw-away-the-key/); [DEV: Crypto-shredding: how immutable audit logs and GDPR coexist](https://dev.to/veritaschain/crypto-shredding-how-immutable-audit-logs-and-gdpr-coexist-2h7g)

### Inferences (critique of IVU D10 / §2.10)

1. **Lock contention inside business transactions.** To append, a writer must `SELECT ... FOR UPDATE` (or `UPDATE ... RETURNING`) the `audit.streams` row to get `head_seq`/`head_hash`. That row lock is held until the business transaction commits. So:
   - every audited write in one tenant serialises behind the slowest open transaction in that tenant;
   - the HQ stream serialises all HQ work;
   - exam days for a large franchise, plus "every status change writes an audit row" (§3.1), make this a real hotspot;
   - "per day" partitions the chain by time, not by concurrency, so it does not help within a day.

2. **The recommended pattern is a two-stage seal.**
   - **Stage 1:** in the business transaction, insert `audit.events` **without** a hash. Use a UUIDv7 id and `recorded_at`, and keep the canonical payload. No shared lock is needed.
   - **Stage 2:** a single sealer per stream (a worker holding an advisory lock) runs every N seconds. It reads committed, unsealed rows in a deterministic order, assigns a gap-free `seq`, and computes `hash = H(prev_hash || canonical(row))` or a Merkle root per batch. It writes `audit.seals (stream_id, from_seq, to_seq, count, root_hash, prev_seal_hash, signed_by_kms_key, sealed_at)`.
   - Anchor seals to S3 Object Lock (hourly is better than daily, like CloudTrail) and sign them with an asymmetric KMS key.
   - The sealer assigns `seq` only to committed rows, so this removes gaps from rolled-back transactions. Postgres sequences leave gaps on rollback, which a verifier would otherwise flag as deletions.
   - Seal empty periods too (count=0). Then "nothing happened" is provable (CloudTrail property).
   - Risk window: between insert and seal (seconds), a DBA could alter unsealed rows. That is acceptable, and is the same as CloudTrail's hourly window.

3. **Verification is under-specified.** Add a verifier job that does all of the following:
   - recompute every chain or batch;
   - compare it to the Object-Locked anchor;
   - check `count` and seq continuity;
   - check the "prev seal" link across days;
   - store results in `audit.verifications`.
   Partition drops for retention must keep the seals (or Merkle roots), so that earlier anchors remain verifiable or are explicitly retired.

4. **Day boundaries.** Linking day N's first seal to day N−1's last seal (which `chain_anchors` implies but does not state) is needed. Otherwise an attacker can delete a whole day's stream row and its events, and only the S3 anchor catches it.

5. **Record contents.** The IVU columns cover actor, action, target and change. Following OCSF, add:
   - **Outcome:** `outcome` (success / failure / denied) plus `reason_code`. **Denied authorization attempts must be logged**; today only changes seem to be.
   - **Actor detail:** `actor_session_id`, `auth_method`/`mfa_level`, `on_behalf_of_actor_id` (break-glass, impersonation, support), `actor_role_grant_id`. For AI actors, `agent_config_version_id` and the `agent_run_id`.
   - **Request context:** `request_id`, `src_ip` (inet), `user_agent`, `client_app`, `api_operation`/route, `occurred_at` vs `recorded_at`.
   - **Tenant context:** `tenant_id` plus `acting_scope_tenant_id` (an HQ user acting on a franchise).
   - **Schema:** `schema_version`, and `severity`/`category`, so you can export to a SIEM in OCSF.

6. **PII in `change jsonb`.** Before/after diffs of person, grade or finance rows will copy PII into an immutable, hash-chained table. That breaks the "PII only in `person_pii`" rule (§3.1), and it cannot be erased without breaking hashes. Rules:
   - log references and field names, not values, for PII fields;
   - or encrypt the `change` payload with the subject's per-person key, so crypto-shredding covers it and the hash is computed over the ciphertext.

7. **Mixing business status history with security audit.** Making `audit.events` the only status history (§3.1) puts high-volume, query-heavy business history ("show me this application's timeline") on the tamper-evident path and its retention. Consider two classes: a `domain_history` category, which can have shorter retention and normal indexing, and a `security` category, with long retention and SIEM export. They can share the table but should use separate streams.

8. **Database-level audit.** App-level events do not capture direct SQL by DBAs or migrations. Enable `pgaudit` on Aurora for role, DDL and write classes on the finance, audit and sensitive schemas, and ship it to CloudWatch. Also use AWS CloudTrail plus Aurora Database Activity Streams for infrastructure actions. (pgaudit/DAS availability on our Aurora version was not verified this session.)

9. **Retention.** Define retention per category, not "partitions dropped": for example security 7 years, finance-related audit per statutory books period, domain history shorter. Legal hold is per stream or partition (D8 already says detach and keep).

### Gaps
- I did not fetch pgaudit or Aurora Database Activity Streams docs, or OCSF's Authentication/Account Change classes. Statutory retention periods for Pakistan, Jordan and the UAE were not researched.
- I found no published benchmark of row-level hash chaining in Postgres under concurrency. The contention argument above is an inference from Postgres row-lock semantics.

---

## 3. RBAC/authorization data model

### Takeaway
IVU's catalog (permission codes from code, roles, role_permissions, scoped role_grants, SSD via role_conflicts, break-glass in one grants table, tokens without roles) is a solid, mainstream design. The weak points:
- SoD checks ignore scope inheritance;
- `grantable_by_role_ids uuid[]` has no referential integrity;
- grants lack revocation and approval fields;
- there is no access-review data model;
- the Postgres → OpenFGA sync has no reconciliation or consistency story.
It is also worth questioning whether OpenFGA is needed for plain RBAC at all.

### Cited Findings
- OpenFGA's guidance for custom roles: represent roles "in a new type instead of as relations on that same type," because roles are dynamic. Users are related as `assignee` to a role, and permissions are tied to role members via tuples. Use this "when users can create arbitrary role sets" or role definitions aren't known at model time. — [OpenFGA: Custom Roles](https://openfga.dev/docs/modeling/custom-roles)
- Auth0 (operator of OpenFGA/Okta FGA) lists the strategies for keeping an app DB and FGA tuples consistent: sequential dual-write ("Rolling back can be difficult or impossible"), transactional outbox ("OpenFGA may have a slight delay in syncing"; the outbox needs upkeep), event streaming, CDC (a good fit when minor delays are tolerable), and durable execution (Temporal). "No silver bullet to solve distributed transactions." — [Auth0: Handling the dual-write problem in distributed systems](https://auth0.com/blog/handling-the-dual-write-problem-in-distributed-systems/)
- AWS Prescriptive Guidance describes the transactional outbox pattern as the standard way to atomically update a DB and publish an event. — [AWS: Transactional outbox pattern](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)
- NIST RBAC (ANSI INCITS 359) defines Core RBAC, Hierarchical RBAC (role inheritance), Static Separation of Duty (constraints on role *assignment*) and Dynamic Separation of Duty (constraints on roles *activated within a session*). — [NIST CSRC RBAC project](https://csrc.nist.gov/projects/role-based-access-control) (standard summary from my background knowledge of this page; the page was not re-fetched this session)

### Inferences (critique of IVU §2.1 / §4)

1. **SoD across scopes.** `role_conflicts` is checked "in the same scope". With `inherits_down`, someone can hold `finance_officer` at country PK (inherits to all franchises) and `finance_approver` at franchise F. The effective permissions then conflict, but the scopes differ. The SSD check must compare **effective scopes** (ancestor or descendant overlap via the tenant hierarchy), not equal `tenant_id`. Also enforce it at grant time in the database (trigger) as well as in the app, because SoD rules are classic audit findings.

2. **Dynamic SoD is per object, which is fine but different from NIST.** IVU's "approver ≠ requester" is object-level SoD (a workflow constraint), not NIST DSD (session activation). That is fine, but it should be data-driven: `sod_rules (action_a, action_b, same_object)`, checked against `audit.events` or workflow tables, so it is not hand-coded per workflow.

3. **`grantable_by_role_ids uuid[]`.** An array has no FKs, cannot be indexed cleanly for "who can grant X", and silently keeps references to retired roles. Replace it with a junction table `role_grantability (grantor_role_id, grantable_role_id)`.

4. **`role_grants` lifecycle fields.**
   - Add `revoked_at`, `revoked_by`, `revoke_reason`, a `status` (requested / active / revoked / expired), and `approved_by` + `second_approver_id` for privileged or break-glass grants.
   - Treat grants as append-only facts: revocation sets `revoked_at` once, never deletes the row. Otherwise "who had access on date D" (an access-review and incident question) depends on the audit log alone.
   - Add an exclusion constraint against duplicate overlapping active grants of the same role and scope.

5. **An access review (recertification) data model is missing.** §4.4 promises a quarterly review but has no tables. Add:
   - `access_review_campaigns (scope, period, owner, status, due_at)`;
   - `access_review_items (campaign_id, role_grant_id, reviewer_person_id, decision keep/revoke/modify, decided_at, comment)`;
   - auto-revocation on "revoke" or on no decision by the due date for privileged roles.
   This is what auditors (SOC 2 / ISO 27001 access-control controls) ask to see.

6. **The OpenFGA sync needs three things.**
   - **(a)** The outbox, with idempotent tuple writes keyed by `role_grant_id`.
   - **(b)** A **periodic full reconciliation job** that diffs `role_grants` and the expanded tuples against OpenFGA `Read`, and repairs and alerts on drift. The design claims tuples "can be rebuilt at any time", so it should run that rebuild on a schedule as a diff, not only in emergencies.
   - **(c)** Read-your-writes. Right after a grant, a check may run before the outbox has delivered. Either do critical checks against Postgres, or use OpenFGA's higher-consistency query option (not verified this session).
   Also, **revocation latency is the security-critical path.** The Valkey 60 s cache is invalidated by outbox events, but if the outbox lags, a revoked user keeps access until the TTL. Document the maximum revocation latency as an SLO (for example ≤ 60 s) and alert on outbox lag.

7. **Is OpenFGA needed for RBAC?** Plain role → permission → scope checks with tenant-hierarchy inheritance can be evaluated in Postgres or the app from the cached context (role_grants + tenant ancestors) with no second store. That removes the dual-write problem for the common case. OpenFGA then earns its place only for true relationship checks (this tutor on this course section, guardian ↔ ward, document sharing). Recommend an ADR that weighs this. If OpenFGA stays, the database remains the source of truth, which IVU already says.

8. **Custom roles.** IVU says only HQ defines roles. If franchises later need local custom roles, OpenFGA's role-as-type pattern and a `roles.owner_tenant_id` (NULL = HQ catalog) column are the standard extension. Decide now whether `roles.code UNIQUE` is global or `(owner_tenant_id, code)`.

9. **Service principals.** "Fixed list of permissions per service, in code" is good. Also record service principals in `core.service_principals`, so audit `actor_id` for services and AI agents is a real FK and access reviews include them.

### Gaps
- I did not fetch WorkOS, Auth0 Organizations, Moodle context or capability docs, or AWS IAM policy-model docs this session, so comparisons to those are not cited. Moodle's model (capabilities checked at nested contexts system > category > course > module, with role overrides per context) is conceptually similar to IVU's `inherits_down`, but this is from background knowledge only.
- OpenFGA consistency-mode and conditional-tuple (time-bound grant) details were not verified against current docs.

---

## 4. Privacy/PII handling

### Takeaway
Separating PII into `person_pii` with a per-person key is the right basis for crypto-shredding. But the design has no consent, data-subject-request or retention-schedule data model. It also lets PII leak into audit payloads, outbox events, invoices, S3 objects and the warehouse. And it uses an unkeyed "hashed identity key" that is brute-forceable for low-entropy national IDs. Pakistan's PDP Bill is still not enacted, so GDPR (EU students) is the practical design bar.

### Cited Findings
- Crypto-shredding mechanism: encrypt each subject's data with a per-subject key and destroy the key to make all copies unreadable. "Only the key needs to be removed," including in events and snapshots. — [Akka: Shred or delete?](https://doc.akka.io/libraries/akka-enhancements/1.1/gdpr/shredding.html); [Verraes](https://verraes.net/2019/05/eventsourcing-patterns-throw-away-the-key/)
- Research describes cryptographic erasure across existing backups without changing backup practice. — [NSF PAR paper](https://par.nsf.gov/servlets/purl/10380892)
- Practitioner caveats:
  - keys must be stored separately from data, but the key store itself must be backed up, and those key backups need their own erasure handling;
  - retrofitting onto data encrypted under one shared key does not work;
  - whether crypto-shredding legally equals deletion is not authoritatively settled, though the UK ICO's position for backups is to put data "beyond use".
  — [Crypto-shredding guide (nhimg.org)](https://nhimg.org/crypto-shredding-guide); [Medium: Crypto shredding and retention](https://medium.com/@brentrobinson5/crypto-shredding-how-it-can-solve-modern-data-retention-challenges-da874b01745b); [Elixir forum discussion](https://elixirforum.com/t/balancing-auditability-and-privacy-with-crypto-shredding/73125)
- ISO/IEC TS 27560:2023 (consent record information structure). It covers providing records to the individual, exchanging consent data between systems and managing the consent lifecycle. A record contains: record metadata/identifier, data subject, processing specifics (purposes, data categories, storage conditions), controller and third parties, context (notices, rights), and a **provenance trail of consent events (given, withdrawn)**. The notice is a separate artifact from the record. A **receipt** is the copy given to the data subject. — [ISO 27560 listing](https://www.iso.org/standard/80392.html); [arXiv 2405.04528 implementation paper](https://arxiv.org/html/2405.04528v1); [W3C DPV guide to 27560](https://w3c.github.io/dpv/guides/consent-27560)
- Pakistan: the Personal Data Protection Bill was approved by the federal cabinet (2022, again July 2023), but as of a May 2026 guide it **has not been enacted by Parliament**. Ministry finalisation was again delayed in 2025. — [DLA Piper Data Protection: Pakistan](https://www.dlapiperdataprotection.com/index.html?t=law&c=PK); [Tribune: Bill gets cabinet nod](https://tribune.com.pk/story/2428142/bill-on-personal-data-privacy-gets-cabinet-nod); [ARY: approval further delayed](https://arynews.tv/approval-of-personal-data-protection-bill-further-delayed/)

### Inferences (critique of IVU D7 / D17 / §2.1)

1. **PII escapes `person_pii`.** The rule "the only place personal contact data lives" is already broken or at risk in several places:
   - `audit.events.change` (see §2.6 above);
   - `platform.outbox.payload` (events like "student enrolled" will tend to carry names and emails);
   - `invoices` / `invoice_lines.description` (an invoice legally needs the bill-to name and address **as issued**, and tax law requires keeping it for years);
   - `notifications.deliveries`;
   - S3 documents (transcripts, ID scans, submissions);
   - AI prompts and outputs in S3;
   - the CDC warehouse (D16).
   Each needs an explicit rule: reference-only, per-person-key encryption (shreddable), or **legal-retention copy** with its own retention clock. The invoice bill-to snapshot is the clear case for a legal-retention copy, outside the erasure path.

2. **Unkeyed hashes are weak.** `persons.hashed_identity_key` and the global student index's hashed identity key (D18) are low-entropy inputs (national ID, DOB + name). They can be reversed by dictionary attack. Use **HMAC-SHA-256 with a KMS-protected secret** (a "pepper"), versioned (`hash_key_version`), and treat the result as personal data (pseudonymised data, not anonymous, under GDPR).

3. **Pseudonymous analytics IDs.** The warehouse should never receive `person_id` or PII. Emit a per-purpose pseudonym (`HMAC(k_analytics, person_id)`) in CDC and learning events. After erasure, rotate or delete the mapping or the person key, so analytics rows become unlinkable. This also makes OPS-11 small-cohort suppression meaningful.

4. **Crypto-shredding mechanics to specify.**
   - Per-person data keys (DEKs) are stored wrapped by a per-tenant or per-cell KMS key in `core.person_keys (person_id, key_version, wrapped_dek, status, destroyed_at)`.
   - Erasure means deleting the DEK row and recording a tombstone.
   - **Aurora automated backups and snapshots will still contain the DEK row for up to the backup retention period.** Either document "erasure completes when the last backup containing the key expires" (≤ 35 days for automated backups; manual snapshots must have a policy), or keep DEKs outside Aurora (for example a separate key store with short backup retention).
   - This needs a written statement for the DPIA, because the regulatory position is unsettled.

5. **A consent data model is missing.** `leads.consent_at` and `recordings.consent_complete` are not enough for GDPR or ISO 27560 (proof of consent, withdrawal, per purpose, per notice version, guardian consent for minors, per REG-04 and `guardian_consent_age` in country_policies). Proposed tables:
   - `privacy.purposes (code, description, legal_basis consent/contract/legal_obligation/legitimate_interest, requires_consent bool)`;
   - `privacy.notices / notice_versions (purpose set, text file_id, locale, effective_from)`;
   - `privacy.consent_events (AO)`: `person_id`, `purpose_code`, `notice_version_id`, `action` (given / withdrawn / renewed / expired), `method` (web form / paper / API), `captured_by`, `given_by_person_id` (guardian), `evidence_file_id`, `occurred_at`, `tenant_id`;
   - a current-state view of the latest event per (person, purpose);
   - a receipt record or file sent to the person.
   Recording consent and the classroom-recording consent then point to these.

6. **A data-subject-request model is missing.** Add:
   - `privacy.dsr_requests (person_id, type access/rectify/erase/restrict/port/object, received_at, due_at (GDPR: one month), identity_verified_at, status, handled_by)`;
   - `privacy.dsr_actions (request_id, system/module, action, result, completed_at)`, so each module (and S3, OpenFGA, Keycloak, warehouse, AI vector store `content_chunks` if any PII) confirms completion;
   - `privacy.legal_holds (subject or tenant, reason, until)`, which erasure must check.

7. **A retention schedule as data is missing.** Add `privacy.retention_rules (data_category, legal_basis, retention_period, trigger_event e.g. graduation/withdrawal/last_activity, action delete/anonymise/shred, country_code)`. Tag tables and columns with `data_category`. D8's partition dropping then becomes one consumer of this schedule rather than the policy itself. Academic records (transcripts, degree conferral) usually have very long or permanent retention. The data needed to verify a credential (name on the degree) must survive an erasure request under a legal-obligation or legitimate-interest basis. That carve-out must be explicit.

8. **Jurisdiction.** Pakistan's PDP Bill is not law as of 2026. The design should target GDPR-level controls (EU and UK students, plus any EU franchises), and use `compliance.country_policies` to hold per-country retention, consent-age and residency parameters. That is already partly there (`guardian_consent_age`, `residency_rule`).

### Gaps
- I did not fetch the current text of the Pakistan PDP Bill draft (data localisation for "critical personal data", breach-notification timelines), Jordan's PDPL 2023, or UAE PDPL specifics. These matter for residency and retention parameters.
- No authoritative regulator ruling was found that crypto-shredding equals erasure under GDPR Art. 17.
