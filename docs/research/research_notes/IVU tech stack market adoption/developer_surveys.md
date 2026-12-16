# What professional developers use: developer surveys 2025–2026, compared with the IVU stack

Scope: hard adoption numbers for each IVU layer (TypeScript, Node.js, NestJS, Next.js/React, MUI, PostgreSQL, Drizzle, Redis/Valkey, pnpm + Turborepo, Docker, AWS, Terraform/OpenTofu, GitHub Actions) and the main alternatives, split by professional status and experience where the data allows. Research date: 2026-12-16.

Method note: the State of JS 2025 and State of React 2025 numbers below were pulled directly from the Devographics public GraphQL API (`https://api.devographics.com/graphql`), the API behind the official results sites. Sentiment and years-of-experience splits were computed from that API's facet data. The JetBrains 2025 numbers were computed from JetBrains' official raw data release (`RawData.zip`, 24,534 respondents), using the supplied `weight` column. Where a number is my own calculation from raw data, it is marked "(computed)".

**Source profiles and biases (read first)**
- **Stack Overflow 2026** (survey ran 23 June to 5 Aug 2026, results published 6 Oct 2026). About 30.9k valid responses in total, but only about 10–14k answered the technology questions (languages n=14,099; web frameworks n=10,281; databases n=12,061; cloud and tools n=10,889). The public data page gives only an "all respondents" split. It shows respondent counts by experience (1–5y n=3,304; 6–15y n=4,649; 16+y n=5,296) but no per-technology breakdown. That means 2026 respondents skew senior: 16+ years is the largest group. The sample is much smaller than in 2025, roughly half. — [SO 2026 data](https://survey.stackoverflow.co/2026/technology/data); [SO blog, results](https://stackoverflow.blog/2026/10/06/the-results-of-the-2026-developer-survey-are-here/)
- **Stack Overflow 2025**: about 49k respondents, with a "professional developers" split published. — [SO 2025 technology](https://survey.stackoverflow.co/2025/technology)
- **JetBrains State of Developer Ecosystem 2025**: 24,534 respondents (April–June 2025), weighted by geography, employment, language and JetBrains product use. JetBrains notes that its own users may be over-represented. The JavaScript and TypeScript questions went to a subsample (about 2,600 respondents). No 2026 edition had been published at research time. — [JetBrains DevEco 2025](https://devecosystem-2025.jetbrains.com/); [methodology](https://lp.jetbrains.com/developer-ecosystem-2025-methedology/); [raw data](https://resources.jetbrains.com/storage/products/research/DevEco2025/RawData.zip)
- **State of JS 2025**: 13,002 responses (24 Sep to 10 Nov 2025; results published Feb 2026). Self-selected and JS-enthusiast. However, this is not a junior sample: 53.2% have 10+ years of experience (computed). Job titles: "senior engineer" 10.3%, "software engineer" 17.0% (computed, n=8,400). The "used" bucket means "have used", not "use now". — [State of JS 2025 about](https://2025.stateofjs.com/en-US/about/); [Devographics API](https://api.devographics.com/graphql)
- **State of React 2025**: 3,760 responses, so a small sample. 21.4% have 0–4 years of experience and 34.3% have 5–9 years (computed). — [State of React](https://stateofreact.com)
- **npm downloads** measure CI, bot and AI-agent installs, not developers. In 2026, downloads across the whole registry inflated roughly 4x year on year. For example, `express` went from 58.3M a week (8–14 Dec 2025) to 227.5M a week (8–14 Dec 2026), and `typescript` monthly downloads went from 418M (Dec 2025) to 1,821M (Nov 2026). Compare packages relatively, within the same week, not in absolute terms. — [npm downloads API](https://api.npmjs.org/downloads/point/last-week/express)

---

## 1. Stack Overflow Developer Survey 2026 and 2025: languages, frameworks, databases, cloud, tools

### Takeaway
On every layer where Stack Overflow asks, the IVU stack matches the mainstream professional default:
- **Languages:** JS/TS (62% JS, 43.8% TS used in 2026).
- **Runtime and UI:** Node.js (46.4%, the #1 "web framework") and React (41.5%, #2).
- **Database:** PostgreSQL (57.9%, #1 for the 3rd+ year, 62.3% admired).
- **Other layers:** Redis (28.3%), AWS (41.8%, #1 cloud), Docker (59.1% in 2026; 73.8% of professionals in 2025) and Terraform (18.3%, the IaC leader).

NestJS is a niche choice by usage (5.8% in 2026, 7.4% of professionals in 2025), but it is well admired (46.3%, on par with Node and React). Next.js is the most-used meta-framework (20.6%), but it has the lowest admiration in its peer group (39.3%).

### Cited Findings

**Stack Overflow 2026, all respondents (used / desired / admired)** — [SO 2026 technology data](https://survey.stackoverflow.co/2026/technology/data)

Languages (n=14,099):

| Language | Used | Desired | Admired |
|---|---|---|---|
| JavaScript | 62.0% | 27.8% | 42.0% |
| Python | 58.0% | 33.4% | 50.6% |
| TypeScript | 43.8% | 27.5% | 53.0% |
| Java | 27.6% | 13.1% | 38.5% |
| C# | 27.1% | 16.5% | 50.0% |
| Rust | 18.0% | 26.3% | 67.4% |
| Go | 16.5% | 17.7% | 49.5% |

Web frameworks (n=10,281):

| Framework | Used | Desired | Admired |
|---|---|---|---|
| Node.js | 46.4% | 24.1% | 46.1% |
| React | 41.5% | 24.2% | 46.7% |
| Next.js | 20.6% | 11.4% | 39.3% |
| ASP.NET Core | 19.9% | 13.8% | 58.0% |
| FastAPI | 18.5% | 13.5% | 51.3% |
| Vue.js | 17.2% | 13.4% | 47.2% |
| Angular | 16.0% | 10.4% | 42.1% |
| Express | 15.6% | 8.0% | 39.8% |
| Spring Boot | 12.8% | 8.6% | 50.2% |
| Flask | 12.5% | 7.1% | 38.1% |
| Django | 11.3% | 8.2% | 43.8% |
| Svelte | 7.8% | 9.9% | 59.4% |
| Laravel | 7.6% | 5.4% | 45.2% |
| NestJS | 5.8% | 4.7% | 46.3% |

Databases (n=12,061):

| Database | Used | Desired | Admired |
|---|---|---|---|
| PostgreSQL | 57.9% | 43.9% | 62.3% |
| SQLite | 42.1% | 28.8% | 56.4% |
| MySQL | 35.1% | 15.3% | 38.2% |
| Redis | 28.3% | 20.5% | 51.0% |
| MongoDB | 19.0% | 11.4% | 38.5% |
| Valkey | 5.0% | 5.7% | 56.2% |

Cloud platforms (n=10,889):

| Platform | Used | Desired | Admired |
|---|---|---|---|
| AWS | 41.8% | 24.1% | 45.8% |
| Azure | 25.1% | 13.7% | 43.2% |
| Cloudflare | 24.6% | 16.7% | 53.2% |
| Google Cloud | 24.5% | 13.9% | 42.6% |
| Vercel | 10.7% | 5.7% | 39.2% |

Tools (n=10,889):

| Tool | Used | Desired | Admired |
|---|---|---|---|
| Docker / Docker Compose | 59.1% | 38.4% | 58.9% |
| npm | 54.6% | 21.7% | 37.9% |
| Vite | 28.1% | 18.1% | 56.5% |
| Kubernetes | 26.0% | 21.6% | 53.5% |
| pnpm | 19.0% | 11.3% | 49.3% |
| Terraform | 18.3% | 13.0% | 45.7% |
| Yarn | 16.7% | 5.6% | 27.3% |
| Bun | 8.7% | 6.8% | 45.3% |
| OpenTofu | 3.6% | 4.7% | 61.1% |

**Stack Overflow 2025, all respondents vs professional developers (used)** — [SO 2025 technology](https://survey.stackoverflow.co/2025/technology)

Question sizes: languages 31,771 all / 24,759 professionals; web frameworks 23,678 / 19,460; databases 26,083 / 21,126; cloud 24,473 / 20,070.

| Layer | Technology | All | Professional |
|---|---|---|---|
| Languages | JavaScript | 66.0% | 68.8% |
| | Python | 57.9% | 54.8% |
| | TypeScript | 43.6% | 48.8% |
| | C# | 27.8% | 29.9% |
| | Java | 29.4% | 29.6% |
| | Go | 16.4% | 17.4% |
| Web frameworks | Node.js | 48.7% | 49.1% |
| | React | 44.7% | 46.9% |
| | jQuery | 23.4% | 24.1% |
| | Next.js | 20.8% | 21.5% |
| | ASP.NET Core | 19.7% | 21.3% |
| | Express | 19.9% | 20.3% |
| | Angular | 18.2% | 19.8% |
| | Vue | 17.6% | 18.4% |
| | Spring Boot | 14.7% | 15.6% |
| | FastAPI | 14.8% | 15.1% |
| | Flask | 14.4% | 13.2% |
| | Django | 12.6% | 11.7% |
| | Laravel | 8.9% | 9.3% |
| | NestJS | 6.7% | 7.4% |
| Databases | PostgreSQL | 55.6% | 58.2% |
| | MySQL | 40.5% | 39.6% |
| | SQLite | 37.5% | 36.9% |
| | Redis | 28.0% | 30.7% |
| | MongoDB | 24.0% | 24.3% |
| | Valkey | 2.4% | 2.5% |
| Cloud | AWS | 43.3% | 45.9% |
| | Azure | 26.3% | 27.2% |
| | GCP | 24.6% | 24.3% |
| Tools | Docker | 71.1% | 73.8% |
| | npm | 56.8% | 59.3% |
| | Kubernetes | 28.5% | 30.1% |
| | Vite | 25.4% | 27.2% |
| | Yarn | 21.1% | 23.1% |
| | Terraform | 17.8% | 18.7% |
| | pnpm | 13.4% | 14.2% |
| | Bun | 5.5% | 5.6% |

**2025 to 2026 trend (all respondents)** — [SO 2025](https://survey.stackoverflow.co/2025/technology); [SO 2026](https://survey.stackoverflow.co/2026/technology/data)

| Moving | Technology | 2025 → 2026 |
|---|---|---|
| Up | pnpm | 13.4% → 19.0% |
| Up | Valkey | 2.4% → 5.0% |
| Up | PostgreSQL | 55.6% → 57.9% |
| Up | FastAPI | 14.8% → 18.5% |
| Up | Vite | 25.4% → 28.1% |
| Up | Bun | 5.5% → 8.7% |
| Down | Express | 19.9% → 15.6% |
| Down | MySQL | 40.5% → 35.1% |
| Down | MongoDB | 24.0% → 19.0% |
| Down | Yarn | 21.1% → 16.7% |
| Flat | TypeScript | 43.6% → 43.8% |
| Flat | Next.js | 20.8% → 20.6% |
| Flat | Terraform | 17.8% → 18.3% |

Two notes on these deltas:
- The samples differ in size and make-up. The 2026 sample is about half the 2025 size and skews more senior.
- The Docker drop (71.1% → 59.1%) coincides with a renamed answer option ("Docker / Docker Compose") and a different base. Treat it with caution.

**Other 2026 headlines.** JavaScript has been the #1 language for 12+ consecutive years. 49% of developers want to work with Claude next year, versus 32% for OpenAI. — [SO 2026 technology](https://survey.stackoverflow.co/2026/technology); [SO blog](https://stackoverflow.blog/2026/10/06/the-results-of-the-2026-developer-survey-are-here/)

### Inferences
- **Professionals use the IVU stack slightly more than all respondents do.** In 2025, professional developers over-indexed versus all respondents on TypeScript (+5.2 pts), React (+2.2), PostgreSQL (+2.6), Redis (+2.7), AWS (+2.6) and Docker (+2.7). So "professional" usage leans toward the IVU stack, not away from it.
- **NestJS and Express.** NestJS is the minority choice among Node backend frameworks. The relevant comparison is NestJS versus raw Express (15.6%) or "plain Node.js". Raw Express is losing share and has a low admired score (39.8%), while NestJS's admired score (46.3%) is in line with React and Node.
- **Strongest-consensus layers.** PostgreSQL has the strongest consensus of any layer: highest usage, highest desire (43.9%) and among the highest admiration (62.3%).
- **Redis vs Valkey.** Valkey is small (5%) but doubled year on year and has a higher admired score than Redis (56.2% vs 51.0%). Because Valkey is wire-compatible with Redis, "Redis/Valkey" maps onto the mainstream Redis share (about 28–31%).
- **Terraform vs OpenTofu.** Terraform is the IaC mainstream at about 18%. OpenTofu is small (3.6%) but has the highest admired score in the tools list (61.1%).

### Gaps
- Stack Overflow 2026 does not publish a professional-developer split or per-technology splits by years of experience on its public pages. Only header counts by experience are shown. The 2025 survey also has no per-technology years-of-experience split on the public pages.
- I could not retrieve Stack Overflow 2025 admired/desired figures; the page truncated and the admired-and-desired URL returned 404.
- GitHub Actions is not in the Stack Overflow tools lists that I retrieved, and I found no 2025–2026 Stack Overflow figure for it.
- Turborepo and Nx are not asked about in Stack Overflow.

---

## 2. JetBrains State of Developer Ecosystem 2025: JS/TS backend frameworks, meta-frameworks, package managers, monorepo tools, databases, by experience

### Takeaway
In JetBrains' weighted, broader-than-enthusiast sample:
- Express is the most-used JS backend framework (41.7%), and NestJS is a clear #2 (15.1%; 15.5% among employed).
- Next.js is used by 42.3% of JS/TS developers.
- pnpm is used by 24.5%, behind npm (78.6%) and Yarn (30.4%).
- Turborepo (5.2%) and Nx (5.1%) are both small. Half of JS/TS developers use no monorepo tool, and about 66% of those with 16+ years use none.
- PostgreSQL (49.5%) narrowly leads MySQL (49.1%) overall, and leads clearly among experienced developers (57.5% vs 42.1% at 16+ years).

### Cited Findings
- Sample: 24,534 respondents, April–June 2025, weighted. JetBrains states that "PostgreSQL edges MySQL out as the most popular database" and that TypeScript showed one of the most dramatic rises in usage over five years. The Language Promise Index ranks TypeScript, Rust and Go as the most promising languages. — [JetBrains DevEco 2025 tools and trends](https://devecosystem-2025.jetbrains.com/2025/tools-and-trends); [The Register](https://www.theregister.com/2025/10/21/massive_jetbrains_dev_survey); [heise](https://heise.de/-10771317)

**Experience groups used in the tables below.** All figures in this section are weighted percentages computed from the [JetBrains raw data](https://resources.jetbrains.com/storage/products/research/DevEco2025/RawData.zip). Columns:
- **All**: all respondents who answered the question.
- **0–5y**: up to 5 years of professional coding experience.
- **6–10y**: 6–10 years.
- **16+y**: more than 16 years. The 11–15 years group was not separated out, so it is not shown.
- **Empl.**: employed or self-employed respondents.

**JS backend frameworks** ("regularly use", n=2,654 unweighted JS/TS respondents) (computed):

| Framework | All | 0–5y | 6–10y | 16+y | Empl. |
|---|---|---|---|---|---|
| None | 44.6% | | | 52.3% | |
| Express | 41.7% | 49.5% | 36.8% | 36.4% | 40.2% |
| Nest | 15.1% | 16.9% | 16.6% | 10.1% | 15.5% |
| Fastify | 5.5% | | | | 6.1% |
| Koa | 4.3% | | | | |
| AdonisJS | 2.0% | | | | |

**JS frontend frameworks** (n=2,655) (computed):

| Framework | All | 0–5y | 6–10y | 16+y |
|---|---|---|---|---|
| React | 63.8% | 67.8% | 59.6% | 53.7% |
| Vue | 33.3% | | | |
| Angular | 20.4% | | | 25.5% |
| Svelte | 5.9% | | | |
| htmx | 4.5% | | | |

**Meta-frameworks** (n=2,670) (computed):

| Framework | All | 0–5y | 6–10y | 16+y | Empl. |
|---|---|---|---|---|---|
| None | 46.1% | | | 57.2% | |
| Next.js | 42.3% | 50.1% | 39.5% | 29.5% | 40.4% |
| Nuxt | 10.2% | | | | |
| Astro | 6.9% | | | | |
| SvelteKit | 5.6% | | | | |
| Remix | 4.0% | | | | |

**Package managers** (n=2,621) (computed):

| Package manager | All | 0–5y | 6–10y | 16+y | Empl. |
|---|---|---|---|---|---|
| npm | 78.6% | | | | |
| Yarn | 30.4% | | | | |
| pnpm | 24.5% | 25.8% | 29.4% | 17.7% | 26.0% |
| Bun | 7.3% | | | | |

**Monorepo tools** (n=2,604) (computed):

| Tool | All | 0–5y | 6–10y | 16+y | Empl. |
|---|---|---|---|---|---|
| None | 50.5% | | | 65.9% | |
| npm workspaces | 26.9% | | | | |
| pnpm workspaces | 17.3% | | 23.0% | | |
| Yarn workspaces | 9.1% | | | | |
| Turborepo | 5.2% | | 7.2% | | 5.7% |
| Nx | 5.1% | | 7.3% | | 5.8% |
| Lerna | 2.5% | | | | |

**JS runtimes** (n=2,602) (computed): Node.js 83.8%, Bun 8.1%, Deno 5.3%.

**Databases** (all developers, n=23,254) (computed):

| Database | All | 0–5y | 6–10y | 16+y | Empl. |
|---|---|---|---|---|---|
| PostgreSQL | 49.5% | 44.8% | 54.2% | 57.5% | 53.2% |
| MySQL | 49.1% | 52.0% | | 42.1% | |
| SQLite | 30.9% | | | | |
| Redis | 29.2% | 24.2% | 38.3% | | 33.4% |
| MongoDB | 27.5% | 30.6% | | 22.8% | |
| SQL Server | 18.3% | | | | |
| DynamoDB | 10.6% | | | | |

**Languages used** (all developers, n=24,534) (computed):

| Language | All | 0–5y | 6–10y | 16+y | Empl. |
|---|---|---|---|---|---|
| JavaScript | 60.6% | | | | |
| Python | 57.5% | | | | |
| TypeScript | 41.7% | 36.6% | 46.1% | 48.4% | 45.0% |

Primary language (computed): TypeScript 21.9% (24.0% among employed; 24.6% at 6–10y), JavaScript 25.9%.

**Kubernetes** (DevOps subsample, n=6,845) (computed): 36.6% use it in production and 42.0% do not use it.

### Inferences
- **Experienced developers are more conservative and simpler in tooling.** Developers with 16+ years use Next.js, Express, NestJS, pnpm and monorepo tools less than mid-career developers. They are more likely to answer "None" for backend frameworks, meta-frameworks and monorepo tools. They over-index on PostgreSQL, Angular and SQL. This partly reflects non-JS-primary seniors (Java, C#) answering the JS subsection.
- **Mid-career developers (6–10y) are the heaviest users of the IVU-style tooling.** pnpm (29.4%), Turborepo (7.2%), Nx (7.3%), Redis (38.3%) and Nest (16.6%) all peak in this group.
- **NestJS is the market-standard "structured" Node framework.** It holds about 15% of JS developers in JetBrains versus about 6–7% in Stack Overflow, because JetBrains' base is JS developers only, not all developers.
- **pnpm + Turborepo is a minority setup.** It is a fast-growing one, but the "market standard" monorepo setup is still plain npm or pnpm workspaces, or no monorepo at all.

### Gaps
- JetBrains 2025 has no ORM question for JS/TS, and no Drizzle, Prisma or TypeORM data.
- JetBrains 2025 has no generic CI/CD (GitHub Actions), cloud-provider or IaC question in the raw columns I searched. The only cloud statement is that AWS leads, with Azure and GCP each at "approximately one-quarter".
- The JetBrains `weight` column is designed for the whole sample. Applying it to the JS subsample (about 2.6k) is my choice, and the published report's charts may differ slightly.
- No JetBrains 2026 edition had been published at research time.

---

## 3. State of JavaScript 2025 and State of React 2025: usage and satisfaction

### Takeaway
Among about 13k experienced JS developers:
- **Backend:** Express (80.8% have used it) and NestJS (32.0%) dominate. Hono has the best sentiment (net +63).
- **Meta-frameworks:** Next.js is near-universal (59.3%) but its sentiment has collapsed to net +6.7 (35% positive, 28% negative). Astro, SvelteKit and TanStack Start lead on satisfaction.
- **Testing and build:** Vitest (54%, net +65), Playwright (50%, net +54) and Vite (84.6%, net +65) are the clear consensus picks.
- **UI libraries** (State of React): MUI is still as widely used as shadcn/ui (57.7% vs 56.5% have used them), but sentiment has flipped decisively. MUI is net −0.8 (24% positive, 25% negative) versus shadcn/ui at net +45.5.
- **ORMs (Drizzle, Prisma, TypeORM, Kysely):** not asked about in either 2025 survey.

### Cited Findings

**Survey basics.** State of JS 2025: 13,002 responses. 40% of respondents write only TypeScript (2024: 34%; 2022: 28%). — [State of JS 2025 about](https://2025.stateofjs.com/en-US/about/); [InfoQ](https://www.infoq.com/news/2026/03/state-of-js-survey-2025)

**State of JS 2025: % who have used each tool, and sentiment among users** (computed from the [Devographics API](https://api.devographics.com/graphql); the official charts are at [2025.stateofjs.com](https://2025.stateofjs.com/en-US/libraries/back-end-frameworks/)). Sentiment columns are the % positive and % negative among users who gave a sentiment; "Net" is positive minus negative.

| Category | Tool | Used | Positive | Negative | Net |
|---|---|---|---|---|---|
| Backend | Express | 80.8% | 46.2% | 10.7% | +35.5 |
| | NestJS | 32.0% | 47.5% | 17.0% | +30.6 |
| | Fastify | 20.3% | 50.7% | 7.9% | +42.8 |
| | Hono | 15.5% | 67.0% | 3.5% | +63.4 |
| | tRPC | 12.3% | | | +42.8 |
| Meta-frameworks | Next.js | 59.3% | 35.1% | 28.4% | +6.7 |
| | Astro | 27.7% | 66.8% | 4.3% | +62.5 |
| | Nuxt | 23.8% | | | +40.8 |
| | SvelteKit | 17.8% | | | +53.6 |
| | Remix | 14.3% | | | +21.6 |
| Front-end | React | 84.8% | | | +31.5 |
| | Vue | 52.8% | | | +46.3 |
| | Angular | 48.4% | | | −2.6 |
| | Svelte | 27.5% | | | +50.5 |
| Testing | Jest | 75.2% | 37.2% | 19.7% | +17.5 |
| | Vitest | 54.0% | 66.6% | 1.5% | +65.1 |
| | Playwright | 50.3% | 58.0% | 3.7% | +54.3 |
| | Cypress | 47.4% | | | +7.7 |
| Build | Webpack | 87.2% | | | −27.1 |
| | Vite | 84.6% | | | +64.8 |
| | Turbopack | 28.9% | | | +17.0 |

Notes on the table:
- The official page text says: "Express is still the leader in terms of usage, even if Nest is progressing at a nice clip". It names Hono, Nitro and ElysiaJS as the satisfaction leaders. Back-end frameworks had not been surveyed for three years before this edition. — [State of JS 2025 back-end](https://2025.stateofjs.com/en-US/libraries/back-end-frameworks/)
- Published secondary figures match these: Vite 84%, Webpack 87%, Next.js 59%. — [InfoQ](https://www.infoq.com/news/2026/03/state-of-js-survey-2025); [Strapi summary](https://strapi.io/blog/state-of-javascript-2025-key-takeaways)

**Monorepo tools** (multi-select, n=10,251) (computed):

| Tool | Share |
|---|---|
| pnpm (workspaces) | 38.4% |
| None | 29.8% |
| npm workspaces | 20.8% |
| Turborepo | 16.8% |
| Nx | 16.4% |
| Yarn workspaces | 13.1% |
| Bun | 11.0% |
| Lerna | 7.7% |

**Runtimes** (n=11,141) (computed): Node 90.3%, Bun 20.8%, Cloudflare Workers 11.6%, Deno 11.1%.

**Libraries** (n=10,849) (computed): Zod 48.2% is the most-used utility library.

**JS vs TS balance** (n=10,934) (computed): 39.9% write 100% TypeScript, and a further 27.2% are at the next-highest TS bucket. So about 67% write mostly or only TypeScript. Only 6.0% write pure JavaScript.

**Usage by years of experience** (State of JS 2025, % "have used") (computed):

| Tool | 0–4y | 5–9y | 10–14y | 15–19y | 20–24y | 25–29y | 30+y |
|---|---|---|---|---|---|---|---|
| NestJS | 31.1% | 37.4% | 34.7% | 29.7% | 25.3% | 20.0% | 13.7% |
| Express | 74.5% | 82.2% | 83.9% | 84.5% | 81.9% | 77.1% | 72.5% |
| Next.js | 63.4% | 64.9% | 60.5% | 56.2% | 55.8% | 48.8% | 34.0% |
| Vitest | 47.0% | 56.5% | 58.8% | 56.4% | 55.4% | 48.2% | 41.6% |
| Jest | 60.7% | 76.0% | 81.6% | 80.9% | 81.1% | 75.0% | 66.7% |
| Angular | 29.8% | 44.8% | 55.4% | 59.1% | 59.2% | 57.7% | 49.6% |
| React | 85.8% | 87.6% | 87.1% | 85.9% | 83.5% | 80.1% | 71.0% |
| Hono | 18.4% | 18.0% | 14.9% | 13.3% | 12.8% | 11.4% | 8.6% |
| Fastify | 14.9% | 21.5% | 21.9% | 21.3% | 21.0% | 19.9% | 16.2% |

**State of React 2025** (n=3,760; computed from the [Devographics API](https://api.devographics.com/graphql)). Sentiment as in the State of JS table.

| Category | Tool | Used | Positive | Negative | Net |
|---|---|---|---|---|---|
| Component libraries | MUI | 57.7% | 24.3% | 25.2% | −0.8 |
| | shadcn/ui | 56.5% | 51.1% | 5.6% | +45.5 |
| | Radix | 47.6% | | | +41.9 |
| | Ant Design | 27.9% | | | +2.1 |
| | Chakra UI | 21.3% | | | +11.0 |
| | React Aria | 20.4% | | | +34.9 |
| | Mantine | 13.2% | | | +31.4 |
| Frameworks and routing | Next.js | 80.4% | | | +12.6 |
| | React Router | 72.8% | | | +29.9 |
| | create-vite | 53.9% | | | |
| | Astro | 27.8% | | | +52.4 |
| | Remix | 24.0% | | | +28.2 |
| | TanStack Start | 15.1% | 55.9% | 4.2% | +51.7 |
| Data loading | TanStack Query | 68.2% | | | +60.7 |
| | tRPC | 18.4% | | | +42.6 |

Other State of React 2025 questions (multi-select) (computed):
- **Backend language** (n=2,650): TypeScript 75.2%, JavaScript 51.9%, Python 26.6%, Java 22.3%, PHP 20.0%, Go 18.9%, .NET 16.6%.
- **Hosting** (n=2,577): Vercel 61.6%, AWS 50.0%, Azure 19.2%, Google Cloud 14.0%.
- **Other services** (n=2,386): Prisma 36.5%, Redis 31.3%, Supabase 33.3%. These are the only ORM-adjacent figures in the 2025 Devographics surveys.
- **Auth** (n=2,153): Auth0 38.2%, Auth.js 36.1%, Clerk 17.5%.

### Inferences
- **MUI is "established but disliked".** Its usage is still at parity with shadcn/ui, but users no longer rate it positively, and shadcn/ui plus Radix/headless components have the momentum. For IVU, MUI is defensible as an enterprise, accessible and complete component set, but it is no longer the "enthusiast default". The npm data in section 4 shows the same pattern.
- **Next.js is the usage standard but has the satisfaction problem.** It is not a niche bet: about 59–80% of JS/React developers have used it. But the negative-sentiment share (28% in State of JS) is the highest among major meta-frameworks after Angular-era tools.
- **NestJS sentiment is OK, not great.** Net +30.6 is similar to React (+31.5) and Express (+35.5), below Fastify and Hono. Usage peaks among 5–14-year developers.
- **The testing consensus has moved to Vitest + Playwright.** Experienced developers still have the most Jest exposure, which reflects legacy codebases.
- **State of JS is not junior-skewed.** It skews enthusiast but has a majority of 10+-year developers, so its sentiment numbers are reasonable proxies for experienced JS developers.

### Gaps
- No State of JS 2025 or State of React 2025 question on ORMs (Drizzle, Prisma, TypeORM, Kysely). Drizzle is absent from both. The only survey signal is "Prisma 36.5%" in State of React's other-services list.
- No 2026 editions of State of JS or State of React were found at research time. State of JS 2025 results were published Feb 2026; the 2026 survey normally runs in autumn with results early the following year.
- In 2025, Turborepo and Nx sentiment were not asked about; monorepo tools were a multi-select usage question only.
- Mantine had a small user base (13.2% used, n≈363 sentiment answers), so its sentiment is noisy.

---

## 4. npm weekly downloads (8–14 Dec 2026, with the same week of 2025 for trend)

### Takeaway
All packages grew in 2026 because of registry-wide inflation: Express grew about 3.9x and TypeScript about 4x. Relative to that baseline, the clear outperformers are:
- Hono (about 24x), shadcn (about 31x), Drizzle (about 18x) and Vitest (about 10x).
- Turborepo (about 7.6x) and Fastify (about 7.4x).

The underperformers are Jest (1.9x), Nx (2.1x), MUI (2.4x), TypeORM (2.6x) and Prisma (3.8x, roughly flat in relative terms). Drizzle now has about 2x Prisma's weekly downloads, and Turbo has about 3x Nx's.

### Cited Findings
Weekly downloads from the npm registry API. Endpoints: `https://api.npmjs.org/downloads/point/last-week/<pkg>` and `.../point/2025-12-08:2025-12-14/<pkg>`. — [npm downloads API](https://api.npmjs.org/downloads/point/last-week/@nestjs/core)

| Package | 8–14 Dec 2026 | 8–14 Dec 2025 | YoY multiple |
|---|---|---|---|
| typescript | 489.1M | — | ~4x (monthly 418M Dec 2025 → 1,821M Nov 2026) |
| pnpm (npm package only) | 390.6M | — | — |
| express | 227.5M | 58.3M | 3.9x |
| vitest | 208.5M | 20.0M | 10.4x |
| hono | 127.6M | 5.35M | 23.8x |
| next | 95.3M | 19.5M | 4.9x |
| react-router | 85.5M | — | — |
| jest | 65.3M | 34.1M | 1.9x |
| drizzle-orm | 55.1M | 3.0M | 18.4x |
| turbo | 52.0M | 6.88M | 7.6x |
| kysely | 33.3M | — | — |
| prisma | 27.2M | 7.14M | 3.8x |
| @nestjs/core | 26.7M | 6.11M | 4.4x |
| @prisma/client | 25.9M | — | — |
| fastify | 25.4M | 3.43M | 7.4x |
| shadcn (CLI) | 19.1M | 0.61M | 31x |
| @tanstack/react-start | 18.2M | — | — |
| nx | 16.6M | 7.92M | 2.1x |
| @mui/material | 16.0M | 6.66M | 2.4x |
| bullmq | 15.2M | — | — |
| astro | 13.9M | — | — |
| mongoose | 9.5M | — | — |
| typeorm | 7.9M | 3.04M | 2.6x |
| sequelize | 4.7M | — | — |
| @mikro-orm/core | 1.8M | — | — |

Monthly downloads show the registry-wide inflation: express went from 224M (Dec 2025) to 850M (Nov 2026). The curve rises steadily through 2026, consistent with growth in CI and AI-agent installs rather than a counting change. — [npm range API](https://api.npmjs.org/downloads/range/2025-06-01:2026-12-14/express)

Prisma's own blog (2025) cited 30-day downloads of prisma 55.3M vs drizzle-orm 48.1M. That is a vendor source and is now outdated: by Dec 2026, drizzle-orm weekly downloads are about 2x prisma's. — [Prisma blog](https://www.prisma.io/blog/how-prisma-orm-became-the-most-downloaded-orm-for-node-js.md)

### Inferences
- **Momentum vs the IVU picks:**
  - **Drizzle:** the IVU choice is aligned with momentum. It is now the most-downloaded TS SQL ORM.
  - **Turborepo:** aligned. It is well ahead of Nx.
  - **NestJS:** grows at about the market rate (4.4x vs Express 3.9x), so it is holding share, not gaining it.
  - **MUI:** losing relative share; shadcn's growth dwarfs it, which matches the State of React sentiment.
- **Hono's numbers are partly transitive.** Its 127.6M downloads largely come from it being a dependency of other tooling, such as the MCP SDK and edge frameworks. Do not read them as "more Hono apps than Express apps".
- **Express is inflated too.** Its downloads are boosted by its role as a transitive dependency, including inside NestJS, which uses Express by default.
- **pnpm's 390M** reflects corepack/CI fetches of the pnpm package, not developer count.

### Gaps
- npm downloads cannot be split by professional or experience level, and are heavily distorted by CI, bots and AI agents in 2026.
- I did not retrieve 2025 baselines for react-router, kysely, bullmq, astro or @tanstack/react-start.

---

## 5. Is TypeScript now the default for professional Node backends?

### Takeaway
Yes, among JS/Node developers, by every available measure:
- About 67% write mostly or only TypeScript (State of JS 2025).
- 75% of React developers use TypeScript on the backend, versus 52% JavaScript (State of React 2025).
- TypeScript is the #1 language on GitHub by monthly contributors (Aug 2025, and again in Octoverse 2026).
- Across all professionals (Stack Overflow), TypeScript is used by about half (48.8% of professionals in 2025), and its usage rises with experience in JetBrains data (36.6% at 0–5y → 48.4% at 16+y).

### Cited Findings
- **State of JS 2025:** 40% of respondents write exclusively TypeScript, up from 34% (2024) and 28% (2022). Only 6% write exclusively JavaScript. — [InfoQ](https://www.infoq.com/news/2026/03/state-of-js-survey-2025)
- **State of JS 2025 TS/JS balance** (computed, n=10,934): 39.9% are at 100% TypeScript and 27.2% at the next-highest TS bucket. — [Devographics API](https://api.devographics.com/graphql)
- **State of React 2025 backend languages** (computed, n=2,650): TypeScript 75.2%, JavaScript 51.9%. — [Devographics API](https://api.devographics.com/graphql)
- **Stack Overflow 2025:** TypeScript is used by 48.8% of professional developers versus 43.6% of all respondents. This is the largest professional over-index among major languages. — [SO 2025](https://survey.stackoverflow.co/2025/technology)
- **Stack Overflow 2026:** TypeScript 43.8% used, 53.0% admired (JavaScript 42.0% admired). — [SO 2026 data](https://survey.stackoverflow.co/2026/technology/data)
- **JetBrains 2025** (computed): TypeScript used by 41.7% overall, 45.0% of employed respondents, and 48.4% of those with 16+ years (36.6% at 0–5 years). TypeScript is the primary language for 24.0% of employed respondents. JetBrains names TypeScript among the top three on its Language Promise Index. — [JetBrains raw data](https://resources.jetbrains.com/storage/products/research/DevEco2025/RawData.zip); [JetBrains tools and trends](https://devecosystem-2025.jetbrains.com/2025/tools-and-trends)
- **GitHub Octoverse 2025:** TypeScript became the #1 language on GitHub by monthly contributors in August 2025 (about 2.64M, +66.6% YoY), passing Python and JavaScript. GitHub attributes this partly to AI tooling and to frameworks scaffolding TypeScript by default. — [GitHub blog](https://github.blog/news-insights/octoverse/octoverse-a-new-developer-joins-github-every-second-as-ai-leads-typescript-to-1/); [Visual Studio Magazine](https://visualstudiomagazine.com/Articles/2025/10/31/TypeScript-Tops-GitHub-Octoverse-as-AI-Era-Reshapes-Language-Choices.aspx)
- **GitHub Octoverse 2026** (secondary coverage):
  - TypeScript is #1 again, Python #2, JavaScript #3.
  - TypeScript added about 3.62M monthly contributors Sep 2025 → Sep 2026 (+134%).
  - TypeScript is the primary language in 35% of 2026 repos with detected agent activity.
  - — [TechRepublic](https://www.techrepublic.com/article/news-github-octoverse-2026-typescript-rust/); [@IT](https://atmarkit.itmedia.co.jp/ait/articles/2610/31/news006.html)

### Inferences
- For a TypeScript team building a Node backend in 2026, TypeScript is the market default, not a preference. The remaining pure-JS share is small and concentrated in legacy code.
- The fact that TypeScript usage rises with experience (JetBrains) directly answers "what do senior developers use".

### Gaps
- No survey asks specifically "what language is your Node.js backend written in" with a professional split. The State of React backend-language question (n=2,650) is the closest proxy.
- I could not access the primary GitHub Octoverse 2026 report page; the 2026 figures come from TechRepublic and @IT coverage.

---

## Summary mapping: IVU layer vs market position (from the data above)

| IVU layer | IVU choice | Market position (key numbers) | Verdict |
|---|---|---|---|
| Language | TypeScript | SO 2026: 43.8% used, 53% admired. SO 2025 professionals: 48.8%. ~67% of JS developers mostly/only TS. GitHub #1 | Mainstream default |
| Runtime | Node.js | SO 2026: 46.4%, #1 web technology. JetBrains: 83.8% of JS developers. State of JS: 90.3% | Mainstream default |
| Backend framework | NestJS | SO 2026: 5.8% (vs Express 15.6%). JetBrains: 15.1% (#2 after Express 41.7%). State of JS: 32% used, net +30.6 | Leading structured option; minority overall |
| Front end | Next.js / React | React: SO 41.5%, JetBrains 63.8%. Next.js: SO 20.6%, JetBrains 42.3%, State of JS 59.3%, but net sentiment only +6.7 | Mainstream; satisfaction risk on Next.js |
| UI library | MUI | State of React: 57.7% used vs shadcn/ui 56.5%. Net −0.8 vs +45.5. npm: 16.0M vs shadcn CLI 19.1M/week | Established; momentum elsewhere |
| Database | PostgreSQL | SO 2026: 57.9%, #1, 62.3% admired. JetBrains: 49.5% overall, 57.5% at 16+y | Strongest consensus |
| ORM | Drizzle | No survey data. npm: 55.1M/week vs Prisma 27.2M, TypeORM 7.9M | Momentum leader (npm only) |
| Cache | Redis/Valkey | Redis: SO 28.3% (30.7% of professionals in 2025). Valkey: 5.0% (doubled), 56.2% admired | Mainstream |
| Package manager | pnpm | SO 2026: 19.0% (from 13.4%). JetBrains: 24.5%. State of JS monorepo: 38.4% | Rising #2 behind npm |
| Monorepo | Turborepo | JetBrains: 5.2% (Nx 5.1%). State of JS: 16.8% (Nx 16.4%). npm: turbo 52.0M vs nx 16.6M | Small category; Turborepo leads on momentum |
| Containers | Docker | SO 2025 professionals: 73.8%. SO 2026: 59.1% | Universal |
| Cloud | AWS | SO 2026: 41.8% (#1). SO 2025 professionals: 45.9% | Mainstream default |
| IaC | Terraform/OpenTofu | Terraform: SO 2026 18.3%. OpenTofu: 3.6% (61.1% admired) | Terraform is the standard; OpenTofu small but admired |
| CI | GitHub Actions | No 2025–2026 survey number found in these sources | Gap |

Sources for each row are cited in sections 1–5 above.
