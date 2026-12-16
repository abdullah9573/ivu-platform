# How large multi-tenant SaaS companies scale PostgreSQL/MySQL, applied to IVU's database design

Scope: review of `docs/architecture/02-database-design.md` (D1–D18, scaling path) and `docs/architecture/03-data-model.md` against published case studies. Sources marked **(fetched)** were read in full during this research (Dec 2026). Sources marked **(not re-fetched)** are well-known primary sources cited from prior knowledge; the claim attached to them should be spot-checked before it is quoted in a final report.

---

## 1. Sharding and tenant placement: which lessons apply to the scaling path and the two shard keys?

### Takeaway
IVU's order of steps matches what Figma, GitLab, Notion, Shopify and Slack actually did: first split by module (vertical), then by tenant or key (horizontal), with cells and pods for isolation. Two shard keys are a known and accepted pattern: Figma uses several keys grouped into "colos", and Slack moved to a different key per table. But every case study is clear that **joins, transactions, foreign keys and unique constraints only work inside one shard-key group**. IVU's current model breaks that rule in several places: FKs to `core` from every module, academic rows scoped by `delivering_tenant_id` but keyed by `student_id`, and "move a tenant out" for data that is not keyed by tenant.

### Cited Findings

**Figma (vertical partitioning, 2022–2023)**
- Before partitioning, Figma ran one large RDS Postgres. Peak CPU reached "upwards of 65%" and traffic was growing about 3x a year. Horizontal sharding was rejected at first because the managed options were not Postgres-compatible and self-hosting would cost too much to run. They chose vertical partitioning, moving groups of tables to separate databases — [Figma, How Figma scaled to multiple databases](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/) (fetched)
- Tables were chosen to move by two criteria: *impact* (a big share of the load) and *isolation* (weakly coupled to other tables). Moving tables loses "atomic transactions, foreign key validation, and joins" across them — same source
- They built **runtime validators** hooked into ActiveRecord, because static analysis could not tell which tables a Ruby query touched. The validators sent production query and transaction data (caller and tables involved) to Snowflake to find which tables were used together — same source
- The move: split PgBouncer first, then use logical replication (indexes dropped during the bulk copy), pause, revoke privileges, check the LSN, promote, and keep reverse replication for rollback. About 30 s of partial impact and about 2% of requests dropped per move. The last move, in October 2022, moved 50 tables — same source
- Lesson: "routing complexity grows multiplicatively" with more databases, so Figma added a central query-routing service — same source

**Figma (horizontal sharding, 2023–2024)**
- Figma's database stack grew almost 100x from 2020 to 2024. The first sharded table went live in September 2023 after about 9 months of work — [Figma, How Figma's databases team lived to tell the scale](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/) (fetched)
- **Several shard keys, not one:** UserID, FileID, OrgID. A "colo" is a group of tables that share one shard key and physical layout. Joins and full transactions work only inside a colo, and only when the query is limited to one shard-key value — same source
- Postgres can no longer enforce cross-shard FKs or globally unique indexes. **FKs work only on the shard key, and unique indexes are allowed only if they include the shard key** — same source
- Routing hashes the shard key, because auto-increment and Snowflake-style IDs would create hotspots. The cost is slower range scans on the shard key — same source
- Queries without a shard key are "scatter-gather" across all shards. They are expensive and limit scale. Figma used shadow planning to pick a query subset covering about 90% of queries — same source
- Logical sharding (Postgres views over the still-unsharded database, rolled out by percentage and rolled back by config) came first. Physical sharding came after. Worst-case view overhead in load tests was under 10% — same source
- Unfinished work: atomic cross-shard transactions, distributed unique indexes, **globally unique ID generation for sharded primary keys**, and automated resharding — same source

**Notion (2021 shard, 2023 re-shard)**
- Shard key: workspace ID (a UUID). 480 logical shards (each a Postgres schema, e.g. `schema001.block`) on 32 physical databases. They picked 480 because it has many factors, so the fleet can grow 32 → 40 → 48 hosts evenly — [Notion, Herding elephants: sharding Postgres at Notion](https://www.notion.com/blog/sharding-postgres-at-notion) (fetched)
- Why they sharded: autovacuum kept stalling and they feared transaction ID wraparound, which would stop all writes — same source
- They sharded every table reachable from `block` through FKs. `space_id` was not filled in the old database, so they backfilled it while writing to the shards — same source
- **Hindsight:** "combine the old primary key and the partition key into one new key". That would have removed the need to pass `space_id` all through the application — same source
- "Shard earlier": waiting until the database was under heavy strain ruled out logical replication and forced a 3-day backfill on a 96-CPU instance. They also warn that sharding too early adds maintenance work and limits product design — same source
- 2023 re-shard: 32 → 96 machines (5 schemas each instead of 15), because some shards were above 90% CPU at peak and close to their IOPS and PgBouncer connection limits. They used logical replication; skipping index builds during the copy cut sync time from 3 days to 12 hours. They split PgBouncer into groups of 24 databases and used dark reads (compare up to 5 rows, sampled) and reverse replication for rollback. Worst case seen by users: about 1 s of "saving" spinner. Smaller shards made load outliers (heavy workspaces) visible — [Notion, The Great Re-shard](https://www.notion.com/blog/the-great-re-shard) (fetched)

**Slack (workspace sharding → Vitess with per-table keys)**
- The original design put all of a workspace's data on one MySQL shard. Problems: large customers outgrew the biggest hardware, hot shards, and Enterprise Grid plus Slack Connect (channels shared across workspaces) broke the "one team = one shard" assumption. Blast radius: a shard outage was a full outage for every workspace on it — [Slack, Scaling datastores at Slack with Vitess](https://slack.engineering/scaling-datastores-at-slack-with-vitess/) (fetched)
- Vitess let Slack **choose a different shard key per table**. For example, messages are sharded by channel ID instead of workspace ID, which spreads one large customer across the fleet. Peak about 2.3M QPS, p99 11 ms. Vitess later supported data residency in six regions — same source
- They rejected sharding inside the application because app logic and storage were too tightly coupled — same source

**Shopify (pods)**
- "A pod consists of a set of shops that live on a fully isolated set of datastores". Each request or job is assigned to one pod, and "no action may reach across pods". Routing is done by "Sorting Hat" in the load balancer. Pod Mover fails a pod over to its recovery data center in about 1 minute — [Shopify Engineering, A pods architecture to allow Shopify to scale](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale) (fetched)
- Lesson: "what we gained in performance and scalability we lost in resilience" from sharding alone. Pods restored isolation — same source
- Not covered in that article: `shop_id` on every table, and shop moves between pods with Ghostferry. These are described in other Shopify posts — gap (not fetched)

**GitLab (decomposition and Cells)**
- GitLab.com split one Postgres cluster into `main` and `ci`, because writes could not be scaled with replicas. Expected gain: about 2x capacity. It took about a year and 600+ merge requests. Cutover on 2 July 2022 with up to 120 min of planned downtime — [GitLab blog, Splitting the database into main and ci](https://about.gitlab.com/blog/2022/06/02/splitting-database-into-main-and-ci/) (fetched)
- Every table is classified with an application-level `gitlab_schema` (`gitlab_main`, `gitlab_ci`, `gitlab_shared`, plus cell/organization schemas such as `gitlab_main_org` and `gitlab_main_cell_local`). `gitlab_shared` tables "require special handling", because queries must loop over every database — [GitLab docs, Multiple databases](https://docs.gitlab.com/development/database/multiple_databases/) (fetched)
- The next step, GitLab Cells, shards by organization and requires a sharding key on every cell-local table — [GitLab Cells design](https://handbook.gitlab.com/handbook/engineering/architecture/design-documents/cells/) (not re-fetched; the multiple-databases page only links to the sharding guidelines)

**GitHub (MySQL)**
- In 2021 GitHub described "schema domains" (groups of tables that may be joined and changed together), plus linters that flag queries and transactions crossing domains. They used these to move domains to separate clusters before sharding with Vitess — [GitHub blog, Partitioning GitHub's relational databases to handle scale](https://github.blog/engineering/infrastructure/partitioning-githubs-relational-databases-scale/) (not re-fetched)

**Instagram and Discord (IDs that carry shard information)**
- Instagram's 64-bit IDs combine 41 bits of milliseconds, 13 bits of logical shard ID and 10 bits of sequence, generated in PL/pgSQL on each shard — [Instagram Engineering, Sharding & IDs at Instagram](https://instagram-engineering.com/sharding-ids-at-instagram-1cf5a71e5a5c) (not re-fetched)
- Discord uses 64-bit Snowflake IDs (timestamp + worker + process + increment) — [Discord developer docs, Snowflakes](https://discord.com/developers/docs/reference#snowflakes) (not re-fetched)

**Salesforce and Atlassian**
- Salesforce's multitenant design stores all tenants in shared tables keyed by OrgID, with metadata-driven virtual schemas — [Salesforce Architects, Platform multitenant architecture](https://architect.salesforce.com/fundamentals/platform-multitenant-architecture) (not re-fetched)
- Atlassian: no primary source on its tenant-context design was found in this research (see Gaps)

### Inferences (critical, applied to IVU)
1. **Two shard keys are normal; two shard keys on the same rows are not.** Figma's colos and Slack's per-table keys show that several keys are fine *if each table belongs to exactly one key group and joins and transactions stay inside the group*. IVU's academic tables are keyed by `student_id`, yet the main franchise screens ("my franchise's students, attempts, grades") filter by `delivering_tenant_id`. After sharding by `student_id`, every franchise dashboard becomes a scatter-gather query, which is exactly what Figma calls expensive. The model should state now that franchise-scoped reads of academic data go to the warehouse or a per-tenant projection, not to the academic shards.
2. **Step 5 ("move a big tenant out") does not work for HQ-owned academic data as designed.** Academic rows are keyed by `student_id`, and `delivering_tenant_id` changes on transfer. Exporting "by `tenant_id`" would therefore miss academic history or split one student's history across silos. Notion and Shopify can move a tenant because *all* of its rows carry the tenant key and never change it. Either (a) accept that a siloed franchise still reads academic data from the HQ cell (a hybrid), or (b) define the silo export as "students whose current `delivering_tenant_id` = X, with full history", and say how cross-silo transfers work. The document needs to choose one.
3. **D4 contradicts step 3.** "FKs from any module to `core`" means no module can be moved out with "a dump and restore plus a connection-string change". After the move, the FKs to `core.persons` and `core.tenants` point to another database. GitLab handled this with loose foreign keys and a `gitlab_shared` class that needs special handling. Figma lists FK validation as one of the things lost. IVU should treat `core` as a replicated, read-only reference set (logical replication into each extracted module database) or use loose FKs to `core` from the start for the first modules planned to move out (`ai`, `learning`/`assessment`).
4. **"No FKs" is not enough. Cross-module joins and transactions must also be banned and enforced by tooling.** Figma (runtime validators), GitHub (query and transaction linters) and GitLab (`with_cross_joins_prevented` and cross-database modification errors in tests) all needed this. IVU's D4 only bans FKs. A `JOIN sis.enrollments … assessment.attempts` or a single transaction that writes to `finance` and `sis` would compile and work today and break at step 3.
5. **Shard-key placement needs hashing.** Figma hashes the key to avoid hotspots from time-ordered IDs. If IVU ever shards on `student_id` (UUIDv7), range-based placement would send all new students to the last shard. The step-6 text should say "hash of `student_id` / `tenant_id`".
6. **Notion's hindsight supports making the tenant key part of the primary key** (see section 2 and D3). It removes the need to carry `space_id` separately, and it removes the extra unique index that IVU's composite FKs need.
7. **A logical-shard layer before physical sharding is cheap to keep in mind.** Notion uses schema-per-logical-shard and Figma uses views. IVU's schema-per-module design is unrelated, so the step-6 note should not suggest that module schemas help with sharding.

### Gaps
- No primary source found on Atlassian's tenant-context and database design (TCS / per-tenant Postgres). Not covered.
- Shopify's `shop_id`-everywhere rule and its Ghostferry tenant moves were not confirmed from a fetched source in this session.
- GitLab Cells sharding-key rules and the GitHub schema-domain linter were not re-fetched. Verify the details before quoting them.

---

## 2. IDs: UUIDv7 vs bigint vs Snowflake-style

### Takeaway
UUIDv7 is a sound choice for IVU (multi-cell, tenant moves, no central sequence) and has real precedent: Buildkite moved to it in 2023. Its costs are about twice the key size of bigint, a somewhat larger index, and a creation timestamp visible inside every ID. Figma warns that time-ordered keys cause hotspots *as shard keys*, so they must be hashed for placement.

### Cited Findings
- Buildkite used integer PKs plus UUID secondary keys. In 2023 it decided "to use UUIDv7 as the primary key for all new tables". Setting the version nibble to 7 broke some customer systems that validated UUIDs and did not yet accept v7 — [Buildkite, Goodbye integers, hello UUIDs](https://buildkite.com/blog/goodbye-integers-hello-uuids) (search summary; full text not fetched)
- Size: one benchmark reports PK index sizes of 107 MB for BIGINT, 118 MB for UUIDv7 and 285 MB for UUIDv4 (setup not clearly described) — [DEV, UUID v7 vs v4 PostgreSQL benchmark](https://dev.to/iurii_rogulia/uuid-v7-vs-v4-postgresql-performance-benchmark-1d3k); a 10M-row case reports a UUIDv4 PK index of 19 GB at about 58% leaf density, against 11 GB at about 91% for UUIDv7 — [DEV, How UUID v7 primary keys cut B-tree bloat](https://dev.to/ahmet_gedik778845/how-uuid-v7-primary-keys-cut-b-tree-bloat-in-our-video-store-585n). These are practitioner benchmarks, not authoritative ones
- Ardentperf (Feb 2024) found bigint clearly smaller, while UUIDv7 insert throughput "basically matched bigint" — [ardentperf, UUID benchmark war](https://ardentperf.com/2024/02/03/uuid-benchmark-war/)
- Figma rejected auto-increment and Snowflake-style keys for shard routing because of hotspots, and hashes the key instead. Globally unique IDs for sharded PKs are still listed as unfinished work — [Figma 2024](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/) (fetched)
- Notion uses UUIDs (the workspace UUID is the shard key; random UUIDs split evenly into buckets) — [Notion 2021](https://www.notion.com/blog/sharding-postgres-at-notion) (fetched)
- Instagram and Discord embed time (and Instagram also the shard) in 64-bit IDs — [Instagram](https://instagram-engineering.com/sharding-ids-at-instagram-1cf5a71e5a5c), [Discord](https://discord.com/developers/docs/reference#snowflakes) (not re-fetched)

### Inferences
- Keep UUIDv7 (DB-1). The two rejected options are weaker for IVU: bigint clashes across cells, and Snowflake-style IDs need a worker-ID registry per cell.
- Correct D1's claim "IDs reveal no counts". They don't reveal counts, but **UUIDv7 does reveal the creation time to the millisecond**. That matters for externally visible IDs such as credentials (`verification_code` is already separate, which is good), applications and attempts. Do not expose raw IDs where the creation time is sensitive.
- The size cost adds up in the narrow, very high-row-count tables: `grade_criterion_scores`, `agent_run_citations`, `journal_lines`, `attempt_responses`. These tables don't need a surrogate `id`; a composite natural PK such as `(attempt_id, item_version_id)` (already used for `attempt_responses` in §5) is smaller and avoids one index per table. Apply the same idea to `agent_run_citations (agent_run_id, rank)` and `grade_criterion_scores (grade_revision_id, rubric_criterion_id)`.
- UUIDv7 as the partition key is a real option (section 5). It makes `PRIMARY KEY (id)` legal on partitioned tables.

### Gaps
- No company in the case studies (Figma, Notion, Shopify) published a UUIDv7 decision for core tables. Figma's and Shopify's PK types were not stated in the fetched posts.

---

## 3. Row-level security at scale

### Takeaway
RLS works in production at scale (Supabase is built on it). Performance depends on three things: policies that compare an indexed column to a value computed **once per statement**, no joins or per-row function calls inside policies, and leading indexes on the policy column. IVU's plan to set `app.tenant_ids` per transaction and compare it to a column is the right shape. It still needs the `(select …)` wrapping, an array-friendly operator, and indexes that lead with the column RLS actually filters on. For academic tables that column is `delivering_tenant_id`, not `tenant_id`.

### Cited Findings
- Supabase benchmarks: adding an index on the RLS column took a query from 171 ms to under 0.1 ms. Wrapping functions in `(select …)` took `auth.uid()=user_id` from 179 to 9, `has_role()=role` from 178,000 to 12, and `team_id = any(user_teams())` from 173,000 to 16. Rewriting a join-in-policy as `column in (select … where user = auth.uid())` took 9,000 to 20. An explicit `WHERE` filter in the query, on top of RLS, took 171 to 9. With an index on `team_id`, the wrapped array form took 2–3 ms for 10–500 teams; without it, 170–3,300 ms — [Supabase, RLS performance and best practices](https://supabase.com/docs/guides/troubleshooting/rls-performance-and-best-practices-Z5Jjwv) (fetched)
- `current_setting()` is not LEAKPROOF. A policy that calls non-leakproof functions may not be pushed into an index condition, which can lead to sequential scans — [Bytebase, Postgres RLS footguns](https://www.bytebase.com/blog/postgres-row-level-security-footguns/); [DEV, Making django-rls-tenants index-friendly](https://dev.to/dvoraj75/postgresql-rls-is-fail-closed-but-is-it-fast-making-django-rls-tenants-index-friendly-2j18)
- Wrapping the call in a subquery lets the planner evaluate it once as an InitPlan — [PlanetScale, RLS sounds great until it isn't](https://planetscale.com/blog/rls-sounds-great-until-it-isnt)
- Built-in equality operators are leakproof, so `tenant_id = <constant>` can combine with user predicates on a compound index such as `(tenant_id, status)` — [Bytebase, RLS limitations and alternatives](https://www.bytebase.com/blog/postgres-row-level-security-limitations-and-alternatives/)
- Conflicting view: ClickHouse's guide says a `current_setting` policy on an indexed tenant column adds negligible overhead — [ClickHouse, Multi-tenant SaaS Postgres architecture](https://clickhouse.com/resources/engineering/multi-tenant-saas-postgres-architecture). The difference depends on the plan; check with `EXPLAIN`
- A pgsql-bugs report shows the planner choosing a different (single-column) index under RLS than without it — [pgsql-bugs, BUG #18941](https://www.postgresql.org/message-id/2692148.1748637435%40sss.pgh.pa.us)
- Citus documents the shared-schema, tenant-column model where the distribution column must be in every primary key and unique constraint — [Citus docs, Multi-tenant applications](https://docs.citusdata.com/en/stable/use_cases/multi_tenant.html) (not re-fetched)

### Inferences
- Write the policies as `tenant_id = ANY ((select current_setting('app.tenant_ids', true))::uuid[])` so the value is computed once per statement. Add `TO app_role` so the policy is skipped for other roles. Test with `EXPLAIN (ANALYZE)` in CI on a seeded table, and fail the build if the plan is a sequential scan.
- **The hierarchy problem.** A country-level role with `inherits_down` may cover hundreds of tenants. A large `uuid[]` with `= ANY` still uses the index, but plans get worse as the array grows. For HQ roles, use a separate policy branch (for example, an `app.scope = 'hq'` flag that bypasses the tenant filter for audited HQ roles) instead of passing thousands of IDs.
- **Academic tables need their own index rule.** D12 says "every index starts with `tenant_id`", but academic tables are filtered by RLS on `delivering_tenant_id` and read by `student_id`. They need both `(delivering_tenant_id, …)` and `(student_id, …)` indexes. Write this explicitly into D12.
- Keep the policies join-free, as D2 and 03 §3.2 already intend by copying `student_id`/`delivering_tenant_id` onto rows. This matches the Supabase guidance.
- Also add the explicit `WHERE tenant_id = $1` in application queries (the Drizzle helper), not only RLS. Supabase measured this separately, and it lets the planner use the index even when the policy is not pushed down.
- pgvector + RLS: the HNSW search on `content_chunks` filtered by tenant and course is the riskiest RLS query. It needs iterative scans and a separate test (already noted in the earlier pgvector research).

### Gaps
- Nile's tenant-virtualization approach and Azure Cosmos DB for PostgreSQL RLS guidance were not fetched.
- No published production numbers were found for RLS with large `uuid[]` tenant scopes (hundreds of IDs).

---

## 4. Schema per module and no cross-module foreign keys

### Takeaway
This is a known and proven pattern: GitLab's `gitlab_schema` with loose FKs, GitHub's schema domains, Figma's table groups and Shopify's modular monolith. But every company that did it had to **enforce no cross-group joins and no cross-group transactions with tooling, not only drop FKs**, and they had to deal with "shared" tables explicitly. IVU's `core` exception is the same as GitLab's `gitlab_shared` problem.

### Cited Findings
- GitLab: joins across databases are forbidden and raise errors in tests (`with_cross_joins_prevented`). Existing cases are allowlisted. The suggested fixes are `preload` (separate queries), denormalizing a key, or `disable_joins` (with the warning that it "can introduce very poorly performing code") — [GitLab docs, Multiple databases](https://docs.gitlab.com/development/database/multiple_databases/) (fetched)
- GitLab: "Modifying more than one database in a single transaction is forbidden", with an automated check. Alternatives are removing the transaction or using async background jobs — same source
- GitLab loose foreign keys: a `DELETE` trigger on the parent writes `(table, id)` into `loose_foreign_keys_deleted_records`. A worker runs about every minute and deletes or nullifies children in batches (1,000 deletes and 500 updates by default, about 30 s per run). Caveats: orphans may be briefly visible and can cause 404/500 errors; the app must check that the parent exists on insert; delete triggers add overhead. The tracking table is itself list-partitioned — [GitLab docs, Loose foreign keys](https://docs.gitlab.com/development/database/loose_foreign_keys/) (fetched)
- Migration order for converting an FK: add the trigger, add the config, and drop the real FK in a later post-deployment migration — same source
- Figma found co-used tables with runtime validators sending table and transaction data to Snowflake — [Figma 2023](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/) (fetched)
- Shopify's modular monolith (components with enforced boundaries, Packwerk) — [Shopify Engineering, Under deconstruction: the state of Shopify's monolith](https://shopify.engineering/shopify-monolith) (not re-fetched)

### Inferences
- IVU's "nightly consistency check per module pair" is weaker than GitLab's design. It finds orphans up to 24 h late and does not clean them up. Since IVU almost never hard-deletes (D7: no deletes, status changes instead), orphans mostly come from bugs, so a nightly check may be acceptable. But write down the rule GitLab uses: **the app validates parent existence through the owning module's API on insert.**
- Add to M0 task 7: a test-time guard that fails if one SQL statement touches two module schemas (other than `core`), or if one transaction writes to two module schemas. This can be done in the Drizzle/pg client wrapper by parsing table names, or with a Postgres event/statement log check in CI.
- Rewrite D4's `core` exception. Today it says FKs to `core` are allowed. Either (a) make `core` a replicated reference set in every module database after extraction, with FKs dropped when a module moves (and say so), or (b) use loose FKs to `core` from the start in the modules most likely to move (`ai`, `assessment`, `classroom`).
- The transactional outbox (`platform.outbox`) must exist **per module database** after extraction, or the outbox write and the business write stop being atomic. Plan for an `outbox` table in each module schema now; it costs very little.

### Gaps
- No public account found of Gusto's database modularization; not covered.

---

## 5. Partitioning lessons (and conflicts in the current model)

### Takeaway
The data model has **hard errors** here: several partitioned tables are declared with `id uuid PRIMARY KEY` while partitioned by `created_at`, and other tables point FKs at partitioned tables. PostgreSQL refuses the first. The second forces the partition key into every child row and fights against "retention = drop partition". The cleanest fix is to partition by the UUIDv7 `id` itself (supported by pg_partman 5.2+), so `PRIMARY KEY (id)` is legal, and to never point FKs at partitioned tables.

### Cited Findings
- "To create a unique or primary key constraint on a partitioned table … the constraint's columns must include all of the partition key columns", because each partition's index only enforces uniqueness within that partition. Exclusion constraints must also include the partition key and compare it with equality — [PostgreSQL docs, Table partitioning](https://www.postgresql.org/docs/current/ddl-partitioning.html) (fetched)
- Pruning is driven by the partition bounds, not by indexes. The planner handles "up to a few thousand partitions fairly well" if pruning leaves only a few, and planning time and memory grow when many partitions remain — same source
- pg_partman 5.2 added time-based partitioning on UUIDv7 (and other encoded IDs) through `p_time_encoder`/`p_time_decoder`, with built-in UUIDv7 functions — [pg_partman 5.2.4 release](https://www.postgresql.org/about/news/pg_partman-524-released-2995); [pg_partman docs](https://www.pgxn.org/dist/pg_partman/doc/pg_partman.html)
- A 2025 pgsql-performance thread discusses the performance of range-partitioning by UUIDv7 on PG 18. No firm conclusion found — [pgsql-performance](https://www.postgresql.org/message-id/CAE_7N37Amq_G6bZDpv9tbxcZJNGVhSv8mt2MJgdZTqGO5Pdbnw%40mail.gmail.com)
- GitLab's own loose-FK tracking table is list-partitioned and detaches old partitions, which shows the drop-partition retention pattern in production — [GitLab docs, Loose foreign keys](https://docs.gitlab.com/development/database/loose_foreign_keys/) (fetched)

### Inferences (specific conflicts in 03-data-model.md)
1. **`audit.events`, `ai.agent_runs`, `agent_run_citations`, `assessment.autosave_history`, `notifications.deliveries`, `core.security_events`, `platform.outbox`:** the convention "`id uuid PRIMARY KEY`" plus partitioning by `created_at` is invalid. Options:
   - (a) `PRIMARY KEY (id, created_at)`. Every reference then needs both columns.
   - (b) **Partition by range on `id` (UUIDv7), using pg_partman's UUIDv7 encoder.** `PRIMARY KEY (id)` is then legal, and time pruning works when queries filter on an ID range computed from a timestamp. **Recommended.** It needs pg_partman ≥ 5.2 on the chosen Aurora version (unverified, see Gaps). Queries that filter only by `created_at` will not prune unless they are rewritten as ID-range filters. Provide a helper `uuidv7_lower_bound(ts)`.
2. **FKs into partitioned tables:**
   - `agent_run_citations.agent_run_id → agent_runs` and `escalations.agent_run_id → agent_runs`. PostgreSQL (12+) allows FKs to partitioned tables, but only to a unique key that includes the partition key, so children must carry `created_at` under option (a).
   - Dropping or detaching a referenced partition is checked against, or blocked by, the referencing rows. That conflicts with D8's "retention = drop partition in milliseconds".
   - **Recommendation:** no FKs *into* partitioned tables. `agent_run_citations` is partitioned on the same key and range as `agent_runs` (same `id` timestamp, so partitions line up and are dropped together). `escalations` stores `agent_run_id` as a plain reference, the way `grade_revisions.agent_run_id` already does.
3. **Unique constraints on partitioned tables:**
   - `notifications.deliveries.idempotency_key` cannot be globally unique if the table is partitioned by time. Either include the partition key (uniqueness then holds only within a month, which is acceptable if retries happen within minutes), or keep dedupe in `platform.idempotency_keys`.
   - `audit.events` needs `UNIQUE (stream_id, seq)` for the hash chain. This is legal only with the partition key included. Because a stream is one tenant per day and partitions are monthly, a stream never spans two partitions, so `UNIQUE (stream_id, seq, <partition col>)` is still correct. Write this down.
4. **Exclusion constraints (D6) are on non-partitioned tables** (`memberships`, `territory_rights`, `bookings`), so they are fine. Note in D8 that any future partitioning of those tables breaks the btree_gist exclusion constraints, unless the partition key is compared with equality.
5. **Indexes on partitioned tables:** `CREATE INDEX CONCURRENTLY` is not supported on a partitioned parent. The pattern is: create the index concurrently on each partition, then `CREATE INDEX … ON ONLY parent`, then `ALTER INDEX … ATTACH PARTITION`. D13's rule "indexes are built CONCURRENTLY" needs this exception, and Squawk rules need to allow it. (PostgreSQL `CREATE INDEX` reference; not re-fetched in this session.)
6. **`journal_lines` partitioned by year "later if needed" (03 §4):** do not plan to partition a ledger later. It has a deferred balance trigger and FKs from `journal_entries`, and it is small (about 5M rows a year). Keep it unpartitioned and use balance snapshots, as §5 already suggests.
7. **Daily partitions for `platform.outbox`:** 365+ partitions a year is fine only if old ones are dropped quickly (days). With pg_partman `retention`, keep `premake` small. Plan to monitor the partition count.

### Gaps
- I could not confirm which pg_partman version Aurora PostgreSQL ships (17.x/18.x), or whether 5.2+ (UUIDv7 encoder) is available. This must be checked in Phase 0. Fallback: write the encoder function ourselves; it is a few lines of SQL.
- The exact FK rules when detaching or dropping a referenced partition were not fetched from the `ALTER TABLE` docs. Verify them before writing the final rule.

---

## 6. Connection pooling with RLS and session variables

### Takeaway
AWS documents that RDS Proxy **does not pin on `SET LOCAL`**, but it lists `SET` and `set_config` among the PostgreSQL pinning causes. IVU's D14 plans `set_config(…, true)`. Switch to `SET LOCAL` (with careful literal quoting, because `SET` cannot take bind parameters), or prove in Phase 0 that `set_config(…, true)` does not pin. PgBouncer transaction mode handles transaction-local settings safely, and it supports protocol-level prepared statements through `max_prepared_statements`.

### Cited Findings
- AWS: "RDS Proxy does not pin connections when you use SET LOCAL". For PostgreSQL, setting or resetting parameters, including `SET` and `set_config`, are listed as pinning causes — [AWS docs, Avoiding pinning an RDS Proxy (Aurora)](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-proxy-pinning.html); [AWS Database Blog, Improve RDS Proxy multiplexing for PostgreSQL, part 1](https://aws.amazon.com/blogs/database/improve-rds-proxy-multiplexing-for-postgresql-part-1-common-causes/) (search summary of both)
- Whether `set_config(name, value, true)` (the transaction-local form) pins is not stated explicitly. A re:Post question asks about it, with no clear answer found — [re:Post](https://repost.aws/questions/QUvaoRXaFRSS-hxzyAGM2C3A/rds-proxy-postgres-does-set-local-inside-a-transaction-cause-connection-pinning)
- PgBouncer: `max_prepared_statements` (default 200 in current docs; a non-zero value enables tracking) lets protocol-level named prepared statements work in transaction mode by re-preparing them on whichever server connection is used. SQL-level `PREPARE/EXECUTE/DEALLOCATE` are passed through unchanged. Known problem: "cached plan must not change result type" after DDL; run `RECONNECT` after migrations. In transaction mode "clients must not use any session-based features" — [PgBouncer config docs](https://www.pgbouncer.org/config.html) (fetched)
- Figma and Notion both run PgBouncer in front of Postgres and split PgBouncer into groups to limit blast radius and connection counts — [Figma 2023](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/), [Notion 2023](https://www.notion.com/blog/the-great-re-shard) (fetched)

### Inferences
- Change D14's wording from "`set_config('app.tenant_ids', …, true)`" to "transaction-local tenant context: `SET LOCAL app.tenant_ids = '<validated literal>'`, or `set_config(…, true)` if Phase 0 proves it does not pin." `SET LOCAL` cannot use `$1`, so the value must be built only from validated UUIDs (regex-checked) and quoted with `quote_literal`. A `SECURITY DEFINER` helper `app.set_tenant_context(uuid[])` that calls `set_config` is cleaner. Its pinning behavior must be tested the same way.
- Add a second Phase 0 test: **a leak test after a rolled-back transaction and after an error mid-transaction**, so the setting never survives onto a pooled connection. Transaction-local settings are reset on commit or rollback, but test it through the actual proxy.
- With PgBouncer, enable `max_prepared_statements` (node-postgres named statements via Drizzle), and add `RECONNECT` (or a pool restart) to the migration runbook to avoid "cached plan must not change result type".
- Keep the writer and reader pools separate (D15), and size them per module so a later module extraction is a pool change.

### Gaps
- No primary source confirms whether `set_config(…, true)` pins RDS Proxy. Testing is the only way to settle it.
- PgBouncer version history (`max_prepared_statements` arrived in 1.21, 2023) is from memory; the config page does not state the version.

---

## 7. Zero-downtime migrations at scale

### Takeaway
IVU's D13 (expand/contract, `lock_timeout`, concurrent indexes, Squawk, backfills outside migrations) matches the practice of Stripe, Braintree, GitLab and GoCardless. The missing pieces are: GitLab's split between regular and post-deployment migrations, short lock budgets, the partitioned-table index exception, FK creation as `NOT VALID` then `VALIDATE`, and a pooler reconnect after DDL.

### Cited Findings
- Braintree runs schema migrations while serving traffic. Its guidance: hold exclusive locks for at most about 2 seconds; rollbacks do not revert the schema; add columns and then backfill separately. Its `pg_ha_migrations` gem enforces safe DDL. Braintree runs dozens of clusters with 100+ TB — [Braintree, PostgreSQL at scale: database schema changes without downtime](https://medium.com/braintree-product-technology/postgresql-at-scale-database-schema-changes-without-downtime-20d3749ed680); [braintree/pg_ha_migrations](https://github.com/braintree/pg_ha_migrations) (search summary)
- GoCardless: set `lock_timeout` so that "it's better to abort a deploy than take your application down" — [GoCardless, Zero-downtime Postgres migrations: the hard parts](https://gocardless.com/blog/zero-downtime-postgres-migrations-the-hard-parts/)
- Stripe's four-step online migration: dual write → change reads → change writes → remove old data — [Stripe, Online migrations at scale](https://stripe.com/blog/online-migrations) (not re-fetched)
- GitLab rehearsed its main/ci split repeatedly with dry runs and rollback tests, and kept improving the change template from what it learned — [GitLab blog 2022](https://about.gitlab.com/blog/2022/06/02/splitting-database-into-main-and-ci/) (fetched); GitLab's migration style guide separates regular migrations, post-deployment migrations and batched background migrations — [GitLab migration style guide](https://docs.gitlab.com/development/migration_style_guide/) (not re-fetched)
- Figma and Notion both used logical replication with indexes dropped during the copy, LSN checks, and reverse replication for rollback when moving data — [Figma 2023](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/), [Notion 2023](https://www.notion.com/blog/the-great-re-shard) (fetched)

### Inferences
- Add to D13:
  - migrations split into *pre-deploy* (additive) and *post-deploy* (removals, `VALIDATE CONSTRAINT`, FK drops);
  - new FKs and CHECKs added as `NOT VALID`, then `VALIDATE` in a separate step;
  - `lock_timeout` of about 2–5 s with automatic retry;
  - the partitioned-index procedure from section 5;
  - a pooler reconnect after DDL that changes result types.
- For steps 3–5 (module out, new cell, tenant out), write the runbook now based on Figma and Notion: logical replication, index build after the copy, dark reads, LSN check, pause in the pooler, reverse replication. Aurora supports logical replication. Practise it once in staging during M1, not when the trigger fires (Notion's "shard earlier" lesson applies to *practising the move*, not to sharding early).

### Gaps
- Squawk's current rule list was not fetched. Confirm it supports allowlisting the `ON ONLY` plus `ATTACH PARTITION` index pattern.
