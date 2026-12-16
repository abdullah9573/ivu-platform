# Backend framework, ORM/data access and monorepo tooling for IVU (as of 16 December 2026)

Method note: Version numbers, release dates and weekly download counts were pulled live from the npm registry (`registry.npmjs.org` / `api.npmjs.org`) on 2026-12-16. They are cited to the npm package page. Download counts are for the last week and include CI and transitive installs, so they measure footprint, not "teams choosing it". Anything I could not verify with a source this session is listed under Gaps or labeled "unverified".

---

## 1. Backend framework: NestJS vs Node alternatives vs other languages

### Takeaway
NestJS 12 (12.0.0 on 2026-08-27; 12.7.0 now) is actively maintained and is still the only mainstream Node framework with built-in DI, modules and guards for a large modular monolith. Its Fastify adapter now bundles Fastify 5.12. Plain Fastify, Hono and Express are healthy but leave you to build the architecture yourself. AdonisJS 7 and Encore.ts are opinionated but have much smaller ecosystems. Spring Boot 4 and .NET 10 LTS are strong enterprise options, but they would mean retraining a TypeScript team.

### Cited Findings

**NestJS (proposed)**
- Latest `@nestjs/core` is 12.7.0 (2026-12-15), with about 26.7M weekly downloads. 12.0.0 was published on 2026-08-27, and `engines.node` is ">= 20". — [npm @nestjs/core](https://www.npmjs.com/package/@nestjs/core)
- InfoQ reported on v12 on 2026-10-19:
  - Core packages are published as ESM, and CommonJS apps keep working via Node's `require(esm)`.
  - It requires Node 20.19+ or 22.12+.
  - `nest new` asks whether to generate a CJS or ESM project. ESM projects default to Vitest and oxlint, and Rspack replaces webpack as the monorepo bundler.
  - `nest upgrade` does not convert existing projects to ESM, Vitest or oxlint.
  - A new `@nestjs/observe` SDK provides traces at the controller and provider level.
  - Route decorators accept a Standard Schema `schema` option (Zod, Valibot, ArkType), while class-validator remains the documented default.
  - Follow-up v12.1 added built-in cookies, CSRF protection and security headers.
  - Preview benchmarks found no meaningful startup or memory gains from ESM. — [InfoQ, NestJS 12](https://infoq.com/news/2026/10/nestjs-12-observability)
- InfoQ: Nest still relies on legacy TypeScript decorators (`experimentalDecorators` / `emitDecoratorMetadata`), and the v12 upgrade bumps TypeScript to v6. — [InfoQ](https://infoq.com/news/2026/10/nestjs-12-observability)
- A breaking change in v12: lifecycle hooks now run in component-hierarchy order rather than registration order. AWS Lambda disables `require(esm)` by default on Node 20/22/24 runtimes, which matters only for serverless deploys. — [besthub.dev summary](https://www.besthub.dev/articles/nestjs-12-esm-core-packages-cjs-compatibility-new-toolchain-defaults-14ba62ea8842) (secondary source); [NestJS migration guide](https://docs.nestjs.com/migration-guide)
- `@nestjs/platform-fastify` (latest) depends on `fastify` 5.12.8, `@fastify/cors` 11.4.3 and `@fastify/middie` 9.3.9. — [npm @nestjs/platform-fastify](https://www.npmjs.com/package/@nestjs/platform-fastify)
- InfoQ mentions an open GitHub issue about Fastify middleware exceptions hanging under Nest 12. — [InfoQ](https://infoq.com/news/2026/10/nestjs-12-observability)

**Plain Fastify**
- `fastify` 5.12.10 (2026-12-15), about 25.4M weekly downloads. 6.0.0-alpha.7 is on a prerelease tag, so a Fastify 6 major is in progress. — [npm fastify](https://www.npmjs.com/package/fastify)

**Hono**
- `hono` 5.0.3 (2026-12-14). 5.0.0 shipped on 2026-12-08, and weekly downloads are about 127.6M. That figure is inflated by transitive use, for example inside other tools. — [npm hono](https://www.npmjs.com/package/hono)

**Express**
- `express` 5.3.0 (2026-10-09), about 227M weekly downloads (mostly transitive or legacy). Express 5.0.0 shipped on 2024-09-10. — [npm express](https://www.npmjs.com/package/express)

**AdonisJS**
- `@adonisjs/core` 7.7.2 (2026-11-30). 7.0.0 shipped on 2026-02-25, and weekly downloads are about 394K. — [npm @adonisjs/core](https://www.npmjs.com/package/@adonisjs/core)

**Encore.ts**
- `encore.dev` 1.58.15 (2026-12-11), about 48K weekly downloads. — [npm encore.dev](https://www.npmjs.com/package/encore.dev)

**Java/Kotlin: Spring Boot**
- Spring Boot 4.0.0 went GA on 2025-11-20 on Spring Framework 7. It keeps a JDK 17 baseline and uses Kotlin 2.2 as its baseline. — [Spring blog](https://spring.io/blog/2025/11/20/spring-boot-4-0-0-available-now/); [Release notes](https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-4.0-Release-Notes)
- 4.1.0 was released on 2026-06-10. It adds Spring gRPC auto-configuration and removes APIs deprecated in 4.0. 4.2 was planned for November 2026. — [Spring blog 4.1](https://spring.io/blog/2026/06/10/spring-boot-4/); [InfoQ](https://infoq.com/news/2026/06/spring-boot-4-1)

**C#/.NET: ASP.NET Core**
- .NET 10 has been LTS since 2025-11-11, with support until November 2028 (36 months). .NET 8 and .NET 9 support ended on 2026-11-10. .NET 11 was scheduled for November 2026, but I could not confirm its release. — [Microsoft .NET 10 announcement](https://devblogs.microsoft.com/dotnet/announcing-dotnet-10/); [.NET support policy](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core); [heise](https://heise.de/-11075047)

**Adoption (Stack Overflow 2026 survey, secondary coverage)**
- The results were published on 2026-10-06.
- ASP.NET Core was 4th in web framework usage at 19.9%, behind Node.js, React and Next.js. Next.js was at 20.6%.
- The web-framework question drew only 10,281 responses, compared with 23,678 in 2025, so treat these numbers with caution.
- JavaScript still leads language usage. — [Stack Overflow blog](https://stackoverflow.blog/2026/10/06/the-results-of-the-2026-developer-survey-are-here/); [Visual Studio Magazine](https://visualstudiomagazine.com/articles/2026/10/06/stack-overflow-2026-survey-vs-code-leads-visual-studio-takes-third.aspx); [commandlinux.com](https://commandlinux.com/statistics/frontend-framework-market-share-react-vue-svelte-angular/); [TechRepublic](https://www.techrepublic.com/article/news-stack-overflow-2026-javascript-rust-python/)

### Inferences
- For a TypeScript team building around 150 requirements across many bounded contexts, NestJS's module, DI, guard and interceptor model maps directly onto per-tenant guards, audit interceptors and module boundaries. Plain Fastify or Hono would need a home-grown equivalent and team conventions to match.
- Hono 5 and Fastify are better suited to edge or small services than to a 10-domain monolith. They could still be used for satellite services, such as a webhook receiver or an exam-proctor socket gateway.
- NestJS 12's ESM default together with Vitest, oxlint and Rspack changes the toolchain for new projects. A greenfield IVU project should start ESM-native rather than CJS to avoid a later migration.
- The p95 ≤ 500 ms target is dominated by database and I/O design, not framework overhead. Every option listed can meet it with Fastify-class HTTP throughput.
- Spring Boot 4 and .NET 10 have stronger built-in enterprise primitives, such as EF Core global query filters, Spring Security and mature decimal types. Switching away from TypeScript would sacrifice end-to-end type sharing with the Next.js frontend and the team's main skill. That is hard to justify unless the team composition changes.

### Gaps
- I did not verify current versions or details for Go (1.26?), Python FastAPI or Django (6.x?) this session. Their latest versions, and the 2026 hiring-market numbers for Java, C#, Go and Python, are unconfirmed.
- I found no independent 2026 performance benchmarks comparing NestJS-on-Fastify, Hono 5 and Fastify 5.
- I found no primary-source details on Hono 5.0 changes, AdonisJS 7 changes or Encore.ts licensing. Encore's cloud platform is commercial, while the framework is open source, but I did not verify this.
- I did not obtain State of JS 2025/2026 backend-framework satisfaction data.
- The official survey.stackoverflow.co/2026 page was not fetched. The figures above come from secondary coverage.

---

## 2. ORM / data access: Drizzle vs Prisma vs Kysely vs TypeORM vs MikroORM

### Takeaway
None of the main ORMs is in a fully settled state:
- **Drizzle:** Stable is still 0.45.x. 1.0 has been in RC since autumn 2026 (rc.6 on 2026-11-20) and carries breaking changes.
- **Prisma:** 7.x (Rust-free, driver adapters) is the stable line. Prisma 8, a ground-up TypeScript rewrite with a new query API, is in RC, yet `npm install prisma` already gives you the RC.
- **Kysely:** 0.29.x, pre-1.0 but stable in practice.
- **TypeORM:** Reached 1.0 in May 2026.
- **MikroORM:** At 7.x.

For RLS with per-transaction `set_config(..., true)`, the query builders (Drizzle, Kysely) are the most direct fit, because you run raw SQL at the start of each transaction.

### Cited Findings

**PostgreSQL mechanism (applies to all options)**
- `set_config(setting_name, new_value, is_local)`: when `is_local` is true, the value applies only to the current transaction, the same as `SET LOCAL`. This is what makes per-transaction tenant context safe with pooled connections. — [PostgreSQL docs, System Administration Functions](https://www.postgresql.org/docs/current/functions-admin.html)

**Drizzle (proposed)**
- npm `latest` is `drizzle-orm` 0.45.4 (2026-10-08), with about 55.1M weekly downloads. `drizzle-kit` is 0.31.11.
- The 1.0 prereleases began on 2025-03-13 (1.0.0-beta.1). They reached 1.0.0-rc.5 on 2026-10-21 and 1.0.0-rc.6 on 2026-11-20.
- Prerelease tags hint at ongoing work. Tag names include "numeric-modes", "codecs" and "effect". — [npm drizzle-orm](https://www.npmjs.com/package/drizzle-orm)
- The 1.0 RCs include breaking changes:
  - rc.1 removed the RQB v1 query API (`db._query`) for Postgres, replacing it with RQBv2.
  - rc.6 changed how drivers configure output decoding.
  - An official v0→v1 upgrade guide exists. — [newreleases rc.1](https://newreleases.io/project/npm/drizzle-orm/release/1.0.0-rc.1); [newreleases rc.6](https://newreleases.io/project/npm/drizzle-orm/release/1.0.0-rc.6); [Drizzle v0→v1 changes](https://orm.drizzle.team/docs/v0-v1-changes)
- RLS support:
  - Declarative `pgPolicy`, `pgRole` and `pgTable.withRLS(...)`; `.enableRLS()` is deprecated in v1.
  - drizzle-kit generates the policy migrations, and roles can be marked `.existing()`.
  - Neon and Supabase helpers are included.
  - The documented session-context pattern wraps queries in `db.transaction`, runs `select set_config('request.jwt.claims', ..., TRUE)` and `set local role ...`, then resets.
  - There is no dedicated first-class `set_config` API. You use the `sql` template. — [Drizzle RLS docs](https://orm.drizzle.team/docs/rls)
- Discussion of RLS patterns and community workarounds: — [GitHub discussion #2450](https://github.com/drizzle-team/drizzle-orm/discussions/2450)

**Prisma**
- Prisma 7.0.0 (2025-11-19) made the Rust-free client the default:
  - A TypeScript/WASM query compiler replaces the Rust engine.
  - Driver adapters (for example `@prisma/adapter-pg`) are now required.
  - Prisma claims a 90% smaller bundle and 3x faster queries (vendor claim).
  - MongoDB was not supported in 7.
- Later 7.x releases:
  - 7.3.0 added a `compilerBuild` option and lets raw queries bypass the compiler and go straight to the driver adapter.
  - 7.4.0 added query-plan caching. — [Prisma 7 changelog](https://www.prisma.io/changelog/2025-11-19); [Prisma 7.3.0 blog](https://www.prisma.io/blog/prisma-orm-7-3-0); [InfoQ Prisma 7 performance](https://www.infoq.com/news/2026/01/prisma-7-performance)
- npm state on 2026-12-16 (anomaly worth noting):
  - The `prisma` CLI's `latest` dist-tag points to **8.0.0-rc.43** (2026-12-11), and `prev` is 7.10.1.
  - `@prisma/client` `latest` is 7.10.1 (2026-10-15).
  - 7.x releases: 7.7.0 (2026-04-07), 7.9.0 (2026-07-20), 7.10.0 (2026-08-25), 7.10.1 (2026-10-15).
  - The 8.0 RCs started around 2026-08-17. — [npm prisma](https://www.npmjs.com/package/prisma); [npm @prisma/client](https://www.npmjs.com/package/@prisma/client)
- Prisma 8 is a "ground-up rebuild", rewritten in TypeScript:
  - It brings contract-based data models, a new query API and a revised migration workflow.
  - PostgreSQL is fully supported, while MySQL, SQLite and MongoDB are Early Access.
  - RCs rc.26–28 changed file layouts and internal tables, so existing RC users need a one-time upgrade.
  - The final release date has slipped: it was expected in October 2026 and is still RC in December.
  - Prisma 7 gets bug and security fixes for 18 months after 8 reaches GA. — [Prisma 8 docs](https://www.prisma.io/docs/v8); [Prisma changelog 2026-12-04](https://www.prisma.io/changelog/2026-12-04); [Is Prisma 8 ready for long-lived production apps](https://www.prisma.io/blog/is-prisma-8-ready-for-long-lived-production-apps); [Prisma release status](https://www.prisma.io/docs/orm/release-status)

**Kysely**
- `kysely` 0.29.9 (2026-11-12), about 33.3M weekly downloads. 0.30.0-beta.3 is on `next`. — [npm kysely](https://www.npmjs.com/package/kysely)

**TypeORM**
- `typeorm` 1.0.0 shipped on 2026-05-19. The latest is 1.1.4 (2026-12-03), with about 7.9M weekly downloads. — [npm typeorm](https://www.npmjs.com/package/typeorm)

**MikroORM**
- `@mikro-orm/core` 7.0.0 shipped on 2026-03-11. The latest is 7.2.14 (2026-12-12), with about 1.8M weekly downloads. — [npm @mikro-orm/core](https://www.npmjs.com/package/@mikro-orm/core)

### Inferences
- **RLS per transaction:**
  - Drizzle and Kysely: `await tx.execute(sql\`select set_config('app.tenant_id', ${id}, true)\`)` as the first statement inside `transaction()`. This is trivial and explicit, and wrapping it in a NestJS request-scoped or AsyncLocalStorage-based "tenant transaction" helper is straightforward.
  - Prisma: per-transaction context requires `$transaction` plus `$executeRaw` for `set_config`, or a client extension. That is workable, but it fights the ORM's connection and transaction abstraction more.
  - TypeORM and MikroORM: can do the same via `queryRunner` / `em.transactional` plus raw SQL.
- **Drizzle risk:** Adopting 0.45 now means a forced migration to 1.0, which drops RQB v1 and changes driver decoding. Adopting the 1.0 RC means running prerelease software in a compliance-heavy system. Plan to start on 1.0 RC or GA, not on 0.45.
- **Prisma risk:** The 7→8 rewrite changes the query API. Choosing Prisma in December 2026 means choosing between 7 (soon in maintenance mode) and 8 (RC, still changing file layouts). The `latest` tag pointing at an RC is unusual and should be pinned explicitly.
- **Kysely:** A conservative choice for a finance ledger with heavy raw SQL. It is pure type-safe SQL with no schema DSL or migrations generator comparable to drizzle-kit, so you pair it with a separate migration tool.
- **TypeORM 1.0** finally reached a stable major, but its history of slow maintenance and decorator-heavy entities makes it less attractive than the others. That is my judgment. MikroORM 7 (Unit of Work, identity map) suits DDD-style domains but has the smallest community of the five.
- **Money:** Whatever the ORM, store ledger amounts as `numeric(p,s)` or integer minor units, and never convert them to JS `number`. Verify each library's default numeric decoding (see Gaps).

### Gaps
- **Numeric/decimal defaults (unverified):** I did not verify each ORM's default handling of PostgreSQL `numeric` this session. The understanding from background knowledge is:
  - node-postgres returns `numeric` as string.
  - Drizzle `numeric` defaults to string, and a "numeric-modes" prerelease tag suggests number/bigint modes are being added.
  - Prisma maps `Decimal` to decimal.js `Prisma.Decimal`.
  - Confirm against current docs before deciding.
- I did not fetch Prisma's official RLS / client-extension guidance for 7.x or 8.x, or whether Prisma 8 adds first-class transaction-scoped session variables.
- **Licensing (unverified):** I did not re-verify this session. All five are believed to be Apache-2.0 or MIT. Prisma's commercial products (Accelerate, Postgres, Compute) are separate from the ORM.
- I did not check open-issue counts or commit-activity metrics on GitHub; the GitHub MCP connection failed and was not used. No stable Drizzle 1.0 GA date was found.

---

## 3. Monorepo tooling: Turborepo vs Nx vs plain pnpm workspaces

### Takeaway
Both are actively maintained:
- **Turborepo:** 2.11.x, with a 3.0 being prepared via "future flags".
- **Nx:** Now at major 24, released 2026-10-21, on a roughly 6-month major cadence.

The licensing scare of 2024 (the paid Powerpack for self-hosted cache) was reversed. Self-hosted Nx remote caching has been free since March 2025, and Vercel's remote cache is free. Turborepo is the lighter fit for a pnpm repo containing a NestJS API and a Next.js app. Nx offers more: generators, module-boundary lint rules and affected graphs.

### Cited Findings

**Turborepo (proposed)**
- `turbo` 2.11.15 (2026-12-15), about 52.0M weekly downloads. — [npm turbo](https://www.npmjs.com/package/turbo)
- Release history:
  - 2.7 (2025-12): devtools for package and task graphs, composable configuration.
  - 2.8 (2026-01-23): local cache shared across git worktrees, plus an agent skill for coding assistants.
  - 2.9 (2026-03-30): performance work and "Future Flags" to opt into 3.0 behavior. The goal is that upgrading to 3.0 is a PR deleting the flags.
  - 2.10 (2026-06-24): task-hashing primitives, with local cache eviction planned to be on by default in 3.0. — [Turborepo 2.7](https://turborepo.dev/blog/turbo-2-7); [2.8](https://turborepo.dev/blog/2-8); [2.9](https://turborepo.dev/blog/2-9); [2.10](https://turborepo.dev/blog/2-10); [GitHub releases](https://github.com/vercel/turborepo/releases)
- Vercel remote cache is free. — [Vercel changelog](https://vercel.com/changelog/free-vercel-remote-cache)

**Nx**
- `nx` 24.1.1 (2026-12-03), about 16.6M weekly downloads. Major release dates: 22.0.0 on 2025-10-22, 23.0.0 on 2026-06-16, 24.0.0 on 2026-10-21. — [npm nx](https://www.npmjs.com/package/nx); [Nx 22 release blog](https://nx.dev/blog/nx-22-release)
- Nx itself is MIT. In 2024, Powerpack (commercial) gated the self-hosted S3, GCS, Azure and filesystem cache plugins.
- A 2025-03-31 update made self-hosted caching free for everyone:
  - Official adapters need a free activation key that is issued automatically.
  - Alternatively, you can implement a cache server from Nx's OpenAPI spec. — [Nx blog: custom runners and self-hosted caching](https://nx.dev/blog/custom-runners-and-self-hosted-caching); [Nx docs self-hosted caching](https://nx.dev/docs/kb/self-hosted-caching); [Introducing Powerpack (2024)](https://nx.dev/blog/introducing-nx-powerpack)
- Nx Cloud pricing currently lists a CI plan "starting at $99/month" with a $0 base fee during beta. Older pages list $19 per active contributor (first 5 free). These numbers may be stale. — [Nx pricing](https://nx.dev/pricing); [older 20.nx.dev pricing](https://20.nx.dev/pricing)

**pnpm**
- `pnpm` 12.29.0 (2026-12-10). — [npm pnpm](https://www.npmjs.com/package/pnpm)
- `next` 16.5.2 (2026-12-15). — [npm next](https://www.npmjs.com/package/next)

### Inferences
- **Turborepo** fits a repo with two or three apps (NestJS API, Next.js web, maybe workers) plus shared packages (types, Zod or Standard Schema contracts, UI). It keeps config minimal and relies on pnpm workspaces for linking.
- **Nx** pays off when you want enforced module boundaries between packages (`@nx/enforce-module-boundaries`), code generators and fine-grained affected detection. That is useful if the IVU monolith is split into many internal libraries per domain. Nx also has a first-party NestJS plugin.
- **Plain pnpm workspaces** (`pnpm -r --filter`) work for a very small repo but lack caching. With 6–10 developers and CI on every PR, task caching is worth having.
- Because NestJS 12 now uses Rspack as its monorepo bundler and has its own "nest monorepo" mode, avoid layering Nest CLI monorepo mode on top of Turborepo or Nx. Use one orchestrator.

### Gaps
- I did not fetch Nx 23 or 24 release notes, so I have no list of headline features for the current Nx major.
- I found no Turborepo 3.0 release or date. As of 2026-12-16, npm `latest` is still 2.11.x.
- I found no current 2026 comparison data, such as State of JS monorepo-tool satisfaction.

---

## 4. TypeScript 6.x vs 7.x and tooling compatibility (typescript-eslint, NestJS decorators, SWC)

### Takeaway
TypeScript 7.0 (native Go port, released 2026-07-08, latest 7.0.2) ships **without a programmatic API**, which Microsoft says comes in 7.1. typescript-eslint 8.76.0 still requires `typescript >=4.8.4 <6.1.0`. Its typescript-estree has started adding optional peers for `@typescript/native` ≥7.1 prereleases. Microsoft's official recommendation is to run both compilers:
- `typescript` aliased to `@typescript/typescript6` (6.0.2), for tooling.
- `@typescript/native` aliased to TypeScript 7, for fast `tsc` type-checking.

NestJS 12 targets TypeScript 6 and legacy decorators.

### Cited Findings
- **TypeScript 7.0:**
  - Released 2026-07-08, with roughly 8–12x faster builds and parallel checking (`--checkers`, default 4).
  - No programmatic API; a "new (and different) API" is expected in 7.1.
  - It adopts the 6.0 defaults (`strict: true`, `module: esnext`, `types: []`) and makes deprecated options hard errors. Removed options include `target: es5`, `moduleResolution: node/node10/classic`, `baseUrl`, `downlevelIteration`, and `esModuleInterop: false`.
  - Recommended dual setup: `"@typescript/native": "npm:typescript@^7.0.2"` and `"typescript": "npm:@typescript/typescript6@^6.0.2"`, explicitly so that tools like typescript-eslint keep working.
  - The page does not mention `experimentalDecorators` or `emitDecoratorMetadata`. — [TypeScript 7.0 announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/); [InfoQ](https://infoq.com/news/2026/08/typescript-7-released/)
- **npm state:**
  - `typescript` latest is 7.0.2 (2026-07-08); the nightly is 7.2.0-dev.20261215.
  - `@typescript/typescript6` 6.0.2 (2026-07-06) has about 20.5M weekly downloads, which shows the dual-install pattern is widely used. — [npm typescript](https://www.npmjs.com/package/typescript); [npm @typescript/typescript6](https://www.npmjs.com/package/@typescript/typescript6)
- **typescript-eslint:**
  - 8.76.0 (2026-12-14) has peerDependencies `typescript: ">=4.8.4 <6.1.0"` and `eslint: ^8.57 || ^9 || ^10`.
  - `@typescript-eslint/typescript-estree` 8.76.0 lists additional peers `@typescript/native: npm:typescript@>=7.1.0-dev.20261009.1 || >=7.1.0-beta <7.1.0-dev` and `tsrs: >=7.1.0-beta.tsrs2`. This indicates experimental TS 7.1-API support in progress. — [npm typescript-eslint](https://www.npmjs.com/package/typescript-eslint); [npm @typescript-eslint/typescript-estree](https://www.npmjs.com/package/@typescript-eslint/typescript-estree)
- **Oxc alternative:** Oxc's type-aware linting (tsgolint, built on TS 7) went stable on 2026-07-22, tracking TS 7.0.2. It covers 59 of typescript-eslint's 61 type-aware rules and runs 12–18x faster than ESLint with typescript-eslint on large codebases (vendor benchmark). — [Oxc blog](https://oxc.rs/blog/2026-07-22-type-aware-linting-stable)
- **NestJS 12:** Uses legacy decorators, the upgrade moves to TypeScript 6, and ESM projects default to oxlint. — [InfoQ NestJS 12](https://infoq.com/news/2026/10/nestjs-12-observability)
- **SWC:** `@swc/core` 1.16.31 (2026-12-15) is actively maintained. — [npm @swc/core](https://www.npmjs.com/package/@swc/core)

### Inferences
- **Late-2026 practice for a NestJS + Next.js monorepo:**
  1. Install both compilers per Microsoft's alias recipe.
  2. Use `tsc` from TS 7 (`@typescript/native`) for CI type-checking speed.
  3. Keep `typescript` = 6.0 for typescript-eslint, Nest CLI, ts-jest and similar tools.
  4. Use SWC (or Rspack with SWC) to transpile Nest code, preserving decorator metadata.
  5. Either keep ESLint with typescript-eslint on TS 6, or switch to oxlint with type-aware rules on TS 7.

  Nest 12's own ESM template already defaults to oxlint, which points toward option (b).
- `emitDecoratorMetadata` is what Nest's DI relies on to read constructor parameter types. SWC supports it with `decoratorMetadata: true`, so transpilation does not depend on the TypeScript compiler version.
- **Risk:** TS 7 could someday drop legacy decorators. Nothing found says it has. Revisit when TS 7.1 and its API ship and typescript-eslint 9 (or a TS7-compatible 8.x) lands.
- Starting greenfield on TS 6 semantics (strict, ESM, `moduleResolution: bundler/nodenext`, no `baseUrl`) makes the code forward-compatible with TS 7 at no cost.

### Gaps
- I could not confirm from a primary source whether TS 7.0's checker fully supports `experimentalDecorators` and `emitDecoratorMetadata` emit. The TS 7 announcement does not mention them.
- I found no official NestJS statement on TS 7 support.
- I found no typescript-eslint announcement giving a date for TS 7 / 7.1 support. The only evidence is the prerelease peer ranges in typescript-estree 8.76.0.
