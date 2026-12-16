# Expert radars and trend reports (2025–2026): verdicts on the IVU stack

Method note: Thoughtworks verdicts below were checked against the original Radar PDFs for Vol 32 (Apr 2025), Vol 33 (Nov 2025), Vol 34 (Apr 2026) and Vol 35 (Nov 2026). The PDFs were downloaded and searched for every term in the brief. Individual blip pages on thoughtworks.com were also checked. In Vol 34 Thoughtworks renamed the "Hold" ring to "Caution". "Not on radar" means the term does not appear in any of the four 2025–2026 volumes. That is a real signal, but Thoughtworks says older blips fade when they don't move, so an absent blip is not a negative verdict.

PDF URLs:
- Vol 32: https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/04/tr_technology_radar_vol_32_en.pdf
- Vol 33: https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/11/tr_technology_radar_vol_33_en.pdf
- Vol 34: https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf
- Vol 35: https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/11/tr_technology_radar_vol_35_en.pdf

## Q1. Thoughtworks Technology Radar Vol 32–35: verdicts for our choices and alternatives

### Takeaway
Thoughtworks clearly endorses several of IVU's choices:
- OpenTelemetry: Adopt
- OpenFGA: Trial (Nov 2026)
- LiteLLM-style AI gateway: Trial, called "a sensible default"
- pgvector: Trial
- React: Adopt
- Fastify: Adopt (an HTTP adapter NestJS can use)

Drizzle is only Assess (Nov 2025), while Prisma is Trial (Apr 2025). NestJS, Keycloak, SpiceDB, Valkey, ECS Fargate, BullMQ, transactional outbox and modular monolith do not appear on any 2025–2026 radar. The only direct warning relevant to IVU is "Node overload" (Hold, Apr 2025).

### Cited Findings

**Summary table** (rings verified in the PDFs)

| Item | Ring | Date / Volume | Notes |
|---|---|---|---|
| OpenTelemetry | **Adopt** | Apr 2025, Vol 32 | "quickly becoming the industry standard for observability… de-facto choice for telemetry transport" |
| OpenFGA | **Trial** | Nov 2026, Vol 35 (new blip) | Used in production for ReBAC, with a sidecar for low latency |
| LiteLLM (AI gateway) | Assess Apr 2024 → **Trial** Oct 2024, Nov 2025, Apr 2026, Nov 2026 | Vol 33–35 | Moved to Platforms in Nov 2026; kept at Trial over CVEs |
| agentgateway (LLM/MCP/A2A gateway) | **Assess** | Nov 2026, Vol 35 | Suggested as a companion to LiteLLM for MCP/A2A traffic |
| pgvector | Assess (Sep 2023) → **Trial** | Oct 2024, Vol 31 (older; not re-blipped 2025–26) | Meets common vector needs without a separate store |
| VectorChord (pgvector successor-compatible ext.) | **Assess** | Apr 2025, Vol 32 | — |
| pg_mooncake (columnar in Postgres) | **Assess** | Apr 2025, Vol 32 | Removes the need for a separate columnar store |
| Supabase | **Assess** | Apr 2025, Vol 32 | Recommended for prototyping/MVP |
| CloudNativePG | **Assess** | Nov 2025, Vol 33 | Postgres on Kubernetes |
| Prisma ORM | **Trial** | Apr 2025, Vol 32 | "Our experience with Prisma ORM is positive" |
| Drizzle | **Assess** | Nov 2025, Vol 33 | Lightweight, SQL-like, serverless-friendly |
| React JS | **Adopt** (re-blipped) | Apr 2026, Vol 34 | Default since 2016; re-blipped for React Compiler and React 19 Actions |
| Next.js | Trial | Apr 2021 (old; no 2025–26 blip) | — |
| TanStack Start (Next.js alternative) | **Assess** | Apr 2026, Vol 34 | Positioned as more explicit and predictable than Next.js |
| Modern.js (micro-frontends via Module Federation) | **Trial** | Apr 2026, Vol 34 | Next.js lacks official Module Federation support |
| Module Federation (micro-frontends) | **Trial** | Apr 2025, Vol 32 | — |
| Fastify | **Adopt** | Nov 2025, Vol 33 | NestJS can run on a Fastify adapter |
| pnpm | **Adopt** | Nov 2025, Vol 33 | — |
| Turborepo | **Trial** | Apr 2025, Vol 32 | Compared with Nx |
| Vercel AI SDK | **Assess** | Nov 2025, Vol 33 | — |
| LangGraph | Trial Apr 2025 → **Adopt** Nov 2025 → **Trial** Apr 2026 | Vol 32–34 | Moved out of Adopt: "no longer the default choice" |
| Mastra (TS agent framework) | **Assess** | Apr 2026, Vol 34 | — |
| Temporal | **Trial** | Nov 2026, Vol 35 | — |
| Restate | Assess Apr 2025 / Nov 2025 → **Trial** Nov 2026 | — | — |
| Pipecat vs LiveKit Agents | Pipecat **Assess** | Apr 2026, Vol 34 | LiveKit Agents is described favourably as the more integrated production path |
| OpenTofu | **Assess** | Apr 2024 (older; not on 2025–26 radars) | "use cautiously" |
| Terraform | Adopt | Apr 2019 (old) | — |
| Kubernetes | Adopt | May 2018 (old; still cited as "related" in Vol 35) | — |
| Node overload | **Hold** | Apr 2025, Vol 32 | — |
| Ignoring durability in agent workflows | **Caution** | Apr 2026, Vol 34 | — |
| AI-accelerated shadow IT | Hold/Caution | Apr 2025 through Nov 2026 | — |
| NestJS, Keycloak, SpiceDB, Valkey, BullMQ, transactional outbox, modular monolith, micro-frontend anarchy, Nx, ECS Fargate, LiveKit (as own blip), RSC | **Not on any 2025–2026 radar** | — | Checked in all four PDFs |

**OpenTelemetry**
- Adopt, Apr 2025: "OpenTelemetry is quickly becoming the industry standard for observability… Adopted by vendors like Datadog, New Relic and Grafana, OTLP enables organizations to build flexible, vendor-agnostic observability stacks… solidifying its position as the de-facto choice for telemetry transport." — [Radar Vol 32 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/04/tr_technology_radar_vol_32_en.pdf)

**OpenFGA**
- Trial, published Nov 4, 2026. Thoughtworks calls it an "open-source, fine-grained authorization system inspired by Google's Zanzibar". It supports resource-specific and hierarchical permissions that RBAC cannot express. It centralizes authorization logic, which helps maintainability, consistency, testing and auditing. Thoughtworks has "successfully used OpenFGA in production for sophisticated relationship-based access control", deployed with a sidecar for low-latency checks. It is "a strong choice when standard RBAC becomes insufficient." — [Thoughtworks blip: OpenFGA](https://www.thoughtworks.com/radar/languages-and-frameworks/openfga); [Vol 35 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/11/tr_technology_radar_vol_35_en.pdf)

**LiteLLM and LLM gateways**
- Nov 2025 (Trial): "Our teams have been using LiteLLM as an AI gateway to standardize, secure and gain visibility into enterprise-wide AI usage." — [Vol 33 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/11/tr_technology_radar_vol_33_en.pdf)
- Apr 2026 (Trial): "Our teams are increasingly adopting LiteLLM as a sensible default for AI-powered applications." The gateway gives one place for request tracing, access control, API key management and edge guardrails (content filtering, redaction). There are two caveats:
  - Provider-specific features need provider-specific parameters, "reintroducing the coupling the gateway is meant to eliminate".
  - `drop_params` silently discards unsupported parameters.

  — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)
- Nov 2026 (Trial): moved from Languages & Frameworks to Platforms because it is now infrastructure. It stays at Trial rather than Adopt mainly for security: more than 25 CVEs were reported in 2026, so patch promptly. The proxy core is being rewritten in Rust. Thoughtworks suggests pairing it with agentgateway (Assess) to govern MCP and agent-to-agent traffic. — [Thoughtworks blip: LiteLLM](https://www.thoughtworks.com/radar/platforms/litellm)

**Postgres family and "Postgres for everything"**
- pgvector moved from Assess (Sep 2023) to Trial (Oct 2024). Reasons given:
  - Production use is growing, especially on managed cloud PostgreSQL.
  - It "meets common vector search needs without a separate vector store".
  - It inherits ACID and point-in-time recovery, though it lacks some advanced features of dedicated vector databases.

  The blip is not repeated in 2025–26. — [Thoughtworks blip: pgvector](https://www.thoughtworks.com/radar/tools/pgvector)
- Vol 32 (Apr 2025) placed several Postgres-extension blips in Assess, reflecting the "do more inside Postgres" theme:
  - pg_mooncake: "removes the need to add dedicated columnar store technologies into your stack"
  - VectorChord: a pgvector-compatible successor extension
  - Supabase: built on Postgres

  — [Vol 32 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/04/tr_technology_radar_vol_32_en.pdf)
- I found no explicit "Postgres for everything" blip in Vol 32–35. — [Vol 32–35 PDFs, searched]

**TypeScript ORM: Prisma vs Drizzle**
- Prisma ORM: Trial, Apr 2, 2025. "Our experience with Prisma ORM is positive; we find it not only better aligns with the general TypeScript development landscape" and fits a functional style, with type-safe access and automated migrations. — [Thoughtworks blip: Prisma ORM](https://www.thoughtworks.com/radar/languages-and-frameworks/prisma-orm)
- Drizzle: Assess, Nov 5, 2025. Thoughtworks calls it a "lightweight TypeScript ORM" that gives "both a simple SQL-like API and a more traditional ORM-style query interface", supports database-first and code-first approaches, and suits serverless (small bundle, prepared statements). "Its simplicity and serverless support make Drizzle an appealing choice." — [Thoughtworks blip: Drizzle](https://www.thoughtworks.com/radar/languages-and-frameworks/drizzle)

**Frontend: React, Next.js, React Server Components, micro-frontends**
- React JS: Adopt, re-blipped Apr 2026. "React has been our default choice for JavaScript UI development since 2016." It was re-blipped because the React Compiler went stable (React 19) and React 19 Actions arrived. — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)
- Next.js: the last ring is Trial (Apr 2021). There is no new Next.js blip in 2025–26. — [Thoughtworks blip: Next.js](https://www.thoughtworks.com/radar/languages-and-frameworks/next-js)
- TanStack Start: Assess, Apr 2026. "Compared to Next.js, which has more opinionated defaults that can lead to unexpected behavior if teams are unfamiliar with its inner workings, TanStack Start is more explicit and predictable." — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)
- Modern.js: Trial, Apr 2026, for Module Federation micro-frontends. Thoughtworks notes that "nextjs-mf is heading toward end-of-life… With Next.js lacking official Module Federation support", and that the Module Federation team now recommends Modern.js. Module Federation itself was Trial in Apr 2025. — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf); [Vol 32 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/04/tr_technology_radar_vol_32_en.pdf)
- No React Server Components blip appears in Vol 32–35. — [Vol 32–35 PDFs, searched]

**Backend: Node, NestJS, Fastify, monorepo tools**
- Node overload: Hold, Apr 2025. "while we understand that some teams prefer a single-language stack — despite the trade-offs — we continue to advocate for polyglot programming… Node.js was never well-suited to compute-heavy workloads… with the rise of data-heavy workloads, we're seeing teams struggle with these as well." — [Vol 32 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/04/tr_technology_radar_vol_32_en.pdf)
- Fastify: Adopt, Nov 2025. "no significant downsides… over alternatives such as Express.js, while also gaining measurable performance improvements." pnpm was also Adopt in Nov 2025. — [Vol 33 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/11/tr_technology_radar_vol_33_en.pdf)
- Turborepo: Trial, Apr 2025. "quite simple to set up and performs well". Unlike Nx, it allows multiple dependency versions through per-project package.json files. — [Vol 32 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/04/tr_technology_radar_vol_32_en.pdf)

**AI application frameworks**
- Vercel AI SDK: Assess, Nov 2025. "For teams already working within the TypeScript and Next.js ecosystem, Vercel AI SDK provides a fast, seamless way to build AI applications." — [Vol 33 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2025/11/tr_technology_radar_vol_33_en.pdf)
- LangGraph went Trial (Apr 2025), then Adopt (Nov 2025), then back to Trial (Apr 2026). The reason: its global-shared-state graph model "is not always the best approach… we no longer see it as the default choice for building every agentic system." Simpler agents in the style of Pydantic AI, with graphs added later, are often leaner. — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)
- Mastra: Assess, Apr 2026. — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)

**Durable execution and workflows**
- Temporal: Trial, Nov 2026. It provides "workflows with retries, intermediate state persistence, configurable timeouts, human-in-the-loop checkpoints, resumability". Thoughtworks found compelling use in internal developer platforms and AI infrastructure control planes. Restate also moved to Trial in Nov 2026. — [Vol 35 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/11/tr_technology_radar_vol_35_en.pdf)
- "Ignoring durability in agent workflows" is Caution (Apr 2026). "Teams should start with native durable execution support in their agent framework and reach for standalone platforms as workflows become more critical or complex." — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)

**Real-time media (LiveKit)**
- Pipecat: Assess, Apr 2026. "Compared to LiveKit Agents, Pipecat offers greater framework flexibility but a less integrated production path, especially for self-hosted deployment, transport reliability and low-latency turn handling at scale." This implicitly favours LiveKit for production; there is no separate LiveKit blip. — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)

**Infrastructure as code (OpenTofu)**
- OpenTofu: Assess, Apr 3, 2024. It is the Linux Foundation fork created after Terraform's licence change. Thoughtworks raised concerns about how closely it will track Terraform and about long-term backer support, and advised "use it cautiously". It has not been re-blipped since. — [Thoughtworks blip: OpenTofu](https://www.thoughtworks.com/radar/tools/opentofu)
- Vol 34 (Apr 2026) mentions OpenTofu only in the CDK Terrain blip (Assess), which "has added OpenTofu support as a first-class target". — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)

**Kubernetes and containers**
- Kubernetes: Adopt since May 2018. Vol 35 (Nov 2026) describes Kubernetes as a key foundation for "AI factories" and lists K8s-centric blips: KServe (Trial), vCluster (Trial), Talos Linux (Trial), KAITO (Assess) and llm-d (Assess). — [Thoughtworks Radar (Vol 35)](https://www.thoughtworks.com/radar)
- I found no blip on ECS/Fargate or "serverless containers vs Kubernetes". — [Vol 32–35 PDFs, searched]

**Other items**
- Vol 33 (Nov 2025) has 114 blips, about two-thirds of them AI-related. — [Thoughtworks blog: eleven things TR33 not related to AI](https://www.thoughtworks.com/insights/blog/technology-strategy/eleven-things-technology-radar-33-not-related-AI)
- Vol 34 (Apr 2026) put Zero trust architecture and Passkeys in Adopt (Techniques). — [Vol 34 PDF](https://www.thoughtworks.com/content/dam/thoughtworks/documents/radar/2026/04/tr_technology_radar_vol_34_en.pdf)

### Inferences
- Postgres + pgvector, OpenTelemetry, React, an AI gateway and OpenFGA all match Thoughtworks' current positive verdicts. OpenFGA (Trial, Nov 2026) is the freshest endorsement and lines up directly with IVU's Zanzibar-style choice.
- Drizzle over Prisma goes slightly against Thoughtworks' rings: Prisma is Trial and Drizzle is Assess. Both are dated, though: Prisma Apr 2025, Drizzle Nov 2025. Thoughtworks' Drizzle rationale (SQL-like API, database-first) fits teams writing RLS-heavy SQL, so this reads as "newer and less proven at Thoughtworks", not as a warning.
- An in-house LLM gateway competes with LiteLLM, which Thoughtworks calls a "sensible default". Thoughtworks' own caveats (CVE volume, `drop_params` silently losing capabilities, provider coupling) are reasonable arguments for a thin in-house gateway. A team could also wrap or fork LiteLLM rather than build from zero.
- The "Node overload" Hold is the main expert caution against an all-TypeScript stack, especially for compute- and data-heavy workloads. That supports keeping heavy ML or data work in Python services, or on managed services, behind the gateway.
- Next.js has no fresh endorsement. Thoughtworks' 2026 signals (TanStack Start Assess, plus remarks about Next.js's opinionated defaults and missing Module Federation support) are mild cautions. React itself remains firmly Adopt.
- On the agent side, Thoughtworks' 2026 view is to prefer simple agents plus durable execution, and not to default to LangGraph. Temporal is Trial if workflow durability becomes critical.

### Gaps
- NestJS, Keycloak, SpiceDB, Valkey, BullMQ, transactional outbox, modular monolith, Nx, micro-frontend anarchy, React Server Components and ECS Fargate are absent from all of Vol 32–35. I found no 2025–26 Thoughtworks verdict on them. Older blips (for example Keycloak or micro-frontend anarchy from before 2025) were not checked because the brief limited scope to 2025–26.
- The full ring history for OpenFGA before Nov 2026 is not shown on the blip page. It appears as a new blip in Vol 35.
- The Valkey blip URL redirected to the Platforms quadrant listing, which suggests no Valkey blip exists.

## Q2. InfoQ trends reports 2025–2026: modular monolith vs microservices, cell-based architecture, AI gateways

### Takeaway
InfoQ's Architecture & Design Trends 2025 (Apr 28, 2025) focuses on AI: LLMs moved to late majority, agentic AI is at innovators, RAG is early adopter. The article does not address the modular monolith vs microservices debate or AI gateways. InfoQ podcast and secondary summaries say cell-based architecture was added as an innovator trend for resilience, but I could not confirm that in the article text I fetched.

### Cited Findings
- The InfoQ Software Architecture and Design Trends Report 2025 was published April 28, 2025. Placements:
  - LLMs "jumped from early adopter to late majority"
  - AI-assisted development: early majority
  - RAG and socio-technical architecture: early adopter
  - Agentic AI, small language models, green software and privacy engineering: innovators

  — [InfoQ Architecture Trends 2025](https://www.infoq.com/articles/architecture-trends-2025/)
- The same report says agentic workflows "can follow some of the patterns of microservices, with each agent having clearly defined boundaries", and that "there is a sizable gap for companies to trust nondeterministic software to make important decisions." — [InfoQ Architecture Trends 2025](https://www.infoq.com/articles/architecture-trends-2025/)
- The fetched report does not discuss modular monoliths or AI gateways. — [InfoQ Architecture Trends 2025](https://www.infoq.com/articles/architecture-trends-2025/)
- The InfoQ 2025 trends podcast covered "the increasing adoption of cell-based architecture for resilience". A secondary summary says cell-based architecture was a new innovator-category entry. — [InfoQ podcast: Architecture Trends 2025](https://www.infoq.com/podcasts/infoq-architecture-trends-2025); [InfoQ cell-based architecture topic](https://www.infoq.com/cell-based-architecture/articles)
- An InfoQ companion piece cautions that organizations "must ensure that the cell-based architecture is the right fit for them and that the migration will not cause more problems than it solves." — [InfoQ cell-based architecture topic](https://www.infoq.com/cell-based-architecture/articles)

### Inferences
- In 2025, mainstream architecture-trend coverage stopped treating microservices as an assumed default and moved its attention to AI. Cell-based architecture is still an innovator-stage resilience pattern for very large or very high-availability workloads. For a single-region modular monolith it is a "later, if needed" option, not a day-one requirement.

### Gaps
- I did not retrieve the InfoQ Architecture & Design Trends 2026 report (expected around Apr–May 2026), the InfoQ JavaScript/Web Trends 2025–26 report, or the AI/ML trends 2025–26 report. Their verdicts on modular monoliths and AI gateways are unknown.
- I could not verify the exact graph placement of cell-based architecture in the 2025 report from the primary article text.

## Q3. CNCF Annual Survey 2025: Kubernetes, OpenTelemetry, platform engineering

### Takeaway
The CNCF Annual Cloud Native Survey (published Jan 20, 2026; 628 respondents surveyed Sep 2025) reports that 82% of container users run Kubernetes in production, up from 66% in 2023, and calls Kubernetes the "de facto operating system for AI". OpenTelemetry is the second-highest-velocity CNCF project.

### Cited Findings
- 82% of container users run Kubernetes in production, up from 66% in 2023. — [CNCF announcement, Jan 20, 2026](https://www.cncf.io/announcements/2026/01/20/kubernetes-established-as-the-de-facto-operating-system-for-ai-as-production-use-hits-82-in-2025/)
- The data came from 628 respondents, collected in September 2025. — [CNCF Annual Survey 2025 report page](https://www.cncf.io/reports/the-cncf-annual-survey-2025/); [Full PDF](https://www.linuxfoundation.org/hubfs/Research%20Reports/CNCF_Annual_Survey_Report_1.15.26.pdf)
- 66% of organizations use Kubernetes to host generative AI workloads. The CNCF blog also stresses that organizational culture remains "the decisive factor". — [CNCF blog, Jan 20, 2026](https://www.cncf.io/blog/2026/01/20/kubernetes-fuels-ai-growth-organizational-culture-remains-the-decisive-factor/)
- OpenTelemetry is the second-highest-velocity CNCF project, with more than 24,000 contributors. A secondary source claims 50% production usage of OpenTelemetry; I could not confirm that figure in CNCF primary material. — [CNCF announcement](https://www.cncf.io/announcements/2026/01/20/kubernetes-established-as-the-de-facto-operating-system-for-ai-as-production-use-hits-82-in-2025/); 50% figure only in [Libertify summary (secondary)](https://www.libertify.com/interactive-library/cncf-kubernetes-ai-cloud-native-survey-2025/)
- A separate CNCF/SlashData survey (Nov 11, 2025) puts the cloud-native developer population at 15.6M. — [CNCF announcement, Nov 11, 2025](https://www.cncf.io/announcements/2025/11/11/cncf-and-slashdata-survey-finds-cloud-native-ecosystem-surges-to-15-6m-developers/)

### Inferences
- Kubernetes is the industry majority choice, and choosing ECS Fargate puts IVU outside the CNCF-survey mainstream. However, the survey population (container users who answer CNCF surveys) is skewed toward Kubernetes. The 82% figure does not mean Kubernetes is better for a small or mid-size TypeScript team on AWS. The Kubernetes momentum is concentrated in AI and GPU serving, which IVU largely delegates to model APIs and its gateway.
- Using OpenTelemetry keeps IVU portable if it later moves to Kubernetes.

### Gaps
- I did not retrieve platform-engineering-specific statistics or the exact OpenTelemetry production-use percentage from the full CNCF PDF. No 2026 CNCF annual survey (covering 2026) was found as of Dec 2026.

## Q4. Senior-engineer voices and engineering posts: Postgres for everything, modular monolith first, boring technology, RLS multi-tenancy, Zanzibar adoption

### Takeaway
The best-documented senior-practitioner evidence supports two of IVU's directions:
- Modular monolith first (Shopify), with the Prime Video case widely cited, though it covers only one service.
- A pooled Postgres model with RLS for multi-tenancy (AWS explicitly says RLS is "required" in the pool model).

Zanzibar-style authorization has a strong lineage at large companies (Airbnb Himeji, Carta AuthZ), and both built in-house systems with dedicated teams. That supports buying or adopting OpenFGA rather than building one.

### Cited Findings
- **Shopify:** chose to evolve into a modular monolith, "keep all of the code in one codebase, but ensure that boundaries were defined and respected between different components". The goal was more modularity without more deployment units. — [Shopify Engineering: Deconstructing the Monolith](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)
- **Shopify follow-up:** "We generally stand by the original ideas as described in Deconstructing the Monolith, but almost all of the details have changed." — [Shopify Engineering: Under Deconstruction, the State of Shopify's Monolith](https://shopify.engineering/shopify-monolith)
- **AWS on RLS (database blog):** the post "Multi-tenant data isolation with PostgreSQL Row Level Security" frames silo, bridge and pool models and warns that "the table owner bypasses RLS policies unless the table is altered with FORCE ROW LEVEL SECURITY." — [AWS Database Blog](https://aws.amazon.com/blogs/database/multi-tenant-data-isolation-with-postgresql-row-level-security)
- **AWS on RLS (Prescriptive Guidance):** "Row-level security (RLS) is required to maintain tenant data isolation in a pooled model with PostgreSQL." — [AWS Prescriptive Guidance: RLS recommendations](https://docs.aws.amazon.com/prescriptive-guidance/latest/saas-multitenant-managed-postgresql/rls.html); [Pool model](https://docs.aws.amazon.com/prescriptive-guidance/latest/saas-multitenant-managed-postgresql/pool.html)
- **AWS on RLS (Data API post):** "When using row-level security in multi-tenant applications, consideration must be given to a proper connection management strategy." This matters for pooled connections that set `app.tenant_id` per transaction. — [AWS Database Blog: Enforce RLS with RDS Data API](https://aws.amazon.com/blogs/database/enforce-row-level-security-with-the-rds-data-api)
- **AWS on RLS for vector search:** AWS guidance applies RLS to multi-tenant vector search on Aurora PostgreSQL, including with Bedrock Knowledge Bases. That matches IVU's pgvector + RLS design. — [AWS: Multi-tenant vector search with Aurora PostgreSQL and Bedrock KB](https://aws.amazon.com/blogs/database/multi-tenant-vector-search-with-amazon-aurora-postgresql-and-amazon-bedrock-knowledge-bases); [Self-managed multi-tenant vector search](https://aws.amazon.com/blogs/database/self-managed-multi-tenant-vector-search-with-amazon-aurora-postgresql)
- **Airbnb Himeji:** a centralized, Zanzibar-based authorization system called from the data layer, storing tuples of the form `entity # relation @ principal`. — [Airbnb Engineering: Himeji](https://medium.com/airbnb-engineering/himeji-a-scalable-centralized-system-for-authorization-at-airbnb-341664924574); [InfoQ coverage, May 2021](https://www.infoq.com/news/2021/05/airbnb-himeji)
- **Carta AuthZ:** Carta rebuilt permissions on Zanzibar concepts, with requirements to be "scalable, fast, and generic enough for any new product needs" (2021, older). — [Building Carta: AuthZ](https://medium.com/building-carta/authz-cartas-highly-scalable-permissions-system-782a7f2c840f)
- **Oso on the cost of building Zanzibar in-house:** an Oso post (a vendor source) reports that Himeji took more than a year of work by a dedicated team. — [Oso: Zanzibar](https://www.osohq.com/post/zanzibar)

### Inferences
- "Modular monolith first, extract later" is the dominant senior-practitioner position in public engineering writing. Shopify is the canonical example, and IVU's choice matches it.
- RLS in a pooled Postgres is AWS's own recommended mechanism for the pool model. The well-known pitfalls (owner bypass, connection-pool tenant context) are documented and should become ADR checklist items.
- Airbnb and Carta show Zanzibar-style authorization is the established pattern for complex relationship-based permissions. Their multi-year in-house builds support adopting OpenFGA (now Thoughtworks Trial) rather than building authorization yourself.

### Gaps
- Prime Video case: only secondary LinkedIn summaries were found. They claim the monitoring service moved from Step Functions/Lambda microservices to a single process with about 90% cost savings. The original 2023 Prime Video Tech post was not retrieved, so it is unverified, and the case covers a single service, not a whole platform.
- In this session I did not retrieve primary sources for "Choose Boring Technology" (Dan McKinley), 2024–26 "Postgres for everything" essays, the original Prime Video Tech blog post (2023), or Supabase, Nile and Citus multi-tenancy guidance. They are not cited here; a writer must not attribute specific quotes to them without verification.
- I did not research SpiceDB vs OpenFGA adoption comparisons (Authzed customer list, 2025–26).

## Q5. AWS SaaS Lens / Well-Architected: tenant isolation (silo/pool/bridge) and cell-based architecture

### Takeaway
AWS's current SaaS guidance names three tenancy patterns: silo (dedicated resources), pool (shared) and bridge (a mix per component). It stresses that tenant isolation is separate from, and additional to, authentication and authorization. AWS's cell-based architecture whitepaper (Sep 2023) and Reliability Pillar REL10-BP03 recommend cells (bulkheads) for limiting the scope of failures in workloads with very high resilience needs.

### Cited Findings
- **Silo model:** tenants get dedicated resources, but still share identity, onboarding and operations. — [AWS SaaS Lens: Silo, Pool, and Bridge Models](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)
- **Pool model:** "the more classic notion of multi-tenancy where tenants rely on shared, scalable infrastructure to achieve economies of scale, manageability, agility." — [AWS SaaS Lens: Silo, Pool, and Bridge Models](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)
- **Bridge model:** a mix in which the regulatory profile or noisy-neighbour risk can push some services to silo while others stay pooled. — [AWS SaaS Lens: Silo, Pool, and Bridge Models](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)
- **Isolation vs authorization:** "a user could be authenticated and authorized, and still access the resources of another tenant… Tenant isolation focuses exclusively on using tenant context to limit access to resources." The SaaS Architecture Fundamentals whitepaper page is now marked "for historical reference only". — [AWS SaaS Architecture Fundamentals: Tenant isolation](https://docs.aws.amazon.com/whitepapers/latest/saas-architecture-fundamentals/tenant-isolation.html)
- **Cell-based architecture whitepaper:** "Reducing the Scope of Impact with Cell-Based Architecture" (Sep 20, 2023). A cell is a complete, independent instance of the workload. Capacity grows by adding cells, and cells can be zonal, regional or global. — [AWS whitepaper](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/reducing-scope-of-impact-with-cell-based-architecture.html); [What is a cell-based architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/what-is-a-cell-based-architecture.html)
- **Reliability Pillar:** REL10-BP03 says "Use bulkhead architectures to limit scope of impact". — [AWS Well-Architected REL10-BP03](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel_fault_isolation_use_bulkhead.html)
- **AWS Solutions guidance for cells:** deploy updates to a canary cell first, and automate cell creation with Step Functions and CloudFormation. — [Guidance for Cell-Based Architecture on AWS](https://aws.amazon.com/solutions/guidance/cell-based-architecture-on-aws)

### Inferences
- IVU's design matches AWS's bridge model: a pooled Postgres with RLS by default, with silo options (a dedicated database or schema) for large or regulated university tenants. AWS's distinction between isolation and authorization maps cleanly onto IVU's split:
  - RLS (tenant isolation)
  - Keycloak (authentication)
  - OpenFGA (authorization)
- A modular monolith deployed as several identical stacks, each serving a subset of tenants, would be AWS's "cell" pattern. That gives a migration path to cells without microservices.

### Gaps
- I did not confirm whether the SaaS Lens was revised in 2025–26. The "Architecture Fundamentals" whitepaper is marked historical, and I did not identify its replacement. I also did not retrieve the AWS Builders' Library articles on shuffle-sharding and cells.
