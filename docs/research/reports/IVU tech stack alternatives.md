# Keep IVU's stack, harden its edges

**Research date:** 16 December 2026 · **Evaluates:** `docs/architecture/01-tech-stack-and-architecture.md` v1.0 (approved 14 Dec 2026, ADR-001 to ADR-008) · **Audience:** founder and engineering team

The approved stack is still the right one for IVU in late 2026. That stack is TypeScript end to end: NestJS, Next.js, PostgreSQL with row-level security on AWS, Keycloak with OpenFGA, an in-house AI gateway in front of Amazon Bedrock, and LiveKit with Mux. None of the six research tracks found an alternative that beats a core choice for a TypeScript team building a multi-tenant franchise university. Several things did change in 2026, though, and they call for smaller fixes. Off-the-shelf AI gateways had serious security incidents: LiteLLM had exploited CVEs that went into the US government's known-exploited list, and Portkey was bought by Palo Alto Networks. Our choice to build our own gateway now looks stronger. Two of our tools have new owners: OpenAI is buying promptfoo, and Figma owns Payload. Drizzle ORM is midway through a breaking 1.0 release. AWS App Runner is closed to new customers. Terraform and OpenTofu have split. The biggest open risk is geography, not software. **No hyperscaler has a region in Pakistan. AWS's Saudi region is still only "announced". No platform today can keep a frontier Claude model inside a single country.** So data residency can be promised per geography (for example "EU" or "India"), not per country, unless we pin a specific in-region model. Below we recommend 14 changes. Most are cheap, reversible edits to the approved document. The most important ones are: name Valkey and OpenTofu explicitly, target the Drizzle 1.0 API, add a second Claude path inside AWS, write down Next.js security rules, and plan for Pakistan and Saudi residency before the first franchise contract is signed.

---

## One-page summary

Verdicts: **Keep** = no change needed. **Keep with caveat** = keep the choice but add a rule, a check or a pin. **Change** = the approved document should be edited.

| Layer | Our choice | Main alternatives | Why not them (one line) | Verdict |
|---|---|---|---|---|
| Language and compiler | TypeScript, pinned to **~6.0.3** | TypeScript 7.0.2 (Go-native) | typescript-eslint 8.76.0 supports only TS <6.1; TS 7.0 has no programmatic API yet | Keep with caveat |
| Backend framework | **NestJS 12** (ESM, Fastify adapter) | Fastify, Hono 5, Express 5, AdonisJS 7, Encore.ts, Spring Boot 4, .NET 10 | Others lack built-in modules, DI and guards, or would force a new language | Keep |
| ORM | **Drizzle** | Prisma 7/8, Kysely, TypeORM 1.x, MikroORM 7 | Prisma is mid-rewrite and fights per-transaction RLS; Kysely has no migration tool; others are weaker fits | Keep with caveat (target 1.0 API) |
| Validation | **Zod** → OpenAPI | class-validator | NestJS 12 now accepts Standard Schema (Zod) in route decorators | Keep |
| Monorepo | **pnpm 12 + Turborepo 2.11** | Nx 24, plain pnpm | Nx is heavier than we need; plain pnpm has no task cache | Keep |
| Web frontend | **Next.js 16.5** | React Router v7/v8, TanStack Start, Vite SPA, Astro | Smaller ecosystems or a second toolchain; Next.js lock-in is now much smaller | Keep with caveat (security rules) |
| UI kit and grid | **MUI v9 + MUI X** | shadcn/ui (Base UI, Radix, React Aria), Mantine 9, Ant Design, AG Grid, TanStack Table | Others need us to assemble a design system or buy a separate grid | Keep with caveat (RTL spike, licence) |
| Website CMS | **Payload 3.9x** | Strapi, Directus 12, Sanity, Contentful | Approvals cost Enterprise money (Strapi), non-OSI licence (Directus), or SaaS-only (Sanity, Contentful) | Keep with caveat |
| Mobile | **PWA first, then Expo** | Flutter, PWA only | Flutter needs Dart and shares no code; PWA alone is weak on iOS | Keep |
| Main database | **Aurora PostgreSQL** | RDS PostgreSQL, Aurora DSQL, CockroachDB, MySQL, MongoDB | DSQL has no RLS and no triggers; CockroachDB dropped its free edition; others lack RLS | Keep (choose the newest major) |
| Jobs | **BullMQ** | SQS only, pg-boss, Graphile Worker | SQS lacks scheduling and rate limits; Postgres queues are a fine option but not needed now | Keep |
| Long workflows | **State machines in Postgres** | Temporal Cloud, Inngest, Trigger.dev | Not needed until workflows wait weeks on humans with timers | Keep (with a trigger to revisit) |
| Cache / queue store | Redis (ElastiCache / Valkey) | Redis 8, Dragonfly | Redis 8 is AGPL or source-available; Valkey is BSD and 20–33% cheaper on ElastiCache | **Change** (name Valkey explicitly) |
| Domain events | **Outbox → SNS/SQS** | EventBridge, MSK (Kafka), NATS | Kafka costs about $550/month minimum with no need; NATS has no AWS managed service | Keep |
| Vector search | **pgvector** | OpenSearch, Pinecone, Qdrant, Turbopuffer | External stores lose database-enforced tenant filtering | Keep |
| Full-text search | **Postgres FTS, later OpenSearch** | Meilisearch, Typesense | Fine later; they lose RLS, and Typesense is GPL-3 | Keep |
| Identity | **Keycloak 26.x** | Auth0, Cognito, WorkOS, Zitadel, Clerk, FusionAuth, Ory, Better Auth | Per-user pricing at student scale, AGPL, or we own the security work | Keep with caveat (change the fallback) |
| Authorization | **OpenFGA + RLS** | SpiceDB, Cerbos, Amazon Verified Permissions, Permit.io, Oso | Cerbos and Cedar do not store relationships; Oso open source is deprecated | Keep |
| Cloud | **AWS** | Azure, Google Cloud, Oracle | Broadest footprint for our markets; but no Pakistan region anywhere and AWS Saudi is pending | Keep with caveat (residency plan) |
| Compute | **ECS on Fargate** | EKS, EKS Auto Mode, App Runner, Lambda | EKS adds fees and Kubernetes work; App Runner is closed to new customers | Keep (remove App Runner) |
| Code sandbox | **Separate account, Firecracker isolation, Judge0 first** | E2B, Modal, Daytona | Managed sandboxes send student code out of our cloud | Keep with caveat (check Judge0) |
| Infra as code | Terraform / OpenTofu | AWS CDK, Pulumi | CDK is AWS-only; Pulumi adds a smaller ecosystem | **Change** (pick OpenTofu) |
| Observability | **OpenTelemetry → Grafana Cloud + Sentry** | Datadog, New Relic, Honeycomb, AWS-native | Datadog is costliest for logs; New Relic charges per user | Keep |
| AI model access | **Bedrock first**, fallback provider | Claude Platform on AWS, Anthropic API, OpenAI, Azure Foundry, Vertex, OpenRouter | Bedrock has the most geography options; add Claude Platform on AWS as the second path | Keep with caveat (add a second path) |
| AI gateway | **Build in TypeScript** | LiteLLM, Portkey, Cloudflare, Kong | LiteLLM had exploited critical CVEs; Portkey was acquired | Keep |
| Agent runtime | **Own thin runtime** | Vercel AI SDK, Mastra, LangGraph.js, vendor agent SDKs | Frameworks hide steps we must audit; vendor SDKs block multi-provider | Keep with caveat (use AI SDK core for adapters) |
| AI evals | **promptfoo + own datasets** | Langfuse, Braintrust, LangSmith | promptfoo is fine but now owned by OpenAI | Keep with caveat (add Langfuse for traces) |
| Live classes | **LiveKit** | Daily (Pipecat), Agora, Twilio Video, Chime SDK, Zoom SDK | Best AI-agent framework plus a self-host option for residency | Keep |
| Video on demand | **Mux** | Cloudflare Stream, Bunny Stream, AWS-native, api.video | Cheaper options lack DRM or free captions | Keep (residency caveat) |

---

## Toolchain facts we verified ourselves this session

These facts were checked directly while setting up the repository. They are not taken from the research notes.

TypeScript 7.0.2 is the `latest` version on npm. But typescript-eslint 8.76.0, our linter's type-aware plugin, supports only TypeScript `>=4.8.4 <6.1.0` ([npm typescript-eslint](https://www.npmjs.com/package/typescript-eslint)). **So we pinned TypeScript `~6.0.3`.** That means we accept TypeScript 6.0 patch updates, but not 6.1 or 7.x. NestJS 12 is ESM-first. ESM means "ECMAScript modules", the modern `import`/`export` module system. CommonJS (`require`) is the old one. pnpm 12's minimum-release-age setting is a supply-chain protection. It refuses packages published too recently, because malicious releases are usually caught and pulled within hours or days. **It blocked several packages published the day before. We chose slightly older versions instead of adding exceptions.** We think this is the right habit. An exception list grows quietly, and every entry weakens the protection.

---

## Backend, ORM, monorepo and TypeScript: the core holds, but two libraries are mid-transition

### TypeScript version: stay on 6.0 until the tools catch up

**What we use and why.** One language from database to browser (assumption A1). We get shared types and shared Zod schemas, and the team already knows it. This is the hardest decision to reverse. Nothing in the research argues against it.

**What changed.** TypeScript 7.0 shipped on 8 July 2026. It is a native port written in Go and builds roughly 8–12x faster. But **it ships without a programmatic API**, the interface that tools like linters use to read your code. Microsoft says a "new (and different) API" comes in 7.1. Microsoft's own advice is to install both compilers side by side: TypeScript 6 (published as `@typescript/typescript6`) for tools, and TypeScript 7 (aliased as `@typescript/native`) for fast type-checking ([TypeScript 7.0 announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)). That pattern is common: `@typescript/typescript6` gets about 20.5M weekly downloads ([npm](https://www.npmjs.com/package/@typescript/typescript6)). typescript-eslint has started adding optional support for TS 7.1 prereleases, but has no release date ([npm typescript-estree](https://www.npmjs.com/package/@typescript-eslint/typescript-estree)). One more reason to wait: NestJS depends on "legacy" decorators (`experimentalDecorators` and `emitDecoratorMetadata`). The TS 7 announcement does not say whether TS 7 fully supports them ([InfoQ on NestJS 12](https://infoq.com/news/2026/10/nestjs-12-observability)).

| Alternative | Why not now |
|---|---|
| TypeScript 7.0.2 alone | Breaks typescript-eslint; decorator support unconfirmed |
| Dual install (TS 6 for tools, TS 7 for `tsc` in CI) | Worth adding later for CI speed; not needed on day one |
| Oxlint with type-aware rules on TS 7 | Stable since July 2026. It covers 59 of typescript-eslint's 61 type-aware rules and claims 12–18x speed (vendor benchmark) ([Oxc blog](https://oxc.rs/blog/2026-07-22-type-aware-linting-stable)). It is a reasonable future switch, but it is younger. |

**Verdict: Keep with caveat.** Pin `~6.0.3`. Write code in TS 6 style: strict, ESM, `moduleResolution: bundler/nodenext`, no `baseUrl`. TS 7 makes these rules hard errors, so the code stays forward-compatible at no cost. Revisit when TS 7.1 and a TS-7-compatible typescript-eslint ship.

### Backend framework: NestJS 12 is still the only Node framework built for a large modular monolith

**What we use and why.** ADR-001 chose one NestJS app with strict internal modules. NestJS has built-in modules, dependency injection (DI), guards and interceptors. These map directly onto IVU's needs: per-tenant guards (TEN-01), audit interceptors (SEC-07) and module boundaries across about 14 business modules.

**Current facts.** `@nestjs/core` is at 12.7.0 with about 26.7M weekly downloads ([npm](https://www.npmjs.com/package/@nestjs/core)). Version 12 publishes its core packages as ESM and requires Node 20.19+ or 22.12+. New ESM projects default to Vitest and oxlint. That matches our Vitest choice. `nest upgrade` does not convert old projects to ESM, so **starting ESM-native now avoids a migration later**. Version 12 also lets route decorators accept a Standard Schema such as Zod, which supports our "one Zod schema for validation, types and OpenAPI" decision. Version 12.1 added built-in cookies, CSRF protection and security headers ([InfoQ](https://infoq.com/news/2026/10/nestjs-12-observability)). Two cautions. First, InfoQ notes an open issue where Fastify middleware exceptions hang under Nest 12. Second, lifecycle hooks now run in component-hierarchy order, a breaking change ([NestJS migration guide](https://docs.nestjs.com/migration-guide)). The Fastify adapter bundles Fastify 5.12.8 ([npm](https://www.npmjs.com/package/@nestjs/platform-fastify)).

| Alternative | Current facts | Why not |
|---|---|---|
| Plain Fastify | 5.12.10; Fastify 6 in alpha ([npm](https://www.npmjs.com/package/fastify)) | We would build our own module/DI/guard system |
| Hono | 5.0.3, released Dec 2026 ([npm](https://www.npmjs.com/package/hono)) | Built for edge and small services, not a 14-module monolith. Good for satellite services such as a webhook receiver |
| Express | 5.3.0 ([npm](https://www.npmjs.com/package/express)) | No structure; mostly legacy use |
| AdonisJS | 7.7.2, about 394K weekly downloads ([npm](https://www.npmjs.com/package/@adonisjs/core)) | Opinionated and capable, but a far smaller ecosystem and hiring pool |
| Encore.ts | 1.58.15, about 48K weekly downloads ([npm](https://www.npmjs.com/package/encore.dev)) | Small ecosystem; couples code to its own infrastructure model |
| Spring Boot 4 (Java/Kotlin) | 4.0 GA Nov 2025, 4.1 June 2026 ([Spring blog](https://spring.io/blog/2025/11/20/spring-boot-4-0-0-available-now/)) | Strong enterprise features, but means retraining a TypeScript team and losing shared types with the frontend |
| ASP.NET Core / .NET 10 | LTS until Nov 2028 ([Microsoft](https://devblogs.microsoft.com/dotnet/announcing-dotnet-10/)) | Same reason. EF Core global query filters are attractive for tenancy, but not worth a language switch |

Our p95 ≤ 500 ms target depends on database and I/O design, not on framework overhead. Every option above can meet it.

**Verdict: Keep.** Start the project as ESM. Use one build orchestrator: Turborepo. Do not also turn on Nest CLI's own "monorepo mode".

### ORM: Drizzle is still the best fit, but do not build on its old API

**What we use and why.** An ORM ("object-relational mapper") is the library that turns TypeScript calls into SQL. Drizzle stays close to SQL. It can declare PostgreSQL RLS policies in the schema (`pgPolicy`, `pgRole`, `withRLS`), and drizzle-kit generates the policy migrations ([Drizzle RLS docs](https://orm.drizzle.team/docs/rls)). RLS means row-level security: the database itself hides rows that belong to other tenants. Our tenant pattern sets the tenant per transaction with `set_config('app.tenant_id', …, true)`, which behaves like `SET LOCAL` and is safe with pooled connections ([PostgreSQL docs](https://www.postgresql.org/docs/current/functions-admin.html)). It is one explicit SQL line at the start of each Drizzle transaction.

**What changed.** **Drizzle's stable release is still 0.45.4, while 1.0 has been in release-candidate stage since autumn 2026 (rc.6 on 20 Nov 2026)** ([npm](https://www.npmjs.com/package/drizzle-orm)). The release candidates break things. rc.1 removed the old relational query API (`db._query`, "RQB v1") for Postgres. rc.6 changed how drivers decode output ([newreleases rc.1](https://newreleases.io/project/npm/drizzle-orm/release/1.0.0-rc.1); [Drizzle v0→v1 changes](https://orm.drizzle.team/docs/v0-v1-changes)). No 1.0 final date is published.

| Alternative | Current facts | Why not |
|---|---|---|
| Prisma | 7.x is stable (Rust-free since 7.0). **Prisma 8 is a ground-up TypeScript rewrite with a new query API, still in RC. Yet `npm install prisma` already installs 8.0.0-rc.43**, because the `latest` tag points at the RC ([npm prisma](https://www.npmjs.com/package/prisma); [Prisma 8 docs](https://www.prisma.io/docs/v8)) | We would choose between a line going into maintenance and an unfinished rewrite. Per-transaction `set_config` also fights Prisma's transaction model |
| Kysely | 0.29.9, stable in practice ([npm](https://www.npmjs.com/package/kysely)) | Excellent type-safe SQL, but no schema or migration generator like drizzle-kit. A strong fallback, and fine for raw ledger queries |
| TypeORM | Finally reached 1.0 in May 2026 ([npm](https://www.npmjs.com/package/typeorm)) | History of slow maintenance; decorator-heavy entities (our judgment) |
| MikroORM | 7.2.14, about 1.8M weekly downloads ([npm](https://www.npmjs.com/package/@mikro-orm/core)) | Good Unit-of-Work model, smallest community of the five |

**Verdict: Keep with caveat.** Write all new code against the API that 1.0 keeps: the SQL-like query builder and the new relational queries (RQBv2). Never use `db._query`. Then either start on a pinned 1.0 RC or move to 1.0 when it reaches GA. Both are small moves if we avoid the removed API. Whatever the ORM, keep money as `numeric` or integer minor units and never convert it to a JS `number`. Each library's default decoding of `numeric` was **not verified** in this research; check it in Phase 0.

### Monorepo: Turborepo stays the lighter fit

**What we use and why.** pnpm workspaces link the packages. Turborepo caches and orders the build tasks. The repo has two or three apps (NestJS API and workers, Next.js web) plus shared packages (types, Zod contracts, UI).

**Current facts.** Turborepo is at 2.11.15. It is preparing a 3.0 release through opt-in "future flags", so the eventual upgrade should be small ([npm](https://www.npmjs.com/package/turbo); [Turborepo 2.9](https://turborepo.dev/blog/2-9)). Vercel's remote cache is free ([Vercel changelog](https://vercel.com/changelog/free-vercel-remote-cache)). Nx is at 24.1.1 and ships a new major about every six months. Its 2024 paywall on self-hosted caching was reversed in March 2025 ([Nx blog](https://nx.dev/blog/custom-runners-and-self-hosted-caching)). pnpm is at 12.29.0 ([npm](https://www.npmjs.com/package/pnpm)).

| Alternative | Why not |
|---|---|
| Nx | More features: generators, the `enforce-module-boundaries` lint rule, affected-project graphs. Worth it if the monolith becomes many internal libraries. Our lint rules against deep imports cover the boundary need for now |
| Plain pnpm workspaces | No task caching; with 6–10 engineers and CI on every PR, caching pays for itself |

**Verdict: Keep.**

---

## Frontend, UI kit, CMS and mobile: good choices that need operating rules

### Web frontend: Next.js is safer to self-host than before, but it must be patched fast

**What we use and why.** The public site needs SEO and server rendering. Portals share one framework. Streaming AI chat suits React Server Components (RSC) and Suspense. Payload installs inside a Next.js app.

**What changed.** **Next.js 16.5 shipped on 2 December 2026** ([Next.js 16.5](https://nextjs.org/blog/next-16-5)). The old lock-in worry is much smaller now. Next.js 16.2 added a **stable public Adapter API** that Vercel's own adapter also uses ("no private hooks"). Plain `next start` in Docker remains fully supported, which is how we will run it on ECS ([Next.js Across Platforms](https://nextjs.org/blog/nextjs-across-platforms)). Running several instances still needs a shared cache handler and a plan for spreading cache revalidation across them.

**Security is the real risk.** In 2025 Next.js had two critical holes. **CVE-2025-29927 (CVSS 9.1)** let attackers skip middleware, including auth checks, by sending one internal header. Vercel-hosted apps were protected automatically. Self-hosted apps had to upgrade ([GitHub Advisory](https://github.com/advisories/GHSA-f82v-jwr5-mffw)). **CVE-2025-55182 "React2Shell" (CVSS 10.0)** was an unauthenticated remote-code-execution bug in React Server Components, exploited in the wild within days ([Vercel bulletin](https://vercel.com/react2shell); [Rapid7](https://rapid7.com/blog/post/etr-react2shell-cve-2025-55182-critical-unauthenticated-rce-affecting-react-server-components)). The first fix was incomplete, and follow-up denial-of-service and source-exposure CVEs came later ([JFrog](https://jfrog.com/blog/2025-55182-and-2025-66478-react2shell-all-you-need-to-know)). React2Shell affects any framework that uses RSC, not only Next.js. On the positive side, 16.5 adds `next upgrade --ci`, which can open security-only upgrade PRs on a schedule.

| Alternative | Current facts | Why not |
|---|---|---|
| React Router v7/v8 (ex-Remix) | v8 reported stable in July 2026 (secondary source) ([Wikipedia](https://en.wikipedia.org/wiki/React_Router)) | Mature, but the Remix → React Router → "Remix 3 without React" churn is confusing |
| TanStack Start | 1.0 dates conflict across sources; RSC still experimental ([React Status via daily.dev](https://daily.dev/posts/issue-494-tanstack-start-is-finally-stable-react-status-krhfegccw)) | Young; smaller ecosystem |
| Vite + React SPA for portals | — | A real option: it shrinks the server attack surface for portals. But it means two toolchains |
| Astro (public site only) | The team joined Cloudflare in Jan 2026; stays MIT ([Cloudflare blog](https://blog.cloudflare.com/astro-joins-cloudflare/)) | Great for content sites, but a second framework |
| Angular, SvelteKit, Nuxt | — | Throw away React skills, MUI X, Payload's admin and React Native sharing |

**Verdict: Keep with caveat.** Adopt four rules. First, never rely on middleware (now called "proxy") alone for authorization. Check again in route handlers and in the data layer. Second, set a 48-hour patch target for critical Next.js and React advisories, with `next upgrade --ci` in security-only mode. Third, deploy the Payload admin separately from the public site, so one Next.js hole does not expose both. Fourth, configure a shared cache handler before running more than one instance.

### UI kit: MUI v9 is the most complete option, but it costs more and needs an RTL check

**What we use and why.** IVU has many admin screens and data tables. MUI gives forms, date pickers, Data Grid, Charts and Tree View from one vendor, plus theming per franchise brand (OPS-10).

**Current facts.** Material UI v9 and MUI X v9 shipped together on 8 April 2026 ([MUI v9](https://mui.com/blog/introducing-mui-v9/)). **New MUI X list prices are $299 (Pro), $599 (Premium) and $1,399 (Enterprise) per developer per year. Since 8 April 2026, Pro and Premium licences are also tied to one application or to multiple applications** ([MUI pricing](https://mui.com/pricing/); [MUI X 2026 price changes](https://mui.com/blog/2026-mui-x-price-changes/)). The community Data Grid is still MIT. A third-party figure of $180/$588 (Vendr) is older or discounted, and conflicts with the official prices. MUI still uses Emotion, which generates CSS at runtime. That adds client JavaScript and forces "client" boundaries around MUI components in RSC pages. MUI says only that a future major "will explore" dropping the Emotion dependency. Commercial MUI X components send telemetry in development mode by default; review this against our privacy policy. **MUI does not run in React Native**, so the mobile app will not share UI code.

| Alternative | Current facts | Why not |
|---|---|---|
| shadcn/ui | **Switched its default base from Radix to Base UI (built by the MUI team) in July 2026**, and added React Aria as a third base ([shadcn changelog](https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default)) | We own the code and get Tailwind theming that suits RSC. But we must assemble our own design system and add a separate grid |
| Mantine 9 | All components support RTL out of the box ([Mantine RTL](https://mantine.dev/styles/rtl/)) | Strong middle ground, free, but no enterprise-grade grid |
| AG Grid | Community MIT; Enterprise $999/developer, perpetual ([AG Grid pricing](https://ag-grid.com/license-pricing/)) | Deepest grid, but pricing for customer-facing apps is "contact sales". Franchise dashboards may count as external users |
| TanStack Table | Free and headless | We build all the grid UI and accessibility ourselves |
| Ant Design, Chakra | Not researched in depth | Ant is visually opinionated |

**Verdict: Keep with caveat.** Start with the free MIT Data Grid. Buy Pro or Premium only when a screen truly needs it, and choose single- or multi-application licensing on purpose. At list price, 10 front-end developers on Premium cost about $6,000 a year. In Phase 0, run a short spike that renders a real Urdu screen in MUI with RTL. MUI's v9 announcement does not discuss RTL. WCAG 2.2 AA comes from testing the finished app (axe plus manual screen-reader checks), not from any library.

### Website CMS: Payload fits, but approvals are our job

**What we use and why.** Payload is MIT-licensed, configured in TypeScript, and runs inside Next.js. It covers drafts, versions, roles and editorial approval for the public site (CMS-AWARD-04).

**Current facts.** **Figma acquired Payload in June 2025 and committed to keeping it open source.** Payload's npm downloads have grown about 6x since ([Figma blog](https://www.figma.com/blog/payload-joins-figma/); [Payload blog](https://payloadcms.com/blog/payload-is-joining-figma)). It has drafts, versions, scheduled publishing and field-level localization. Version 3.72 added experimental per-locale publishing ([GitHub v3.72.0](https://github.com/payloadcms/payload/releases/tag/v3.72.0)). A third-party review says Payload has **no built-in multi-step approval states**, and that Arabic RTL in the rich-text editor arrived around v3.80 ([DXP Scorecard](https://www.dxpscorecard.com/platform/payload-cms)).

| Alternative | Current facts | Why not |
|---|---|---|
| Strapi | Growth $45/month; **review workflows and audit logs are Enterprise-only** ([Strapi pricing](https://strapi.io/pricing-cms)) | We would pay Enterprise for the one feature we need |
| Directus | v12 (May 2026) moved to its own MSCL licence. Free under $5M revenue and 50 employees ([Directus](https://directus.com/resources/directus-v12-license-change)) | Not an OSI licence; a growing franchise network could cross the threshold |
| Sanity | Growth $15/seat/month ([Sanity pricing](https://www.sanity.io/pricing)) | Content lives in Sanity's cloud; cost grows with franchise editors |
| Contentful | Free plan bans commercial use; paid from about $300/month ([Contentful FAQ](https://contentful.com/help/free-plan-faqs)) | Expensive and SaaS-only |

**Verdict: Keep with caveat.** Plan engineering time for a "draft → review → approved → published" flow built from roles and access control. Test the admin UI in Urdu. The MIT licence is our protection if Figma changes direction.

### Mobile: PWA first, Expo later is still right

**What we use and why.** A responsive web app (PWA) first, then React Native with Expo. This reuses TypeScript skills, shared types and API clients.

**Current facts.** Expo SDK 55 (25 Feb 2026) removed the old React Native architecture and shipped React Native 0.83 with React 19.2 ([Expo SDK 55](https://expo.dev/changelog/sdk-55)). Later SDK versions conflict across secondary sources. Flutter version numbers in 2026 also conflict.

| Alternative | Why not |
|---|---|
| Flutter | Needs Dart and a second team; shares no code with React |
| PWA only | On iOS, web push works only for installed PWAs, and background audio, video and offline are limited |

**Verdict: Keep.** If shared design tokens with mobile matter later, Tailwind-style tokens (as in shadcn) share more easily than MUI themes. That alone is not a reason to switch now.

---

## Data and messaging: PostgreSQL does more of the work, which is the point

### Main database: Aurora PostgreSQL, but choose the newest major version on day one

**What we use and why.** ADR-002 put everything in one PostgreSQL: ACID transactions for money and grades, RLS for tenants, JSONB, pgvector, and point-in-time restore for RPO ≤ 15 minutes. This is the hardest choice to reverse.

**Current facts.** Aurora Global Database gives cross-region disaster recovery with RPO "typically measured in seconds". Since May 2025, cross-region switchover usually takes under 30 seconds ([AWS docs](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database-disaster-recovery.html); [AWS What's New](https://aws.amazon.com/about-aws/whats-new/2025/05/amazon-aurora-cross-region-global-database-switchover-time-under-30-seconds)). Aurora keeps logical replication slots through failover. That matters for outbox and change-data-capture pipelines ([estuary.dev](https://estuary.dev/blog/managed-postgresql-hosting/)). Aurora reportedly added **PostgreSQL 18 in June 2026**, but only one secondary source says so ([shattered.io](https://shattered.io/aws-aurora-vs-azure-horizondb-vs-google-alloydb-managed-postgres-2026/)). The approved document says "PostgreSQL 16+".

| Alternative | Current facts | Why not |
|---|---|---|
| RDS for PostgreSQL | Same engine, cheaper at steady load (background knowledge) | A valid cost-saving choice at launch. Aurora's faster failover and Global Database suit our 99.95% exam windows better |
| **Aurora DSQL** | GA May 2025. **No row-level security, no triggers, max 3,000 rows changed per transaction, Repeatable Read only** ([AWS DSQL docs](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-unsupported-features.html); [RLS unsupported](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-supported-sql-subsets.html)) | Breaks our tenant wall, our outbox and batch grade releases. Not a system of record for IVU |
| CockroachDB | **Free self-hosted Core edition ended Nov 2024**; free Enterprise only under $10M revenue, with mandatory telemetry ([Cockroach Labs](https://www.cockroachlabs.com/enterprise-license-update/)) | Licence risk as we grow; another vendor |
| MySQL, MongoDB | No native RLS (background knowledge) | Tenant isolation would live only in app code |
| Spanner, AlloyDB | — | Would mean leaving AWS |

**Verdict: Keep.** But in Phase 0, pick the newest PostgreSQL major that Aurora supports with pgvector, instead of "16+". Major upgrades later are real work. One more caution: the `rds.global_db_rpo` setting blocks major upgrades while it is on ([AWS Knowledge Center](https://aws.amazon.com/premiumsupport/knowledge-center/aurora-postgresql-global-major-version/)).

### Jobs and workflows: BullMQ and database state machines are enough for now

**What we use and why.** BullMQ for retries, delays, rate limits and scheduled jobs. Explicit state machines stored in Postgres for long approval flows (admissions, franchise lifecycle, grade moderation), with every transition audited.

**Current facts.** BullMQ officially supports Valkey and now includes a Valkey GLIDE adapter ([BullMQ docs](https://docs.bullmq.io/guide/connections); [API docs](https://docs.bullmq.io/api/)). **Temporal Cloud's official pricing (updated 15 Dec 2026) has a Developer plan with no base fee at $50 per million Actions, and a Business plan from $500/month** ([Temporal pricing](https://docs.temporal.io/cloud/pricing)). Timers and heartbeats count as billable Actions. A third-party claim of a $200/month "Starter" tier conflicts with the official page; ignore it. Licences: Temporal server is MIT. Inngest's server is SSPL (third-party source). Trigger.dev is Apache 2.0 (third-party source) ([Upstash comparison](https://upstash.com/blog/durable-workflow-engines-compared-every-major-option-in-2026)).

| Alternative | Why not now |
|---|---|
| SQS only | No native job scheduling, priorities or rate limits |
| pg-boss / Graphile Worker | Postgres-backed queues let you enqueue in the same transaction as the business write. A sound option, but BullMQ is already chosen and well integrated with NestJS |
| Temporal | Affordable at our volume. The cost is learning its programming model (deterministic code, workflow versioning) |
| Inngest, Trigger.dev | SSPL licence (Inngest); third-party pricing conflicts |

**Verdict: Keep.** Add a revisit trigger. Move to Temporal when workflows wait days or weeks on people with SLA timers and escalations, need compensation steps (such as reversing a settlement), or must change while instances are still running.

### Redis vs Valkey: name Valkey explicitly

**What changed.** Redis 8 (2025) is triple-licensed under RSALv2, SSPLv1 and AGPLv3 ([Redis blog](https://redis.io/blog/agplv3/)). AWS dates the change to March 2025 and the press to May 2025. Valkey, the community fork of Redis 7.2, stays BSD-3. **ElastiCache for Valkey costs 33% less on Serverless and 20% less on node-based clusters**, and supports in-place upgrades from Redis OSS ([AWS What's New](https://aws.amazon.com/about-aws/whats-new/2024/10/amazon-elasticache-valkey); [ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/)). We use a managed service and do not redistribute it, so the licence risk is low either way. The price difference is still real.

**Verdict: Change.** Write "Amazon ElastiCache for Valkey, node-based cluster, `maxmemory-policy noeviction`" in the document. BullMQ needs `noeviction`. ElastiCache Serverless has had BullMQ caveats in the past (background knowledge, **not verified**), so use node-based until that is checked. Avoid Dragonfly, which needs special BullMQ settings ([BullMQ Dragonfly](https://docs.bullmq.io/guide/redis-tm-compatibility/dragonfly)).

### Domain events: SNS/SQS now, Kafka not at all yet

**What we use and why.** A transactional outbox: events are written in the same database transaction as the data, then published. SNS fans them out and SQS queues them for each consumer. EventBridge is listed as the other option.

**Current facts.** EventBridge custom events cost about $1.00 per million. An older AWS FAQ snippet says $0.10, so check the official page ([EventBridge pricing](https://aws.amazon.com/eventbridge/pricing)). SNS is about $0.50 per million publishes and SQS about $0.40 per million requests (third-party source) ([tech-insider](https://tech-insider.org/sns-vs-sqs-vs-eventbridge-2026/)). MSK Serverless (managed Kafka) costs about $0.75 per cluster-hour, or roughly **$548/month before any traffic** (third-party pages matching AWS's example) ([cloudburn.io](https://cloudburn.io/blog/amazon-msk-pricing)). At 10,000 concurrent learners we expect tens of domain events per second at peak. That costs a few dollars a month on SNS/SQS.

| Alternative | Why not |
|---|---|
| EventBridge | Better for partner integrations and cross-account buses (archive, replay, rules). Use it there, not as the default |
| Kafka (MSK) | About $550/month fixed plus operating work. Only for clickstream/xAPI analytics or stream processing later |
| NATS | No AWS managed service, so self-hosting |

**Verdict: Keep.** Use SNS FIFO plus SQS FIFO where order per entity matters, such as grade events per student.

### Vector search: pgvector 1.0 removes the main objection

**What we use and why.** Embeddings sit in the same Postgres, under the same RLS. So tenant filtering happens **inside the database, before any text reaches the model** (TEN-03, AI-TEACH-03).

**What changed.** **pgvector 1.0.0 shipped on 8 December 2026, with HNSW "iterative index scans" on by default** ([pgvector CHANGELOG](https://github.com/pgvector/pgvector/blob/master/CHANGELOG.md)). This fixes the old problem where a filtered vector search returned too few rows. Before 0.8.0, with a filter matching 10% of rows, a query returned about 4 results on average ([Nile blog](https://www.thenile.dev/blog/pgvector-080)). Aurora has offered pgvector 0.8.0 since April 2025 ([AWS What's New](https://aws.amazon.com/about-aws/whats-new/2025/04/pgvector-0-8-0-aurora-postgresql)). 0.8.0 already has iterative scans, but off by default. pgvector 1.0 is **almost certainly not on Aurora yet**.

| Alternative | Why not |
|---|---|
| Qdrant | Good multi-tenancy, but "every query, update and delete must include the tenant filter". The index does not enforce isolation ([Qdrant docs](https://qdrant.tech/documentation/manage-data/multitenancy/)) |
| Pinecone, Turbopuffer | Namespaces per tenant, enforced by our app; another processor and region to manage. Pricing is third-party only |
| OpenSearch | The natural upgrade if we need hybrid keyword-plus-vector search at scale |

**Verdict: Keep.** Until pgvector 1.0 reaches Aurora, set `hnsw.iterative_scan` explicitly. Move out only past roughly 50–100M vectors, or if vector load hurts transaction latency.

### Full-text search: start in Postgres, test with real Urdu

**Current facts.** Meilisearch Community is MIT; only sharding needs its BUSL Enterprise edition ([Meilisearch](https://meilisearch.com/docs/resources/self_hosting/enterprise_edition)). Typesense is GPL-3; production sharding and replication need its Enterprise edition or Cloud ([Typesense](https://typesense.org/typesense-vs-meilisearch/)). Claims about Arabic quality come only from the vendors.

**Verdict: Keep.** Any external engine moves tenant filtering out of the database and into our API, so it loses the RLS guarantee. Test search quality on real Urdu and Arabic course content before choosing the later engine.

---

## Identity and authorization: the open-source pair got stronger in 2026

### Identity: Keycloak now does B2B multi-tenancy well, but costs people

**What we use and why.** Keycloak gives OIDC and SAML single sign-on, MFA, and per-franchise federation, so a franchise can bring its own login system. It has no per-user fees, which matters because students make per-user pricing expensive (ADR-004).

**What changed.** Keycloak 26.x filled the gaps that worried us. The latest release is 26.8.3 ([Keycloak release notes](https://www.keycloak.org/docs/latest/release_notes/index.html)). In order of release, it added:
organizations fully supported (26.0);
passkeys and FAPI 2 (26.4);
**zero-downtime patch upgrades and organization groups** (26.6, April 2026);
**fine-grained admin permissions per organization** (26.7), so a franchise admin can manage only their own organization ([Keycloak blog](https://www.keycloak.org/2026/05/org-fgap));
identity providers shared across organizations, and stateless multi-cluster HA (26.8).

The cost is operational. One estimate puts it at **0.5–1.0 FTE plus about $5,000/month of infrastructure at 1M monthly active users (MAU)**. That is a third-party figure ([CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/)). Keycloak is Java, which is foreign to our team, and it had CVEs in its Organization login flow in 2026 (search snippets, **not verified directly**).

All prices below are **third-party estimates**, not vendor pages.

| Alternative | Current facts (third-party) | Why not |
|---|---|---|
| Auth0 / Okta | ~$1,200/month at 100k MAU and ~$9,500 at 1M, before extras. **Per-franchise SSO needs the B2B plans**: ~$2,100/month at 10k MAU on B2B Essentials ([ssojet](https://ssojet.com/blog/auth0-pricing-growth-penalty); [CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/)) | Per-user B2B pricing at student scale; Enterprise quote territory |
| AWS Cognito | Essentials $0.015/MAU after 10k free. **Users who sign in through a franchise's SAML/OIDC login get only 50 free MAU, then $0.015 each** ([markaicode](https://markaicode.com/pricing/amazon-cognito-pricing/)) | Cheap overall, but federated pricing hits our model; weaker B2B features |
| WorkOS AuthKit | Free to 1M MAU; SSO connections ~$125 each per month ([CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/)) | The best-priced managed option for us. SaaS residency must be checked |
| Zitadel | **Moved to AGPL-3.0 in March 2025**; cloud billed per *daily* active user ([Zitadel](https://zitadel.com/blog/zitadel-v3-announcement)) | AGPL needs legal review if we modify it and offer it to franchises |
| Clerk | ~$17,225/month at 1M (upper bound) | Most expensive at scale |
| FusionAuth, Ory, Stytch, Descope | Mid-range; Ory figures do not reconcile | No clear advantage over Keycloak or WorkOS |
| Better Auth (TS library) | SSO plugin supports SAML/OIDC per organization ([docs](https://better-auth.com/docs/plugins/sso)) | We would own all hardening and audits for a regulated platform |

**Verdict: Keep with caveat.** Keep the deep hierarchy (HQ → region → country → franchise → centre) in OpenFGA, not in Keycloak. With self-hosted Keycloak, data residency means one deployment per residency zone, which multiplies the ops work. **Change ADR-004's fallback.** It currently says "if the team is under 5 engineers, choose Auth0". The research shows Auth0's B2B plans are the costliest path for us. The fallback order should be: managed Keycloak hosting first (prices **not researched**), then WorkOS, then Auth0. Auth0 keeps one advantage: Auth0 FGA is managed OpenFGA, so the authorization model would move over unchanged.

### Authorization: OpenFGA plus RLS, with clear jobs for each

**What we use and why.** OpenFGA is "relationship-based" access control (ReBAC), modelled on Google's Zanzibar system. It fits rules like "staff of centre X, which belongs to franchise Y". Each unit has a `parent` relation, and roles inherit down the tree. Moving a franchise to another country is one tuple change.

**Current facts.** **OpenFGA became a CNCF Incubating project in late October 2025** ([CNCF blog](https://www.cncf.io/blog/2025/11/11/openfga-becomes-a-cncf-incubating-project/)). Its conditions use CEL (Common Expression Language) expressions such as `current_time < grant_time + grant_duration`. **This gives time-bound delegation (FMS-09) and break-glass access (TEN-05) that expire on their own**, and ListObjects honours conditions ([OpenFGA conditions](https://openfga.dev/docs/modeling/conditions)). An old ListObjects bug (≤ v1.3.0) returned too many objects ([GHSA-jcf2-mxr2-gmqp](https://github.com/advisories/GHSA-jcf2-mxr2-gmqp)). That is a reminder to keep RLS as a second wall.

| Alternative | Current facts | Why not |
|---|---|---|
| SpiceDB / AuthZed | Apache 2.0; commercial cloud and enterprise licence; some features such as audit logging are enterprise-only ([idsync](https://idsync.com/directory/authzed)) | The closest peer. Choose it only if stronger consistency guarantees matter more than CNCF backing |
| Cerbos | Open-source, stateless policy engine ([Permit.io](https://www.permit.io/blog/authorization-as-a-service)) | Does not store relationships; we would pass the whole ancestor chain on every call |
| Amazon Verified Permissions (Cedar) | **97% price cut in June 2025, to $5 per million requests** ([AWS](https://aws.amazon.com/about-aws/whats-new/2025/06/amazon-verified-permissions-reduces-price/)) | Cheap now, but AWS-locked and policy-first |
| Permit.io | Writes many of the comparison articles; pricing conflicts | Vendor bias; SaaS |
| Oso | **Open-source library deprecated**; ownership reportedly changing (unconfirmed) ([GitHub](https://www.github.com/osohq/oso)) | Vendor-stability red flag |

**Verdict: Keep.** Write down how OpenFGA and RLS share the work. **RLS is a coarse wall** on tenant and residency IDs. It is set per transaction with `SET LOCAL` after the JWT is verified. **OpenFGA decides the fine-grained, hierarchical and time-bound access.** Never call OpenFGA from inside an RLS policy. Turn on `FORCE ROW LEVEL SECURITY`, because table owners otherwise bypass RLS silently. The app's database role must not own the tables and must not have `BYPASSRLS` ([Bytebase](https://www.bytebase.com/blog/postgres-row-level-security-footguns/)). RLS does not hide columns, so protect personal data columns with views or API filtering. Sync OpenFGA tuples through the outbox, so revocations arrive quickly and never depend on a cache TTL.

---

## Cloud, regions and infrastructure: AWS is right, geography is the hard part

### Cloud and data residency: no hyperscaler is in Pakistan, and Saudi is pending on AWS

**What we use and why.** AWS (ADR-003). It has the broadest region footprint for a worldwide franchise, the most mature managed Postgres, and Bedrock for several model families under AWS data terms.

**Current facts.** AWS's own Regions page (16 Dec 2026) lists **40 launched regions, plus Saudi Arabia as "announced" with no date** ([AWS Regions](https://aws.amazon.com/about-aws/global-infrastructure/regions_az/)). Secondary sources say the Saudi region is "on track for December 2026" ([AWS Builder Center](https://builder.aws.com/content/3JYWGEZ8wa6SraEB59GQp89MIc3/aws-is-coming-to-saudi-arabia-what-the-dollar53-billion-cloud-region-means-for-developers)). A claimed January 2026 launch conflicts with AWS's page; treat it as false. Google Cloud has been live in Dammam, Saudi Arabia, since 2023, and Oracle has regions in Riyadh and Jeddah. Azure Saudi Arabia East is described as preview or rolling out in Q4 2026 ([infraswift tracker](https://infraswift.com/insights/gcc-cloud-regions-data-residency-tracker); [Oracle](https://docs.oracle.com/iaas/releasenotes/changes/45cb2bf5-290f-40fb-af89-b7b9455f35fe/index.htm)).

Two legal facts matter. **First, none of AWS, Azure or Google has a Pakistan region or has announced one.** Pakistani teams use the UAE, Bahrain or India ([1soluk](https://1soluk.com/blog/google-cloud-pakistan-regions-data-residency-partners.html)). Pakistan has no enacted data protection law. The draft bill would keep "critical personal data" on servers inside Pakistan. Sources disagree on how far it has progressed ([pakcec](https://pakcec.com/data-protection-law-pakistan/); [bvlogic](https://bvlogic.com/b2b/pakistan/)). **Second, Saudi Arabia published draft PDPL amendments that make in-Kingdom storage the default.** Consultation closed on 5 Nov 2026 ([Clyde & Co](https://www.clydeco.com/en/insights/2026/10/sdaia-publishes-draft-amendments-to-the-pdpl)). On market share, AWS is about 26% versus Microsoft 19% and Google 16% (Q3 2026, secondary coverage of Synergy data). AWS's share is shrinking but it is still the largest ([ieudora](https://ieudora.com/2026/11/19/cloud-market-share-2026/)). AWS offers up to $200,000 in Activate credits through approved VCs or accelerators, and $1,000–5,000 for self-funded startups ([AWS for Startups](https://aws.amazon.com/startups/)).

| Alternative | Why not |
|---|---|
| Google Cloud | Leads on Saudi in-Kingdom capacity today. Fewer regions in some of our other markets. Keep it as the documented Saudi fallback |
| Azure | Strong if partners are Microsoft-centric. Note that Foundry charges 25–50% extra for some non-US regional AI deployments (see AI section) |
| Oracle | In-Kingdom Saudi regions, but a weak fit for the rest of the stack |
| Local Pakistani provider | May become necessary if the draft bill passes with localisation |

**Verdict: Keep with caveat.** Our design already has "regional cells" and a `home_cell` on every tenant. Add a "sovereign cell" rule: a cell must be deployable from portable parts (containers, standard PostgreSQL, OpenTofu) onto another cloud or a local data centre. Do not promise in-Kingdom Saudi hosting until AWS's Saudi region is generally available. Write down the GCP or Oracle fallback. Region code names from background knowledge (for example me-central-1 for UAE) are **not verified**. Check them, and check Bedrock, Aurora and ElastiCache availability, before choosing the first region.

### Compute: ECS Fargate, and App Runner is gone

**Current facts.** **AWS App Runner closed to new customers on 30 April 2026.** AWS recommends ECS Express Mode instead ([AWS docs](https://docs.aws.amazon.com/apprunner/latest/dg/apprunner-availability-change.html)). ECS Express Mode (Nov 2025) sets up a Fargate service with a URL, load balancer, TLS and autoscaling at no extra charge ([AWS docs](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-overview.html)). EKS (managed Kubernetes) costs about $73/month per cluster, or $438 in extended support. EKS Auto Mode adds about 12% on top of EC2 ([cloudburn](https://cloudburn.io/blog/amazon-eks-pricing)). ECS has no control-plane fee.

| Alternative | Why not |
|---|---|
| EKS / Auto Mode | Fees and Kubernetes skills we lack (A6). Revisit for labs, or for portability to sovereign clouds |
| App Runner | Closed to new customers |
| Lambda | Duration limits; awkward for long streaming AI connections |

**Verdict: Keep.** Remove App Runner from the alternatives column. ECS Express Mode is a fine way to start, with full ECS service definitions in OpenTofu later.

### Code sandbox: keep strong isolation, check Judge0 first

**What we use and why.** Student code is untrusted (AI-ASSESS-04, LMS-LAB-01). It runs in a separate AWS account with no network access by default, using Firecracker-based isolation. Firecracker is the micro-virtual-machine technology behind Lambda and Fargate.

**Current facts.** Firecracker microVMs isolate more strongly than gVisor, because escaping needs a hypervisor exploit rather than a system-call bug. E2B and Vercel Sandbox use Firecracker, Modal uses gVisor, and Daytona defaults to shared-kernel containers ([Northflank](https://northflank.com/blog/best-alternatives-to-e2b-dev-for-running-untrusted-code-in-secure-sandboxes)). Cold-start numbers conflict widely. **Judge0 did not appear in any 2026 comparison, so its maintenance status is unverified.**

| Alternative | Why not |
|---|---|
| E2B (managed Firecracker) | Fastest to adopt, but student code leaves our cloud. That is a residency question per country |
| Modal | gVisor isolation, weaker than microVMs |
| Daytona | Shared-kernel containers by default |

**Verdict: Keep with caveat.** Before Phase 3, confirm Judge0 is maintained. If it is not, run short programs in Lambda with no network egress, inside the sandbox account.

### Infrastructure as code: pick OpenTofu

**What changed.** Terraform is under the BUSL 1.1 licence with IBM as owner. OpenTofu is MPL 2.0 under the Linux Foundation. They have diverged. OpenTofu has client-side state encryption and provider-defined functions. Terraform has Stacks and HCP Terraform ([scalr](https://scalr.com/learning-center/opentofu-vs-terraform); [ajayk.sh](https://www.ajayk.sh/blog/infrastructure-as-code-2026-terraform-opentofu-ai/)). Moving from Terraform to OpenTofu is easy. Moving back is harder. Adoption numbers come only from vendors and blogs.

| Alternative | Why not |
|---|---|
| Terraform | BUSL is not a legal barrier for us, but licence risk under IBM and no native state encryption |
| AWS CDK (TypeScript) | Same language as the team, but AWS-only. Our Saudi and Pakistan risk argues against that |
| Pulumi (TypeScript) | Smaller community; relies on Pulumi Cloud or a self-managed state backend |

**Verdict: Change.** Replace "Terraform / OpenTofu" with **OpenTofu**. Keep the code Terraform-compatible at first, and avoid fork-only features until there is a reason to use them. Use one "stamp" module per regional cell and per account.

### Observability: OpenTelemetry keeps us portable

**Current facts.** Grafana Cloud Pro has a **$19/month platform fee, metrics from $6.50 per 1k active series, and logs/traces at $0.05 processed + $0.40 written + $0.10 retained per GB**. The free tier includes 50 GB each of logs, traces and profiles ([Grafana pricing](https://grafana.com/pricing/)). Datadog's traps are custom-metric cardinality and per-event log indexing. New Relic charges about $99 per full user (third-party). Honeycomb prices per event (third-party).

| Alternative | Why not |
|---|---|
| Datadog | Fastest setup, most expensive for log-heavy, high-cardinality workloads |
| New Relic | Per-user seats |
| Honeycomb | Strong tracing, event pricing; pricing unverified |
| AWS-native (CloudWatch, X-Ray) | Stays in-region, good for residency. Weaker cross-region and multi-cloud views. A complement, not a replacement |

**Verdict: Keep.** Avoid the cost traps. Do not put student, course or tenant IDs on metric labels; put them in traces and logs. Sample and redact LLM prompt logs. Do not send every log to CloudWatch as well. If a country forbids telemetry leaving it, scrub personal data in the OTel Collector, or run a self-hosted Grafana stack in that region. Grafana Cloud and Sentry regions in the Gulf or South Asia are **not verified**.

---

## AI model access, gateway, agents and evals: our "build the thin layer" bets look better than in 2025

### Model access: Bedrock stays primary; add Claude Platform on AWS as the second path

**What we use and why.** All model calls go through Amazon Bedrock first (ADR-005). There is no training on our data (SEC-11), several model families sit behind one API, and models are chosen by evaluation in the Phase 2 pilot.

**Current facts.** Bedrock does not train on prompts and does not share them with model providers. **But AWS notes that some models need data retention or sharing for trust and safety, up to 30 days. AWS shows how to enforce zero data retention (ZDR) with Bedrock Projects and organization-wide service control policies (SCPs)** ([AWS Security Blog](https://aws.amazon.com/blogs/security/enforce-zero-data-retention-on-amazon-bedrock-with-bedrock-projects-and-service-control-policies/)). Residency depends on *inference profiles*. "Cross-Region inference" (CRIS) profiles such as `eu`, `us`, `apac` or `in` keep processing inside a geography, but prompts "might move outside of your source Region" ([AWS docs](https://docs.aws.amazon.com/bedrock/latest/userguide/geographic-cross-region-inference.html)). An AWS blog (Aug 2026, read from a search snippet) says the newest Claude models (Opus 4.7 and 4.8) are **geo-only on Bedrock, with no single-Region option** ([AWS ML blog](https://aws.amazon.com/blogs/machine-learning/enforcing-data-residency-with-single-region-claude-code-on-amazon-bedrock)).

**New in 2026: "Claude Platform on AWS".** Anthropic operates it. AWS provides login, IAM and billing. New models usually launch there the same day as on Anthropic's own API, and **it uses a separate capacity pool from Bedrock, so the two can fail over to each other** ([Anthropic docs](https://platform.claude.com/docs/en/build-with-claude/claude-platform-on-aws)). Its limit: Anthropic is the data processor, not AWS. Anthropic itself says to use Bedrock if AWS must be the sole processor. Its inference location is only `us` or `global`.

**Everyone now charges about 10% more for residency.** Anthropic's US-only inference is 1.1x the standard price ([Anthropic data residency](https://platform.claude.com/docs/en/manage-claude/data-residency)). OpenAI adds 10% on residency endpoints for newer models ([OpenAI docs](https://developers.openai.com/api/docs/guides/data-residency.md)). Microsoft Foundry adds 10% in the US and **25–50% for regional deployments outside the US** (from a search snippet) ([Microsoft Tech Community](https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/microsoft-foundry-model-deployment-pricing-update/4535385)).

| Alternative | Why not as primary |
|---|---|
| Anthropic API direct | Inference location only `global` or `us`; no EU option today |
| Claude Platform on AWS | Excellent second path; weaker residency than Bedrock's EU or India profiles |
| OpenAI direct | EU, India, Japan and Australia endpoints exist. Good cross-vendor fallback for tutoring after re-evaluation |
| Azure Foundry, Vertex AI | Would add a second cloud; Foundry's non-US premium is high |
| OpenRouter | Extra processor routing across many upstream providers; dev use only (not verified this session) |

**Verdict: Keep with caveat.** Three additions. First, add Claude Platform on AWS as the capacity fallback for tutoring. Keep a cross-vendor fallback (for example OpenAI's EU endpoint) only after it passes our evals. Grading still never falls back. Second, enforce ZDR with SCPs from day one. Record the inference profile ARN (or `usage.inference_geo`) in every AgentRun record. Third, **franchise contracts should promise "AI processing within [EU / India / region]", not "within [country]"**, unless a specific in-region model is pinned. Add about 10% to AI inference budgets for residency.

### AI gateway: building our own is now clearly the safer path

**What we use and why.** A thin in-house TypeScript gateway (ADR-005). It handles per-tenant quotas, model version pinning per exam, redaction, a kill switch, and an audit record with the prompt-template version, retrieval references and tool calls.

**What changed.** LiteLLM, the most popular open-source gateway, had a very bad 2026:
CVE-2026-42208, a pre-authentication SQL injection (CVSS 9.3), exploited about 36 hours after it became public and listed in CISA's Known Exploited Vulnerabilities catalogue ([LiteLLM blog](https://docs.litellm.ai/blog/cve-2026-42208-litellm-proxy-sql-injection); [CSA](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/04/CSA_research_note_litellm-cve-2026-42208-ai-proxy-sqli_20260430-csa-styled.pdf));
CVE-2026-42271, chained into unauthenticated remote code execution and added to that catalogue on 8 June 2026 ([CSA](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/06/CSA_research_note_LiteLLM_RCE_CVE-2026-42271_20260609-csa-styled.pdf));
access-control and SSRF flaws found by Check Point ([Check Point Research](https://research.checkpoint.com/2026/when-llm-gateways-go-wrong-findings-from-litellm/));
a compromise of its PyPI packages ([CSA](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/09/CSA_research_note_litellm_gateway_default_credentials_20260910-csa-styled.pdf)).

**Portkey** made its gateway fully open source in March 2026. Then **Palo Alto Networks acquired it on 29 May 2026**. The promised open-source 2.0 release reportedly has not shipped (third-party source) ([GlobeNewswire](https://www.globenewswire.com/news-release/2026/03/24/3261574/0/en/Portkey-s-Gateway-is-Now-Fully-Open-Source-Processing-over-1-Trillion-Tokens-Every-Day.html); [Geekflare](https://geekflare.com/open-source/portkey-gateway/)).

| Alternative | Why not |
|---|---|
| LiteLLM | Repeated critical, exploited CVEs; Python sidecar; still lacks our audit schema |
| Portkey | Uncertain open-source future after the acquisition |
| Cloudflare AI Gateway, Kong AI Gateway | Not researched this session |
| AWS-native pieces | Bedrock Guardrails (PII redaction) and invocation logging can *complement* our gateway (background knowledge, not verified) |

**Verdict: Keep.** If any open-source gateway is ever used, run it only on the private network, never with default keys, and with pinned versions and a vulnerability feed.

### Agent runtime: keep orchestration in-house, borrow the adapters

**Current facts.** The Vercel AI SDK is at 7.1, with "durable agents". Vercel plans monthly minor releases and one major release a year ([Vercel blog](https://vercel.com/blog/ai-sdk-7-1)). AI SDK 6 added an agent abstraction, tool-execution approval and MCP support ([Vercel blog](https://vercel.com/blog/ai-sdk-6)). Mastra is an all-in-one framework built on the AI SDK. LangGraph.js targets resumable graphs (secondary sources) ([particula.tech](https://particula.tech/blog/mastra-vs-langgraph-vs-vercel-ai-sdk-typescript-agents)). Anthropic offers Claude Managed Agents, but agent state lives with Anthropic ([Anthropic docs](https://platform.claude.com/docs/en/manage-claude/data-residency)).

| Alternative | Why not |
|---|---|
| Mastra, LangGraph.js | Hide steps we must audit (AI-ASSESS-08); framework churn |
| OpenAI Agents SDK, Claude Agent SDK | Each favours its own vendor; conflicts with multi-provider fallback |
| Claude Managed Agents | State and memory stored at Anthropic in a US workspace; conflicts with residency |

**Verdict: Keep with caveat.** Use the AI SDK's core functions (`generateText`, `streamText`, structured output and provider adapters) as the adapter layer inside our gateway. That saves writing provider adapters by hand. Keep the loop, tool registry, step limits and audit in our own code. Pin the AI SDK major version, because it changes yearly.

### Evals: promptfoo is still fine; add Langfuse for traces

**What changed.** **OpenAI announced on 9 March 2026 that it would acquire promptfoo**, and promised to keep the open-source project going ([OpenAI](https://openai.com/blog/openai-to-acquire-promptfoo)). Whether the deal has closed is **not confirmed**. **ClickHouse acquired Langfuse in January 2026.** Langfuse stays MIT-licensed and self-hostable ([ClickHouse blog](https://clickhouse.com/blog/clickhouse-acquires-langfuse-open-source-llm-observability)).

| Alternative | Why not |
|---|---|
| Braintrust, LangSmith, Arize Phoenix | Not researched this session; LangSmith reportedly self-hosts only on Enterprise |

**Verdict: Keep with caveat.** Keep golden datasets and rubrics in our own repository format, so the eval harness can be swapped if promptfoo drifts toward OpenAI. Add self-hosted Langfuse per region for LLM traces and debugging. **Langfuse is not the compliance audit log.** The authoritative AgentRun record stays in our database and in S3 Object Lock.

---

## Live video and video on demand: both choices hold

### Live classes: LiveKit is still the best fit for AI-led voice classes

**What we use and why.** WebRTC rooms, recording, and an Agents framework for AI voice participants (LMS-CLASS-01/02). LiveKit's SFU (the media server that forwards video between participants) is open source, so we can self-host it in a country if residency requires it.

**Current facts.** LiveKit Cloud's Build plan is free, with 1,000 agent minutes. Ship and Scale include 5,000 and 50,000 agent minutes, then **about $0.01 per agent minute** ([LiveKit pricing](https://livekit.com/pricing)). One snippet showed $0.0012/min, and third parties cite Scale at $500/month. **These conflict; verify on the live page.** The Node.js Agents SDK reached 1.0 in August 2025, using the same `AgentSession` model as Python ([LiveKit docs](https://docs.livekit.io/reference/migration-guides/v0-migration/nodejs/)). A third-party guide says Python still has extra features ([flaviocopes](https://flaviocopes.com/livekit.md)).

| Alternative | Current facts | Why not |
|---|---|---|
| Daily + Pipecat | Main AI-voice rival; price conflicts ($0.004 vs $0.0059 per participant-minute) ([Daily](https://www.daily.co/pricing/video-sdk/)) | Pipecat is Python-first; no self-host media server |
| Agora | Cheapest list price: $3.99 per 1,000 HD video minutes, 10,000 free per month ([Agora](https://www.agora.io/en/pricing/agora-rtc)) | Closed platform; no self-host for residency |
| Twilio Video | **Not being shut down**: the Dec 2026 end-of-life was reversed in Oct 2024 ([Twilio](https://www.twilio.com/en-us/changelog/-twilio-video-will-remain-a-standalone-product)) | No AI-agent framework like LiveKit's |
| Amazon Chime SDK | Chime app ended Feb 2026; SDK features being trimmed ([AWS](https://aws.amazon.com/blogs/messaging-and-targeting/update-on-support-for-amazon-chime)) | Weak long-term signal |
| Zoom Video SDK, 100ms | Not researched | — |

**Verdict: Keep.** Check LiveKit Cloud's region-pinning options before serving EU or Gulf tenants. If Node lags on a feature we need, a Python agent worker is acceptable as a separate process. That is a narrow exception to ADR-008.

### Video on demand: Mux, with a residency escape hatch

**Current facts.** Mux auto-generated captions are free for on-demand video. **Mux DRM has been generally available since November 2025, at $100/month plus $0.003 per play**, and offline DRM arrived in 2026 ([Mux pricing](https://www.mux.com/pricing/video); [Mux changelog](https://www.mux.com/changelog)). Live caption rates conflict across Mux's own pages ($0.024 vs $0.0024 per minute). A November 2026 analysis warns that delivery minutes dominate Mux bills ([activepieces](https://www.activepieces.com/blog/mux-pricing-in-2026-is-cheap-until-delivery-minutes-add-up)).

| Alternative | Current facts | Why not |
|---|---|---|
| Cloudflare Stream | $5 per 1,000 minutes stored, $1 per 1,000 delivered, free encoding ([Cloudflare](https://developers.cloudflare.com/stream/pricing)) | Cheaper, but reportedly no DRM (third-party source) |
| Bunny Stream | Cheapest per GB; DRM $99/month (competitor source) | Captions are a paid add-on; weaker developer experience |
| AWS-native (S3 + MediaConvert + CloudFront) | Not researched | Most residency control, much more engineering |
| api.video | Reportedly blocks new US-incorporated customers (competitor source) | Vendor uncertainty |

**Verdict: Keep.** Mux and Cloudflare store and deliver globally. If a country requires lecture recordings to stay in-country, use an AWS-native pipeline in that region for that cell. Cloudflare Stream is the cost-down option if DRM is never needed.

---

## Recommended changes to the approved architecture

Reversibility: **Easy** = a document or config edit. **Medium** = some code moves. **Hard** = expensive later.

| # | Change | Reason | How reversible |
|---|---|---|---|
| 1 | Record the toolchain pins: TypeScript `~6.0.3`, NestJS 12 as an ESM project, pnpm minimum-release-age kept on with **no exceptions**. Revisit TS 7 when TS 7.1 and typescript-eslint support ship | typescript-eslint 8.76.0 supports only TS <6.1. TS 7.0 has no API. Nest's decorator support on TS 7 is unconfirmed | Easy |
| 2 | Drizzle: write against the 1.0 API only. No `db._query`; use RQBv2. Start on a pinned 1.0 RC or move at 1.0 GA | 1.0 RCs remove the old relational API and change driver decoding | Medium (easy if done now) |
| 3 | Replace "Redis (ElastiCache / Valkey)" with **ElastiCache for Valkey, node-based, `noeviction`** | Valkey is BSD and 20–33% cheaper on ElastiCache. BullMQ needs `noeviction` | Easy |
| 4 | Replace "Terraform / OpenTofu" with **OpenTofu**, kept Terraform-compatible at first | Open governance, state encryption, no IBM licence risk. A Terraform → OpenTofu move is easy, the reverse is not | Easy |
| 5 | Remove App Runner from the compute alternatives. Allow ECS Express Mode to start | App Runner closed to new customers on 30 Apr 2026 | Easy |
| 6 | Change "PostgreSQL 16+" to "the newest Aurora PostgreSQL major with pgvector, chosen in Phase 0". Set `hnsw.iterative_scan` until pgvector 1.0 is on Aurora | Major upgrades are costly later. Iterative scans fix filtered recall | Hard after launch, easy now |
| 7 | Add a "sovereign cell" rule to ADR-003, plus a documented Saudi fallback (GCP Dammam or Oracle) and a Pakistan plan (nearby region now, local provider if the draft law passes) | No hyperscaler region in Pakistan; AWS Saudi still "announced"; Saudi draft makes in-Kingdom storage the default | Medium |
| 8 | Add Claude Platform on AWS as the second Claude path. Enforce Bedrock ZDR with SCPs. Log the inference profile or `inference_geo` in AgentRun | Separate capacity pool for failover; residency audit trail; some models retain data unless blocked | Easy |
| 9 | Write franchise contract wording as "AI processing within [geography]", and budget about +10% for residency-pinned inference | No platform keeps frontier Claude inside one country today | Easy (legal wording) |
| 10 | Use the Vercel AI SDK core as the provider-adapter layer inside our gateway. State that LiteLLM and Portkey are not in the production path | Fewer hand-written adapters; avoids exploited gateway CVEs and an uncertain owner | Easy |
| 11 | Keep promptfoo with datasets in our own format. Add self-hosted Langfuse per region for traces; it is **not** the audit log | promptfoo now belongs to OpenAI. Langfuse is MIT and runs in-region | Easy |
| 12 | Add Next.js operating rules: no authz in middleware alone, 48-hour critical patch target, `next upgrade --ci` in security-only mode, separate Payload admin deployment, shared cache handler | Two critical 2025 CVEs (9.1 and 10.0), one exploited in the wild | Easy |
| 13 | Change ADR-004's small-team fallback from "Auth0" to "managed Keycloak, then WorkOS, then Auth0 (+ Auth0 FGA)" | Auth0's B2B plans are the costliest option at student scale | Easy |
| 14 | Add the RLS rules: `FORCE ROW LEVEL SECURITY`, app role is not the owner and has no `BYPASSRLS`, RLS only for coarse walls, FGA tuple sync through the outbox, column protection by views | Table owners bypass RLS silently; RLS does not hide columns | Easy |

## Open decisions for the owner

| # | Decision | Recommendation |
|---|---|---|
| 1 | First launch country, and therefore the first AWS region | Choose the country first. Then shortlist the nearest AWS regions (for Pakistan and the Gulf, likely UAE or India). Before you commit, confirm Aurora, ElastiCache for Valkey and Bedrock (with the needed Claude models and CRIS profile) in that region |
| 2 | Saudi Arabia: wait for AWS or use another cloud | Do not sign Saudi in-Kingdom commitments until AWS Saudi is generally available. Keep GCP Dammam as the written fallback |
| 3 | Keycloak: self-host on ECS or buy managed hosting | With 6–10 engineers, self-host. But price two managed Keycloak hosts first, because the 0.5–1 FTE estimate is real cost. With fewer than 5 engineers, buy |
| 4 | Aurora or RDS at launch | Aurora, for fast failover in exam windows (99.95%) and Global Database later. Compare the actual price for your region first. RDS is acceptable if budget is tight |
| 5 | Drizzle 1.0 RC now, or 0.45 until GA | Start on a pinned 1.0 RC in Phase 0, since Phase 0 is not production. Move to GA before Phase 1 goes live |
| 6 | Lint stack: ESLint with typescript-eslint on TS 6, or oxlint on TS 7 | Stay on ESLint with typescript-eslint and TS 6. Optionally add TS 7's native `tsc` in CI later for speed |
| 7 | MUI X tier and licence type | Start on the free MIT Data Grid. Buy Pro on a single-application licence only when a real screen needs it |
| 8 | Second AI provider for tutoring | Claude Platform on AWS for capacity failover first. Add a cross-vendor option (for example OpenAI EU) only after it passes our evals. Grading never falls back |
| 9 | Code sandbox: self-host or managed (E2B) | Self-host in the sandbox account, for residency. Use Judge0 if it is maintained, otherwise Lambda with no network |
| 10 | Monthly AI budget ceiling (already open question 3) | Set it before the Phase 2 pilot and include the roughly 10% residency premium |
| 11 | When to move workflows to Temporal | Not now. Move when the first workflow needs multi-week human waits with SLA timers or compensation |

## Facts still unverified — check vendor pages before budgeting

**Identity pricing.** All Auth0, Cognito, WorkOS, Clerk, FusionAuth, Ory, Stytch, Descope and Zitadel prices come from third parties. Our 500k-MAU interpolations are our own estimates. The Keycloak TCO (0.5–1 FTE plus about $5k/month) is one third-party estimate. Managed Keycloak hosting prices were not researched.

**Data and messaging.** EventBridge price ($1.00 vs $0.10 per million). SNS, SQS and MSK Serverless prices (third-party). Aurora vs RDS prices and the ACU price in our region. Whether Aurora supports PostgreSQL 18 (single source). Whether pgvector 1.0 is on Aurora. Supported ElastiCache Valkey versions, and BullMQ behaviour on ElastiCache Serverless. Inngest and Trigger.dev pricing and licences. Turbopuffer and Pinecone limits.

**Frontend and CMS.** Next.js CVEs in 2026, including the August 2026 security release. Whether the OpenNext AWS adapter is generally available. TanStack Start and React Router v8 dates. The current Expo SDK. MUI X features by tier, and MUI v9 RTL behaviour. Payload admin RTL for Urdu, any approval-workflow plugin, and Payload Cloud availability. AG Grid pricing for customer-facing apps.

**Cloud.** AWS Saudi region launch date and code name. All region code names. Fargate prices in Middle East and South Asia regions. Pakistan bill status. Synergy market-share figures (secondary coverage only). OpenTofu adoption numbers (vendor sources). Azure HorizonDB general availability (single source). Grafana Cloud and Sentry data regions near our markets. Sentry pricing. Judge0 maintenance.

**AI and video.** Bedrock model availability per region, especially Middle East and India regions. The "geo-only" Opus 4.7/4.8 statement (from a snippet). Microsoft Foundry's 25–50% non-US premium (from a snippet). Vertex regional premium. Whether OpenAI's promptfoo acquisition closed. Oso's ownership change. LiveKit per-minute rates and region pinning. Daily price conflict. Mux live-caption rate conflict and Mux plan prices. Cloudflare Stream DRM and caption pricing. Cloudflare and Kong AI gateways (not researched).

**Libraries.** Default `numeric` decoding in Drizzle and node-postgres. Whether TS 7 supports legacy decorators with `emitDecoratorMetadata`. Postgres full-text support for Urdu (background knowledge only).

**Not researched at all.** Payments, e-signature, notifications, credentials, LTI tooling, CloudFront/WAF versus Cloudflare, and SIEM options. The approved choices for these layers stand untested by this research.

## Conclusion

The research changes *where IVU's risk sits* more than *what IVU should build with*. In 2025 the worry was that a TypeScript stack might be too immature for a regulated, multi-tenant university. In late 2026 the TypeScript layers are mature. The new risks are elsewhere: tools changing owners (promptfoo, Payload, Portkey), shared open-source infrastructure turning into an attack surface (LiteLLM, React2Shell), and laws in our home region moving faster than cloud regions are built. A pattern runs through the findings. Each time IVU kept a thin, auditable layer under its own control — the AI gateway, the agent runtime, tenant isolation in PostgreSQL, OpenFGA instead of a SaaS — the 2026 news made that choice look better. Each time a choice tied IVU to one geography or one vendor's roadmap, it now needs a fallback written down.

The practical implication is that residency is a product and legal question first, and a technology question second. The architecture can already move a franchise into its own regional cell. What it cannot do is make a frontier AI model process data inside Pakistan or Saudi Arabia, because no vendor offers that today. The founder should settle the first launch country and the residency wording in franchise contracts before Phase 1. Most of the 14 changes above are one-line document edits. That country decision is the one that sets cost, region and contract terms for everything else.
