# Data and Messaging Stack Options for IVU (database, jobs/workflows, events, vector, full-text search), as of December 2026

Research date: 2026-12-16. About 17 search and fetch calls. Primary sources (AWS docs, Temporal docs, pgvector CHANGELOG, Cockroach Labs, Qdrant docs, BullMQ docs) are preferred. Third-party pricing figures are marked as such. Items labeled "background knowledge, not re-verified" in Inferences come from prior knowledge and were not checked in this session.

## Database: Aurora PostgreSQL vs RDS vs Aurora DSQL vs Serverless v2 vs MySQL, MongoDB, CockroachDB, Spanner/AlloyDB, YugabyteDB

### Takeaway
Aurora PostgreSQL (provisioned or Serverless v2) is still the best fit. It has full PostgreSQL RLS, pgvector, triggers for the outbox, and Global Database for DR. Aurora DSQL is not a fit for the core ledger and grades database today: it has **no row-level security**, a **3,000-row limit per transaction**, Repeatable Read isolation only, and optimistic concurrency that needs retry logic. CockroachDB's 2024 license change removed its free self-hosted Core edition.

### Cited Findings
- **Aurora DSQL GA:** Aurora DSQL became generally available on 2025-05-27 — [AWS What's New](https://aws.amazon.com/about-aws/whats-new/2025/05/amazon-aurora-dsql-generally-available)
- **DSQL has no RLS:** The AWS "Supported subsets of SQL commands" page says Aurora DSQL "does not currently support row-level security" — [AWS DSQL docs](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-supported-sql-subsets.html). A hands-on test on 2026-01-18 got an "unsupported" error on `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` — [Classmethod (Japanese)](https://dev.classmethod.jp/articles/dsql-rls-unsupport/). No AWS announcement adding RLS was found up to December 2026.
- **Other DSQL limits (current docs):**
  - isolation is fixed at Repeatable Read
  - DDL and DML must run in separate transactions, with only 1 DDL statement per transaction
  - a transaction can modify at most 3,000 rows, across all DML
  - connections time out after 1 hour
  - one database (`postgres`) per cluster, `C` collation only, and no temporary tables
  - optimistic concurrency control: conflicts return serialization errors, so the app needs idempotent retry logic
  - triggers are not supported ("implement event-driven logic in your application layer")
  - PL/pgSQL functions and procedures are now supported

  Source: [AWS DSQL migration/compatibility docs](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-unsupported-features.html)
- **DSQL foreign keys:** DSQL added foreign key constraints in August 2026 — [AWS What's New 2026/08](https://aws.amazon.com/about-aws/whats-new/2026/08/aurora-dsql-foreign-key-constraints/); [InfoQ 2026-09](https://infoq.com/news/2026/09/aurora-dsql-foreign-keys). Cascading actions count toward the 3,000-row limit, and AWS advises NO ACTION/RESTRICT where the number of child rows is unbounded — [AWS Database Blog](https://aws.amazon.com/blogs/database/working-with-foreign-key-constraints-in-aurora-dsql/)
- **DSQL CDC:** Change data capture for DSQL reportedly went GA in August 2026 (from search-result summaries of the DSQL release notes; not opened directly) — [DSQL release notes](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/release-notes.html)
- **Aurora Global Database DR:** RTO "in the order of minutes" and RPO "typically measured in seconds". Managed switchover requires the same major and minor engine versions in both Regions — [AWS Aurora Global DB DR docs](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database-disaster-recovery.html)
- **Faster switchover:** Since May 2025, cross-Region switchover for Aurora PostgreSQL typically completes in under 30 seconds. Minimum versions listed: 16.8, 15.12, 14.17, 13.20 — [AWS What's New 2025/05](https://aws.amazon.com/about-aws/whats-new/2025/05/amazon-aurora-cross-region-global-database-switchover-time-under-30-seconds)
- **RPO parameter:** `rds.global_db_rpo` is off by default and can enforce a maximum lag. Major version upgrades are blocked while it is on — [AWS Knowledge Center](https://aws.amazon.com/premiumsupport/knowledge-center/aurora-postgresql-global-major-version/)
- **CockroachDB license (2024):**
  - Cockroach Labs ended the free self-hosted Core edition on 2024-11-18 and moved to a single Enterprise license
  - Enterprise is free for organizations with combined annual revenue (parent and affiliates included) under $10M; government entities do not qualify
  - free and trial clusters must send telemetry and cannot opt out, with a 7-day grace period before throttling
  - ephemeral clusters (7 days or less) are exempt

  Sources: [Cockroach Labs enterprise license update](https://www.cockroachlabs.com/enterprise-license-update/); [Cockroach Labs licensing FAQ](https://www.cockroachlabs.com/docs/dev/licensing-faqs); [TechCrunch 2024-08-15](https://techcrunch.com/2024/08/15/cockroach-labs-shakes-up-its-licensing-to-force-bigger-companies-to-pay)
- **pgvector on AWS:** Aurora PostgreSQL added pgvector 0.8.0 in April 2025; RDS for PostgreSQL added it in November 2024 — [AWS What's New (Aurora)](https://aws.amazon.com/about-aws/whats-new/2025/04/pgvector-0-8-0-aurora-postgresql); [AWS What's New (RDS)](https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-rds-for-postgresql-pgvector-080)

### Inferences
- **DSQL and IVU's model:** DSQL's missing RLS, missing triggers and 3,000-row cap conflict directly with IVU's design: tenant isolation enforced in the database, a trigger-based or same-transaction outbox, and batch grade releases or settlement runs that can touch thousands of rows. DSQL could later serve a narrow, high-availability, low-contention workload. It should not be the system of record now.
- **Aurora vs RDS PostgreSQL (background knowledge, not re-verified):**
  - RDS Multi-AZ is cheaper at steady load.
  - Aurora adds faster failover, up to 15 low-lag replicas, Global Database for cross-Region DR, I/O-Optimized pricing for I/O-heavy workloads, and Serverless v2 autoscaling in ACU steps (it can now scale to 0 ACU).
  - IVU's RPO ≤ 15 min and RTO ≤ 4 h targets are met by either: RDS point-in-time restore plus cross-Region snapshot or backup replication, or Aurora Global Database. RDS is a valid cost-saving choice at launch.
- **Data residency:** Separate regional Aurora clusters per jurisdiction ("cell per region") fit Aurora/RDS better than a single global distributed database. Spanner, CockroachDB and YugabyteDB offer row-level geo-partitioning, but each adds a new vendor or license and gives up some PostgreSQL feature parity.
- **Other databases (background knowledge, not re-verified):**
  - MySQL has no native row-level security. MongoDB has no RLS either and weaker multi-document ledger semantics, which makes database-enforced tenant isolation harder.
  - AlloyDB and Spanner would mean leaving AWS.
  - YugabyteDB is Apache-2.0 and PostgreSQL-compatible, including RLS, but is self-managed or uses its own managed service.

### Gaps
- No current Aurora vs RDS price comparison was fetched (ACU-hour price, I/O-Optimized premium, minimum ACU).
- The latest Aurora PostgreSQL major version (17 or 18) and the pgvector version that ships with it were not confirmed. pgvector 1.0.0 (2026-12-08) is almost certainly not on Aurora yet.
- Not researched: Spanner, AlloyDB, YugabyteDB and MongoDB specifics, and DB-Engines rankings.

## Queues and workflows: BullMQ vs SQS, Temporal, Inngest, Trigger.dev, pg-boss, Graphile Worker

### Takeaway
BullMQ on Valkey is a sound choice for short background jobs. Long approval workflows (admissions, onboarding, moderation, settlements) can start as database state machines. Temporal Cloud's 2026 pricing (Developer plan: no base fee, $50 per million Actions; Business plan: $500/month minimum) is affordable at IVU's likely volumes. A durable engine pays off once workflows have many timers or escalations, need compensation logic, or need versioning across deploys.

### Cited Findings
- **Temporal Cloud pricing (page updated 2026-12-15):**
  - Developer plan: no base fee, a plan charge of 10% of usage, and $50 per million Actions
  - Business plan: the greater of $500/month or 10% of usage, including 2.5M Actions, 2.5 GB Active storage and 100 GB Retained storage
  - volume tiers drop from $50 to $25 per million Actions (100M–200M a month)
  - Active storage $0.042/GB-hour; Retained storage $0.00105/GB-hour (up to 90 days)
  - multi-region replicated namespaces are billed at 2x Actions and storage
  - Developer accounts get $5 of usage credit each month

  Source: [Temporal Cloud pricing docs](https://docs.temporal.io/cloud/pricing); [temporal.io/pricing](https://temporal.io/pricing)
- **Temporal billing detail:** SDK timers, such as a TypeScript `condition` with a timeout, and heartbeats count as billable Actions — [Temporal pricing docs](https://docs.temporal.io/cloud/pricing)
- **Conflicting third-party pricing:** A third-party guide claims a $200/month "Starter" tier in 2026. This conflicts with the official page and is treated as unreliable — [automationatlas.io](https://automationatlas.io/guides/temporal-cloud-pricing-changes-2026/)
- **Licenses:**
  - Temporal server: MIT
  - Inngest server: SSPL 1.0, with each release converting to Apache 2.0 after 3 years per one source
  - Trigger.dev: Apache 2.0, and fully self-hostable

  Third-party comparisons; verify on the repos — [Upstash 2026 comparison](https://upstash.com/blog/durable-workflow-engines-compared-every-major-option-in-2026); [automationatlas Trigger.dev vs Inngest](https://automationatlas.io/guides/trigger-dev-vs-inngest-2026-comparison/)
- **Inngest and Trigger.dev pricing:** Third-party figures conflict (Inngest free tier: 50K steps vs 50K executions; Pro: $50 vs $99). Treat them as indicative only — [automationatlas Inngest vs Temporal](https://automationatlas.io/guides/inngest-vs-temporal-2026-comparison/)
- **BullMQ:** BullMQ uses Redis or compatible servers such as Valkey and Dragonfly, and keeps a list of vendors it tests regularly — [BullMQ connections guide](https://docs.bullmq.io/guide/connections); [BullMQ Redis compatibility](https://docs.bullmq.io/guide/redis-tm-compatibility/). The current API docs (v6.0.10) mention adapters for ioredis, node-redis and Valkey GLIDE (`@valkey/valkey-glide`) — [BullMQ API docs](https://docs.bullmq.io/api/)

### Inferences
- **Signs a durable engine is worth it:** IVU will likely need one in phase 2 if any of these hold:
  - workflows with more than 3 steps that wait days or weeks for humans
  - SLA timers and escalations
  - multi-party compensation, such as a settlement reversal
  - a need to change workflow code while instances are still running

  Before that, explicit Postgres state-machine tables plus BullMQ delayed jobs (or pg-boss/Graphile Worker) are cheaper and keep state in the same ACID store as grades and the ledger.
- **Rough Temporal cost:** 1M Actions a month costs about $50 plus a 10% plan charge on the Developer plan, or $500/month on Business. This is small next to engineering time. The real cost is learning the programming model (determinism, versioning).
- **Postgres-based queues (background knowledge, not re-verified):** pg-boss and Graphile Worker are MIT-licensed, Postgres-backed queues. Their main benefit is enqueueing in the same transaction as the business write, which removes the need for a separate outbox relay for jobs. At 10k concurrent learners, job throughput is moderate and well within Postgres-queue limits if you size for it.
- **SQS (background knowledge):** SQS is fully managed and needs no Redis, but it has no native job scheduling, priorities or rate limiting like BullMQ. It is good for cross-service fan-out, but weaker as an app-level job framework.

### Gaps
- The Temporal TypeScript SDK's current version and maturity were not checked.
- Official Inngest and Trigger.dev pricing pages were not fetched.
- Current pg-boss and Graphile Worker versions were not verified.

## Redis licensing vs Valkey, ElastiCache offering, BullMQ compatibility

### Takeaway
Redis 8 (2025) added AGPLv3 alongside RSALv2 and SSPLv1. Valkey stays BSD-3. ElastiCache offers Valkey at lower prices (33% less on Serverless, 20% less on node-based clusters) and supports in-place migration from Redis OSS. BullMQ officially lists Valkey as compatible. Choose ElastiCache for Valkey.

### Cited Findings
- **Redis 8 license:** Redis 8 is tri-licensed under RSALv2, SSPLv1 and OSI-approved AGPLv3 — [Redis blog: AGPLv3](https://redis.io/blog/agplv3/); [InfoQ 2025-05](https://www.infoq.com/news/2025/05/redis-agpl-license); [The Register 2025-05-01](https://www.theregister.com/2025/05/01/redis_returns_to_open_source/)
- **Date conflict:** The AWS comparison page says Redis 8.0 has been AGPLv3 "since March 2025", while press coverage dates the announcement to May 1, 2025 — [AWS ElastiCache Redis vs Valkey](https://aws.amazon.com/elasticache/redis/)
- **AWS position:** AWS describes Valkey as a fork of Redis OSS 7.2, "the last fully open source version". It says many organizations find AGPL's copyleft unworkable — [AWS ElastiCache Redis vs Valkey](https://aws.amazon.com/elasticache/redis/)
- **Valkey license and features:** Valkey is BSD-3-Clause. Redis 8 bundles JSON, vector sets and Redis Query Engine into core under AGPL, which Valkey does not fully match — [Redis "what is Valkey"](https://redis.io/blog/what-is-valkey/); [InfoQ](https://www.infoq.com/news/2025/05/redis-agpl-license)
- **ElastiCache for Valkey:**
  - launched October 2024
  - Serverless priced 33% lower, with a 100 MB minimum storage (90% lower)
  - node-based clusters priced 20% lower than other engines
  - in-place upgrade from Redis OSS, and existing Redis OSS reservations still apply

  Sources: [AWS What's New 2024/10](https://aws.amazon.com/about-aws/whats-new/2024/10/amazon-elasticache-valkey); [ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/); [AWS Database Blog](https://aws.amazon.com/blogs/database/get-started-with-amazon-elasticache-for-valkey/)
- **BullMQ and Valkey:** BullMQ docs describe Valkey as fully compatible — [BullMQ connections](https://docs.bullmq.io/guide/connections). BullMQ has had Dragonfly-specific caveats (multi-core request handling), and its Dragonfly page asks for specific configuration — [BullMQ Dragonfly page](https://docs.bullmq.io/guide/redis-tm-compatibility/dragonfly); [BullMQ news 2023-10-10](https://bullmq.io/news/101023/dragonfly-compatibility)

### Inferences
- **License risk:** Because IVU consumes a managed service and does not redistribute Redis, the AGPL vs BSD question is low-risk either way. Valkey on ElastiCache is still cheaper and avoids any copyleft review.
- **BullMQ settings (background knowledge):** BullMQ needs `maxmemory-policy noeviction`. ElastiCache Serverless has historically had caveats for BullMQ (cluster-mode hash tags; eviction behavior), so a node-based Valkey cluster with noeviction is the safer default. Verify before committing.

### Gaps
- Which Valkey versions ElastiCache currently supports (8.1/9.x) and whether it offers Redis 8 at all were not confirmed.
- Official BullMQ guidance on ElastiCache Serverless was not fetched.

## Events: SNS/SQS vs EventBridge vs Kafka (MSK, MSK Serverless) vs NATS

### Takeaway
The transactional outbox feeding SNS+SQS, or EventBridge, fits IVU's event volume. EventBridge costs more per event but adds content-based routing, archive/replay and schema discovery. Kafka (MSK Serverless starts at about $550/month for the cluster alone) is justified only for high-throughput streams, long retention, or replay and stream-processing needs. Domain events such as EnrollmentCreated do not meet that bar.

### Cited Findings
- **EventBridge price:** Custom events cost about $1.00 per million, billed in 64 KB chunks, with no charge for rule matches. An older AWS FAQ snippet lists $0.10 per million, which is likely a different event class or outdated, so check before relying on it — [EventBridge pricing](https://aws.amazon.com/eventbridge/pricing); [CloudZero](https://www.cloudzero.com/blog/aws-eventbridge/)
- **SNS and SQS price:** SNS publishes cost about $0.50 per million (HTTP/S deliveries $0.60 per million). SQS costs about $0.40 per million requests — [tech-insider 2026 comparison (third-party)](https://tech-insider.org/sns-vs-sqs-vs-eventbridge-2026/)
- **AWS decision guide:** SQS is pull-based queuing, SNS is push pub/sub, and EventBridge is rule-based event routing. Combining them is common — [AWS decision guide](https://docs.aws.amazon.com/decision-guides/latest/sns-or-sqs-or-eventbridge/sns-or-sqs-or-eventbridge.html)
- **MSK Serverless (us-east-1):**
  - $0.75 per cluster-hour (about $547.50/month)
  - $0.0015 per partition-hour (about $1.10 per partition per month)
  - $0.10/GB in, $0.05/GB out, and $0.10/GB-month storage

  Rates are from third-party pages matching the AWS example as of 2026-05-20 — [cloudburn.io](https://cloudburn.io/blog/amazon-msk-pricing); [AutoMQ](https://www.automq.com/blog/aws-msk-pricing-provisioned-serverless-express); [AWS MSK pricing](https://aws.amazon.com/msk/pricing/)

### Inferences
- **Event volume:** At 10k concurrent learners, IVU's domain event rate is likely tens of events per second at peak, which costs a few dollars a month on SNS/SQS or EventBridge. Kafka's fixed cost of about $550/month or more, plus its operating complexity, is not justified until there is clickstream/xAPI analytics ingestion, log-style replay for many consumers, or stream processing.
- **EventBridge vs SNS/SQS:** EventBridge suits franchise or regional fan-out and partner integrations (archive/replay, cross-account buses). SNS FIFO plus SQS FIFO suits strict per-entity ordering, such as per-student grade events.
- **NATS (background knowledge, not re-verified):** NATS/JetStream is Apache-2.0 and fast, but there is no first-party AWS managed service, so it means self-hosting or Synadia Cloud. That is a poor fit for a small team on AWS.

### Gaps
- EventBridge pricing was not reconciled against the official page.
- NATS and Synadia Cloud pricing were not researched.
- EventBridge Pipes for outbox CDC was not checked.

## Vector search: pgvector vs OpenSearch, Pinecone, Qdrant, Weaviate, Turbopuffer; multi-tenant filtering

### Takeaway
pgvector reached **1.0.0 on 2026-12-08**, with HNSW iterative index scans on by default. That fixes the classic "filter after ANN returns too few rows" problem behind per-tenant filtering. Keeping vectors in Aurora with RLS gives database-enforced tenant filtering before retrieval reaches the model. That is a strong argument for pgvector at IVU's scale (likely under 10–50M chunks). External vector DBs enforce tenancy through namespaces or filters that the application must always apply.

### Cited Findings
- **pgvector releases:**
  - 1.0.0 (2026-12-08): HNSW iterative index scans enabled by default, a new default for IVFFlat probes, async I/O, vacuum progress for indexes, and Postgres 13/14 support dropped
  - 0.8.4 to 0.8.7 (June–October 2026): bug fixes

  Source: [pgvector CHANGELOG](https://github.com/pgvector/pgvector/blob/master/CHANGELOG.md)
- **pgvector 0.8.0 (October/November 2024):**
  - added iterative index scans (`hnsw.iterative_scan` = off / strict_order / relaxed_order), capped by `hnsw.max_scan_tuples` (default 20,000)
  - improved planner costing, so the planner can choose B-tree indexes for selective filters
  - before 0.8.0, with `ef_search`=40 and a filter matching 10% of rows, a query returned about 4 results on average

  Sources: [PostgreSQL.org news](https://www.postgresql.org/about/news/pgvector-0.8.0-released-2952/); [Nile blog](https://www.thenile.dev/blog/pgvector-080); [AWS Database Blog on pgvector 0.8.0 with Aurora](https://aws.amazon.com/blogs/database/supercharging-vector-search-performance-and-relevance-with-pgvector-0-8-0-on-amazon-aurora-postgresql)
- **Qdrant multitenancy:**
  - recommends one collection with a `tenant_id` keyword payload index flagged `is_tenant: true` (since v1.11), which co-locates each tenant's data
  - every query, update and delete must include the tenant filter; the index does not enforce isolation by itself
  - tiered multitenancy (v1.16) keeps small tenants on a shared fallback shard and moves large tenants to dedicated shards

  Sources: [Qdrant multitenancy docs](https://qdrant.tech/documentation/manage-data/multitenancy/); [Qdrant 1.16 blog](https://qdrant.tech/blog/qdrant-1.16.x/); [OneUptime 2026-08-28](https://oneuptime.com/blog/post/2026-08-28-qdrant-one-collection-per-tenant-or-payload-partitioning/view)
- **Qdrant scoring caveat:** In shared collections, IDF statistics are shared across tenants, which affects sparse/BM25-style scoring — [Qdrant multitenancy docs](https://qdrant.tech/documentation/manage-data/multitenancy/)
- **Turbopuffer:**
  - usage-based billing (storage, writes, queries) with a monthly minimum; the Launch minimum reportedly dropped from $64 to $16 in June 2026
  - namespaces are the tenancy unit; cold namespaces are cheap
  - namespace pinning bills in GB-hours, and its minimum rose to 128 GB in August 2026

  Third-party; verify — [turbopuffer pricing](https://turbopuffer.com/pricing); [usagepricing.com](https://usagepricing.com/blueprint/activity/turbopuffer-2026-08-26-packaging); [sacra](https://sacra.com/c/turbopuffer)
- **Pinecone namespaces:** One source reports caps of 10K namespaces on Standard and 100K on Enterprise (vendor comparison; verify) — [morphllm](https://www.morphllm.com/comparisons/turbopuffer-vs-pinecone)

### Inferences
- **Recommended tenant filtering:** Keep `tenant_id` on every chunk row, protected by RLS. Use HNSW with iterative scans (default in 1.0). For large tenants, add partial indexes or list partitions by tenant. This gives filtering enforced in the database before results leave it, which is the strongest guarantee for "filtered per tenant before reaching the model".
- **Residency:** pgvector inherits Aurora's per-region deployment.
- **When to move to an external store:** Consider OpenSearch (k-NN plus BM25 hybrid in one engine), Qdrant or Turbopuffer if the corpus exceeds roughly 50–100M vectors, if vector load starts hurting OLTP latency, or if hybrid search at scale is needed. Tenant filters must then be enforced in a retrieval service layer, and each new store needs its own regional deployment for residency.

### Gaps
- No independent 2026 benchmark of pgvector 1.0 filtered recall or latency was found.
- Not researched: Weaviate multi-tenancy, OpenSearch k-NN filtering, and current Pinecone pricing.

## Full-text search: PostgreSQL FTS vs OpenSearch vs Typesense/Meilisearch (license, multilingual/RTL)

### Takeaway
Starting with PostgreSQL FTS and moving to OpenSearch later is reasonable. Meilisearch Community Edition is MIT, with only sharding behind BUSL Enterprise. Typesense is GPL-3, with sharding and replication in a BUSL Enterprise edition. Claims about Arabic and RTL quality come only from vendors, so test with real Arabic and Urdu course content.

### Cited Findings
- **Meilisearch license:** Community Edition is MIT. Enterprise Edition is BUSL-1.1 or commercial and not allowed in production without an agreement. Sharding is the only Enterprise-only feature — [Meilisearch GitHub](https://github.com/meilisearch/meilisearch); [Meilisearch Enterprise Edition docs](https://meilisearch.com/docs/resources/self_hosting/enterprise_edition); [Meilisearch enterprise license blog](https://www.meilisearch.com/blog/enterprise-license)
- **Typesense license:** Typesense is GPL-3.0. Production sharding and replication require its Enterprise Edition (BUSL source-available) or Cloud — [Typesense vs Meilisearch (Typesense)](https://typesense.org/typesense-vs-meilisearch/); [Meilisearch comparison](https://meilisearch.com/docs/resources/comparisons/typesense)
- **Tokenization (vendor claim):** Meilisearch says it has optimized tokenization for Chinese, Japanese, Korean, Thai, Hebrew, Arabic and others. It claims Typesense relies on Unicode-based tokenization — [Meilisearch comparison](https://meilisearch.com/docs/resources/comparisons/typesense)
- **GPL caveat:** GPL-3 can conflict with proprietary distribution (third-party) — [DEV 2026](https://dev.to/pickuma/typesense-vs-meilisearch-in-2026-self-hosted-search-compared-5em3)

### Inferences
- **Postgres FTS (background knowledge, not re-verified):** Postgres FTS ships an Arabic snowball stemmer but has no Urdu or Persian stemmer. Ranking is basic (ts_rank, no BM25 natively). Extensions such as pg_search/ParadeDB (BM25) are not available on Aurora/RDS.
- **OpenSearch (background knowledge):** Amazon OpenSearch has analyzers for Arabic, Persian and others, plus ICU, and hybrid lexical-vector search. It is the natural AWS upgrade path.
- **Typesense and RTL:** RTL is mainly a front-end rendering concern. Search quality depends on normalization (diacritics, alef/yaa variants) and stemming, which should be checked with real content.
- **Tenancy:** Any external search engine needs tenant-filter enforcement in the API layer (for example, Meilisearch tenant tokens), which loses database-level RLS guarantees.

### Gaps
- No independent Arabic or Urdu search-quality benchmark was found.
- Not researched: OpenSearch Serverless pricing and minimum OCUs, and current Typesense and Meilisearch versions.
