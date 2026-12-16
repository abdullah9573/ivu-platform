# Frontend framework, UI component library, CMS and mobile options for IVU (as of 16 December 2026)

Scope: the proposed stack (Next.js + MUI/MUI X + Payload CMS + PWA then Expo) and alternatives, judged against IVU's needs: SEO public site, multilingual including RTL (Urdu/Arabic), streaming AI chat, data-heavy admin portals, per-franchise branding, WCAG 2.2 AA, a TypeScript/React team, and self-hosting on AWS without lock-in.

Method note: about 20 searches and fetches. Primary sources fetched in full: the Next.js 16.5 release post, the Next.js "Across Platforms" adapters post, the MUI v9 announcement, the MUI X 2026 price-change post, the MUI pricing page, and the Directus v12 license post. Several other facts come from search-result summaries of official pages or from secondary blogs, and they are flagged as such. Version timelines in secondary sources often conflicted, and the conflicts are noted.

## Frontend: Next.js vs React Router v7, TanStack Start, Vite SPA, Astro, Angular, SvelteKit/Nuxt

### Takeaway
Next.js (16.5, released 2 December 2026) is still the most complete React meta-framework for IVU's mix of an SEO public site and authenticated portals. Its biggest past objection, Vercel lock-in, is much smaller now: a stable public Adapter API shipped in 16.2 (March 2026), and plain `next start` in Docker on AWS remains fully supported. Its main risk is security. 2025 brought a critical middleware auth bypass (CVE-2025-29927, CVSS 9.1) and the critical React Server Components RCE "React2Shell" (CVE-2025-55182, CVSS 10.0), which was exploited in the wild. IVU needs a fast patch process and must never rely on middleware alone for authorization. React Router v7/v8 and TanStack Start are credible, less lock-in-prone alternatives with smaller ecosystems. Astro (now owned by Cloudflare) is a strong option for the public site only.

### Cited Findings

**Next.js versions and cadence**
- Next.js 16 went stable on 21 October 2025. — [Next.js 16 blog](https://nextjs.org/blog/next-16)
- Minor releases (dates per the official blog as reported in search results): 16.2 on 18 March 2026, 16.3 on 3 August 2026 ("biggest update since 16.0"), 16.4 on 6 October 2026. — [Next 16.2](https://nextjs.org/blog/next-16-2), [Next 16.3](https://nextjs.org/blog/next-16-3.md), [Next 16.4](https://nextjs.org/blog/next-16-4)
- A third-party tracker listed 16.2.10 (1 July 2026) as the latest stable, which contradicts the official blog's later releases. Treat it as stale. — [versionlog.com](https://versionlog.com/nextjs/16/)
- **Next.js 16.5 was published 2 December 2026.** It brings Turbopack cold compiles about 4.2x faster with 38% less memory (benchmarked on Vercel's dashboard), cross-deployment caching for `'use cache: remote'`, `next build --analyze`, Turbopack disk-cache garbage collection on by default, per-link `prefetch="navigation"`, and `next upgrade --ci` (a scheduled GitHub Action in which a coding agent opens upgrade PRs, configurable for "security advisories only"). Experimental features include Go Route Handlers and Go Proxy, plus `imgOptSafeMode`, a sandboxed image optimizer with memory-safe decoders and seccomp. — [Next.js 16.5 blog](https://nextjs.org/blog/next-16-5)
- A security release for 16.3 and 15.5 was scheduled for 26 August 2026, according to the official blog index as summarized by search. — [nextjs.org/blog](https://nextjs.org/blog?page=1)

**Hosting lock-in, self-hosting and OpenNext**
- Next.js 16.2 introduced a **stable, public Adapter API** (post dated 25 March 2026), co-designed with OpenNext, Netlify, Cloudflare, AWS Amplify and Google Cloud. At build time Next.js produces a typed, versioned description of the app. Adapters implement `modifyConfig` and `onBuildComplete`. Breaking changes require a new Next.js major version. — [Next.js Across Platforms](https://nextjs.org/blog/nextjs-across-platforms)
- Vercel's own adapter uses the same public contract ("no private hooks or special integration path") and is open source. A public adapter test suite and a Next.js Ecosystem Working Group with public meeting notes were also announced. — [Next.js Across Platforms](https://nextjs.org/blog/nextjs-across-platforms)
- At launch, the only verified adapters were Vercel and Bun. Netlify, Cloudflare and AWS adapters (via OpenNext) were "in active development, with expected releases later this year." — [Next.js Across Platforms](https://nextjs.org/blog/nextjs-across-platforms)
- "Many Next.js apps are deployed as a single Node.js server running `next start`. Hundreds of thousands of teams do this today... without limitations." Multi-instance deployments need shared caching and revalidation propagation. — [Next.js Across Platforms](https://nextjs.org/blog/nextjs-across-platforms)
- OpenNext (not built by Vercel) remains the route to AWS Lambda/CloudFront serverless and Cloudflare deployments. Its maintainers expected the new-API adapters to be released by the end of 2026. One secondary source says OpenNext's adapters repo publishes only prerelease packages so far. — [OpenNext 3 years](https://opennext.js.org/news/2026-03-25-3-years-of-opennext), [ecorpit guide](https://ecorpit.com/self-host-nextjs-without-vercel-adapter-api-2026/)
- Vercel's own guide on OpenNext and self-hosting vs Vercel. — [Vercel KB](https://vercel.com/kb/guide/opennext-self-hosting-nextjs)

**Security incidents**
- **CVE-2025-29927 (middleware authorization bypass)** was disclosed 21 March 2025 with CVSS 9.1. Sending the internal `x-middleware-subrequest` header skipped middleware entirely, including auth checks. It was fixed in 15.2.3, 14.2.25, 13.5.9 and 12.3.5. Vercel-hosted deployments were automatically protected, while self-hosted deployments had to upgrade. — [GitHub Advisory GHSA-f82v-jwr5-mffw](https://github.com/advisories/GHSA-f82v-jwr5-mffw), [Datadog Security Labs](https://securitylabs.datadoghq.com/articles/nextjs-middleware-auth-bypass/), [Zscaler](https://www.zscaler.com/blogs/security-research/cve-2025-29927-next-js-middleware-authorization-bypass-flaw)
- **CVE-2025-55182 "React2Shell"** is a critical (CVSS 10.0) unauthenticated RCE in React Server Components, disclosed in early December 2025. It affected Next.js 15.0.0 through 16.0.6 and 14.x canaries after 14.3.0-canary.76. The Next.js-specific CVE-2025-66478 was later rejected as a duplicate. — [Vercel React2Shell bulletin](https://vercel.com/react2shell), [Vercel changelog](https://vercel.com/changelog/cve-2025-55182), [JFrog](https://jfrog.com/blog/2025-55182-and-2025-66478-react2shell-all-you-need-to-know)
- Patched Next.js versions include 15.0.5, 15.1.9, 15.2.6, 15.3.6, 15.4.8, 15.5.7 and 16.0.10. Vercel provided `npx fix-react2shell-next`, and its bulletin was last updated 26 December 2025. Sources differ on the 16.0.x fix (16.0.7 vs 16.0.10) because follow-up fixes came later. — [Vercel bulletin](https://vercel.com/react2shell), [Invicti](https://www.invicti.com/de/blog/web-security/react2shell-critical-rce-in-react-rsc-next-js-cve-2025-55182-cve-2025-66478)
- Exploitation attempts were seen in Rapid7 honeypots by 8 December 2025. — [Rapid7](https://rapid7.com/blog/post/etr-react2shell-cve-2025-55182-critical-unauthenticated-rce-affecting-react-server-components)
- The first fix was incomplete. Follow-up research found CVE-2025-55184 and CVE-2025-67779 (denial of service) and CVE-2025-55183 (source exposure). None of these allow RCE. — [Zscaler](https://www.zscaler.com/de/blogs/security-research/react2shell-remote-code-execution-vulnerability-cve-2025-55182), [JFrog](https://jfrog.com/blog/2025-55182-and-2025-66478-react2shell-all-you-need-to-know)
- React2Shell affects any framework that implements RSC, not only Next.js. The flaw sits in React's RSC packages. — [react2shell.com](https://react2shell.com/), [Bitdefender](https://businessinsights.bitdefender.com/advisory-react2shell-critical-unauthenticated-rce-in-react-cve-2025-55182)

**React Router v7/v8 (Remix merged), Remix 3, TanStack Start**
- Remix v2 merged into React Router v7 "framework mode" in November 2024. Secondary sources report React Router v8 as stable (v8.3.0, with Wikipedia citing a date of 23 July 2026) and Remix v2 reaching end of life around June 2026. These dates are unverified against reactrouter.com. — [Wikipedia: React Router](https://en.wikipedia.org/wiki/React_Router), [buildwithmatija](https://www.buildwithmatija.com/blog/remix-vs-react-router-what-happened-to-remix-2026)
- Remix 3 is a separate rebuild that does not use React ("custom-built component model") and was described as beta, not production-ready. — [Kanopy Labs](https://kanopylabs.com/blog/remix-3-vs-nextjs-16-vs-tanstack-start), [buildwithmatija](https://www.buildwithmatija.com/blog/remix-vs-react-router-what-happened-to-remix-2026)
- TanStack Start: sources conflict on when it reached 1.0 (18 March 2026 vs 13 October 2026), and one still calls it a release candidate. Most agree it is stable or 1.0 by late 2026, with RSC support still experimental. It is positioned as "the first real non-Vercel React framework." — [tech-insider](https://tech-insider.org/tanstack-start-1-0-stable-release-2026/), [React Status #494 via daily.dev](https://daily.dev/posts/issue-494-tanstack-start-is-finally-stable-react-status-krhfegccw), [Stack Dispatch](https://blogs.abhipanseriya.dev/blog/tanstack-start-hit-10-it-is-the-first-real-non-vercel-react-framework-in-years)

**Astro**
- Cloudflare announced on 16 January 2026 that The Astro Technology Company team was joining it. Astro stays open source and MIT-licensed, and Cloudflare says it remains usable on any host. The Astro 6 beta launched alongside, with more runtimes and faster builds. — [Cloudflare blog](https://blog.cloudflare.com/astro-joins-cloudflare/), [The New Stack](https://thenewstack.io/cloudflare-acquires-team-behind-open-source-framework-astro/)
- Some community members worry Astro will be steered toward Cloudflare as its default deploy target. — [Hacker News thread](https://news.ycombinator.com/item?id=46646645)

### Inferences
- **For Next.js:** It is the largest React ecosystem. RSC, streaming and Suspense suit streaming AI chat, and SSG/ISR suit SEO pages. Payload CMS installs directly into a Next.js app. The stable Adapter API plus Docker `next start` make AWS self-hosting (ECS/Fargate) viable. 16.5's `next upgrade --ci` in security-only mode and the safe image optimizer show active security investment.
- **Against Next.js:** It changes fast (16.0 to 16.5 in about 14 months, plus caching model churn). It has a large server attack surface (RSC, Server Actions, middleware/proxy). A multi-instance self-hosted deployment needs a shared cache handler and revalidation design. Several advanced features are still tuned for Vercel first. Mitigations: do authorization in the data layer and route handlers as well as middleware/proxy, subscribe to GitHub advisories, and adopt an SLA of patching within 48 hours.
- **Alternatives:**
  - A split architecture is a reasonable choice: Next.js or Astro for the public site, and a Vite + React SPA (or TanStack Start / React Router) for authenticated portals that need no SEO. The SPA option shrinks the server attack surface for portals and can be served statically from S3/CloudFront, at the cost of two toolchains.
  - TanStack Start pairs naturally with TanStack Query, Router and Table, but it is young.
  - React Router v7/v8 is mature, but the Remix-to-React Router-to-Remix 3 churn is a reputational concern.
  - Astro is excellent for a content- and SEO-first public site with islands, but the team would maintain two frameworks.
  - Angular, SvelteKit and Nuxt would discard the team's React skills and the React-only libraries (MUI X, Payload admin, React Native/Expo code sharing). They are not recommended for IVU.

### Gaps
- Exact current stable patch of Next.js 16.5.x and any Next.js CVEs from 2026 (the August 2026 security release details were not retrieved). Check https://github.com/vercel/next.js/security/advisories.
- Whether the OpenNext AWS adapter on the new Adapter API reached GA by December 2026 is unconfirmed.
- Primary confirmation of React Router v8 dates and TanStack Start 1.0 date (sources conflict).
- State of JS 2025 and npm download figures were not retrieved.
- SvelteKit, Nuxt and Angular 2026 version facts were not researched (they are low relevance given the team's React skills).

## UI kit: MUI vs shadcn/ui (Radix or Base UI), Mantine, Ant Design, Chakra UI, React Aria; data grids

### Takeaway
MUI shipped Material UI v9 and MUI X v9 together on 8 April 2026, along with new MUI X pricing (Pro $299, Premium $599, Enterprise $1,399 per developer per year, now application-based licensing). It remains the most complete single vendor for data-heavy admin portals, but it is still Emotion-based (runtime CSS-in-JS), and Emotion independence has only been "explored" for a future major. shadcn/ui switched its default primitive layer from Radix to Base UI (made by the MUI team) in July 2026 and added React Aria as a third option. That eases the Radix maintenance worry. Mantine (v9.x) has strong built-in RTL. For grids, MUI X Data Grid (MIT core plus paid Pro/Premium), AG Grid (MIT Community, Enterprise from $999 per developer, perpetual), and headless TanStack Table are all viable.

### Cited Findings

**MUI / MUI X**
- Material UI v9 and MUI X v9 released on 8 April 2026. Material UI skipped v8 to align with MUI X's major version. It adds NumberField and Menubar, and theme CSS variables now use `color-mix()` for derived colors. — [MUI v9 announcement](https://mui.com/blog/introducing-mui-v9/)
- MUI X v9 brings Data Grid dynamic data, lazy-loading hardening and in-grid charts. Charts keyboard navigation is now on by default. Date pickers gained keyboard calendar navigation. Scheduler and Chat components debuted in alpha. — [MUI v9 announcement](https://mui.com/blog/introducing-mui-v9/)
- Telemetry is enabled by default in development mode for commercial MUI X components and off in production builds. — [MUI v9 announcement](https://mui.com/blog/introducing-mui-v9/)
- A future major "will explore" refactoring the styling layer toward Emotion independence and better Tailwind paths. Material UI keeps adding Base UI-powered components. — [MUI v9 announcement](https://mui.com/blog/introducing-mui-v9/)
- **Pricing (official page, annual, per developer):** Pro $299, Premium $599, Enterprise $1,399 (multi-app included, minimum 15 seats). — [MUI pricing](https://mui.com/pricing/)
- From 8 April 2026, Pro and Premium moved to application-based licensing: every developer still needs a seat, with a choice of single-application or multi-application license. Priority support is Enterprise-only. Security questionnaires and custom agreements require orders of at least $12,000. Renewing or adding seats to v8 licenses is unaffected, but upgrading to v9 is affected. — [MUI X 2026 price changes](https://mui.com/blog/2026-mui-x-price-changes/)
- `@mui/x-data-grid` (community) is MIT. Pro and Premium packages are commercial. — [MUI pricing FAQ](https://mui.com/pricing/)
- A third-party estimate (Vendr) lists Pro at $180 and Premium at $588 per developer per year. That differs from the official $299/$599 and is likely pre-2026 or discounted. — [Vendr](https://www.vendr.com/marketplace/material-ui)

**shadcn/ui, Radix, Base UI, React Aria**
- January 2026: shadcn/ui added Base UI support. February 2026: all blocks became available for both Radix and Base UI. — [shadcn changelog 2026-01](https://ui.shadcn.com/docs/changelog/2026-01-base-ui), [2026-02 blocks](https://ui.shadcn.com/docs/changelog/2026-02-blocks)
- **July 2026: Base UI became the default for new shadcn/ui projects.** Radix is "still fully supported" (`-b radix`), and existing projects are unchanged. React Aria was added as a third base the same month. — [shadcn changelog 2026-07 Base UI default](https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default), [2026-07 React Aria](https://ui.shadcn.com/docs/changelog/2026-07-react-aria), [OpenReplay](https://blog.openreplay.com/shadcn-ui-radix-base-ui-switch/)
- Base UI 1.0.0 shipped in December 2025 and reached 1.8.0 by 4 September 2026 (secondary source). — [DEV comparison](https://dev.to/jake_kim_bd3065a6816799db/shadcnui-vs-radix-ui-vs-base-ui-2026-the-complete-react-component-library-comparison-p0m)
- No source found that signals Radix deprecation. — (search across [shadcn changelog](https://ui.shadcn.com/docs/changelog/2026-02-radix-ui) and commentary)

**Mantine**
- "All Mantine components support right-to-left direction out of the box" via `DirectionProvider`, with the `dir` attribute on the root element. — [Mantine RTL docs](https://mantine.dev/styles/rtl/)
- Mantine v9.0.0 requires React 19.2+. The changelog shows v9.6.0 by late 2026, and 9.2.0 added RTL-aware keyboard reordering. — [Mantine 9.0.0 changelog](https://mantine.dev/changelog/9-0-0), [9.2.0](https://mantine.dev/changelog/9-2-0), [9.6.0](https://mantine.dev/changelog/9-6-0/)

**Data grids**
- AG Grid: Community is MIT. Enterprise costs $999 per developer and the Enterprise Bundle (Grid plus Charts) $1,498 per developer, as perpetual licenses with one year of updates and support. All front-end developers on the project need a license. Customer-facing apps need tailored pricing via sales. — [AG Grid pricing](https://ag-grid.com/license-pricing/), [AG Grid ecommerce](https://www.ag-grid.com/ecommerce/)
- Third-party spend data shows an average AG Grid enterprise deal of about $35,040 per year, reflecting actual customer spend rather than list price. — [SpendHound](https://www.spendhound.com/marketplace/ag-grid-pricing)
- Comparative roundup of AG Grid, TanStack Table and MUI Data Grid in 2026. — [Redsurge](https://redsurgetechnology.com/blog/best-react-data-grid-libraries-2026)

### Inferences
- **For MUI:** It is the broadest component set from one vendor (forms, date pickers, Data Grid, Charts, Tree View, and Scheduler/Chat in alpha). It has a mature theming API (`createTheme`, CSS variables), which fits per-franchise brand themes. RTL works through the documented `direction: 'rtl'` setup with an Emotion RTL plugin (based on prior MUI docs, not re-verified here). Keyboard and accessibility work is ongoing in v9.
- **Against MUI:** Emotion runtime CSS-in-JS adds client JavaScript and complicates RSC (MUI components need client boundaries). The Material look takes effort to make distinctive per brand. MUI X Pro/Premium costs are recurring and now app-scoped. With roughly 10 front-end developers on Premium, expect about $6k per year at list price. Dev-mode telemetry should be reviewed against privacy policy.
- **shadcn/ui plus Base UI or React Aria:** You own the code. Tailwind CSS-variable theming fits per-franchise branding and RSC. React Aria (Adobe) has the strongest documented i18n/RTL and accessibility engineering. But the team must assemble and maintain its own design system, and it still needs a separate grid (TanStack Table or AG Grid).
- **Mantine** is a strong middle ground: built-in RTL, many components, MIT, no paid tier. It lacks an enterprise-grade grid (it pairs with mantine-react-table or AG Grid).
- **Ant Design and Chakra:** Ant Design has a dense admin component set and RTL via ConfigProvider, but is visually opinionated. Chakra v3 was not researched in depth.
- WCAG 2.2 AA is a property of the finished app, not of any library. Every option needs automated (axe) and manual screen-reader testing, especially in RTL.
- **Grid choice:**
  - MUI X Premium suits teams already on MUI.
  - AG Grid Enterprise has the deepest features and a perpetual license, but its customer-facing pricing is opaque. Franchise dashboards may count as "external users", so ask AG Grid sales.
  - TanStack Table is free and headless, but you build the UI and accessibility yourself.

### Gaps
- Exact MUI X Data Grid features by tier (the pricing page extraction lost the checkmarks). Check https://mui.com/x/introduction/licensing/.
- Primary verification of the Radix maintenance controversy (statements by Radix and WorkOS maintainers in 2025) was not retrieved.
- Chakra UI v3, Ant Design v6 and React Aria versions and RTL specifics for 2026 were not retrieved.
- Bundle-size measurements comparing libraries were not found from a reliable source.
- MUI v9's RTL and RSC status was not stated in the v9 announcement.

## CMS: Payload vs Strapi, Sanity, Directus, Contentful

### Takeaway
Payload (v3.9x, MIT, Next.js-native, TypeScript config) remains a good fit for a Next.js public site. Figma acquired it in June 2025 and committed to keeping it open source (MIT), and npm growth since is about 6x. Payload has drafts, versions, scheduled publishing, field-level localization and experimental per-locale publishing (v3.72), but no built-in multi-step approval workflow. That would need custom fields, roles and access control. Strapi locks review workflows behind Enterprise. Directus moved from BSL to its own MSCL license in v12 (May 2026), which is free under $5M revenue and under 50 employees. Sanity and Contentful are SaaS-only content stores with per-seat or tier pricing.

### Cited Findings

**Payload**
- Figma announced that the Payload team joined Figma and stated "Payload will remain an open-source product." The Payload team's own post says "Payload remains open source—with Figma's full commitment to OSS." — [Figma blog](https://www.figma.com/blog/payload-joins-figma/), [Payload blog](https://payloadcms.com/blog/payload-is-joining-figma)
- Deal timing: announced 17 June 2025 per Crain's, and Figma's 10-K calls it a 2025 acquisition that Figma is "actively integrating" into its platform. One blog's claim of April 2026 appears wrong. — [Crain's Grand Rapids](https://www.crainsgrandrapids.com/news/technology/grand-rapids-tech-firm-acquired-by-san-francisco-web-designer), [10-K summary](https://www.autobound.ai/companies/figma/10-k/figma-acquired-payload-cms-in-2025-and-is-actively-2e255ade), [daviesmeyer (conflicting)](https://ai-solutions.daviesmeyer.com/en/blog/payload-cms-figma-nextjs-headless-cms)
- Core code is MIT licensed. — [isitreallyfoss](https://isitreallyfoss.com/projects/payload)
- Figma has since shipped "Payload in Figma" for building data-backed websites. — [Figma blog: Payload in Figma](https://www.figma.com/blog/websites-with-payload-in-figma/)
- Figma says Payload downloads grew 6x, making it the fastest-growing open-source CMS on npm. — [Figma blog](https://www.figma.com/blog/payload-joins-figma/)
- v3.72.0 (January 2026) added experimental `localizeStatus`: each locale publishes and unpublishes independently, with per-locale version history. — [GitHub release v3.72.0](https://github.com/payloadcms/payload/releases/tag/v3.72.0), [buildwithmatija guide](https://www.buildwithmatija.com/blog/payload-localizestatus-per-locale-draft-publishing)
- Latest releases around December 2026 are v3.94 and v3.95: restoring a version opens it as a draft, plus fixes to scheduled publishing and admin locale handling. — [Releasebot](https://releasebot.io/updates/payloadcms)
- RTL support for Arabic in the rich-text editor was reportedly added around v3.80. A third-party review says there are no release bundles, no calendar view and no built-in review reminders or approval states (as of v3.85.2). — [DXP Scorecard](https://www.dxpscorecard.com/platform/payload-cms)

**Strapi**
- Growth plan: $45 per month (3 users included), plus $15 per extra user. It includes Live Preview, Releases with scheduling and 14-day content history. **Review Workflows and Audit Logs are Enterprise-only** (price on request) per the official comparison. Enterprise code ships in every project but stays locked without a key. An SSO add-on costs about $50 per seat per month (figures vary). — [Strapi pricing](https://strapi.io/pricing-cms), [Strapi self-hosted pricing](https://strapi.io/pricing-self-hosted), [Jetadmin guide (26 Sep 2026)](https://www.jetadmin.io/blog/strapi-pricing/)

**Directus**
- Directus v12 (May 2026) replaced BSL 1.1 with the **Monospace Sustainable Core License (MSCL)**, which derives from the Fair Core License. The Innovation Grant gives the full platform free to organizations with under $5M annual revenue and under 50 employees. The only restriction is "competing use." Each version converts to GPLv3 after 4 years. SDKs remain MIT. Paid and grant users need a registration key, while the free Core tier needs none. Enterprise features such as SCIM are paid. — [Directus v12 license change (22 Apr 2026)](https://directus.com/resources/directus-v12-license-change)
- Community pushback targeted the headcount test, license-key enforcement and the bespoke license ("terms are whatever Monospace decides"). — [Directus community thread](https://community.directus.io/t/directus-license-revision-community-feedback-requested/2125)

**Sanity**
- Free plan covers up to 20 seats. Growth costs $15 per seat per month, for up to 50 seats. Viewers are free. Dedicated support costs $799 per month. One aggregator claims SAML SSO became Enterprise-only in 2026 (unverified). — [Sanity pricing](https://www.sanity.io/pricing), [DEV: Sanity pricing 2026](https://dev.to/nayankyada/sanity-cms-pricing-in-2026-free-plan-growth-and-when-you-need-enterprise-40e9)

**Contentful**
- Free plan entitlements changed on 30 April 2025. Free is for testing and learning only, with no commercial use. Delivery APIs pause when free limits are hit. The entry paid tier is about $300 per month (the plan name is reported as Lite or Basic, unverified). — [Contentful Free plan FAQ](https://contentful.com/help/free-plan-faqs), [Usage limits](https://www.contentful.com/help/admin/usage/usage-limit/), [Asset limits changelog](https://www.contentful.com/developers/changelog/enforcing-asset-bandwidth-and-api-limits-for-free-users/), [Capterra](https://www.capterra.com/p/134266/Contentful/pricing/)

### Inferences
- **For Payload:** It is MIT, self-hostable in the same Next.js app or as a separate service on AWS with Postgres. It uses code-first TypeScript schemas and has strong access control (role- and field-level). Drafts, versions, scheduled publish, localization and per-locale publishing cover most editorial needs for news and the program catalog.
- **Against Payload:**
  - There is no turnkey multi-step approval workflow. Building "draft → review → approved → published" with roles takes engineering work.
  - Figma's ownership adds strategic uncertainty. Direction may tilt toward Figma Sites integration. Mitigations are the MIT license and the ability to fork.
  - Payload's admin UI RTL coverage beyond the rich-text editor should be verified hands-on with Urdu.
  - Tight coupling to Next.js means Next.js security issues (RSC, middleware) also affect the CMS when they share one app. Consider deploying the CMS admin separately from the public site.
- **Strapi:** It fits if a mature plugin ecosystem is wanted, but approvals cost Enterprise money.
- **Directus:** It is attractive as a database-first platform, but its non-OSI license and headcount threshold could bite a growing franchise network.
- **Sanity:** It has the best real-time editorial UX and good localization plugins, but content lives in Sanity's cloud. Data residency and per-seat cost grow with franchise editors.
- **Contentful:** It is enterprise-grade but expensive and SaaS-only. The free tier is unusable commercially.

### Gaps
- Whether Payload Cloud (managed hosting) still accepts new customers after the Figma acquisition was not confirmed.
- No official Payload doc was retrieved confirming the absence or presence of an approval-workflow plugin in late 2026.
- Strapi Enterprise and Sanity Enterprise prices are not public.
- Payload admin-panel RTL (Arabic/Urdu UI) completeness is unverified.

## Mobile: React Native/Expo vs Flutter vs PWA only

### Takeaway
Expo and React Native are mature and fully on the New Architecture. Expo SDK 55 (25 February 2026) dropped the Legacy Architecture, shipped React Native 0.83 and React 19.2, and added AI tooling. Later SDKs (56–58) followed roughly quarterly, but secondary sources disagree on exact versions. Flutter remains the main competitor but would require Dart, so it shares no code with a React team.

### Cited Findings
- Expo SDK 55, released 25 February 2026: React Native 0.83, React 19.2, Legacy Architecture removed (SDK 54 was the last to support it), New Architecture default, 75% smaller update downloads via Hermes bytecode diffing, Expo Router v7, expo-brownfield, and MCP plus agent skills for AI tooling. — [Expo SDK 55 changelog](https://expo.dev/changelog/sdk-55), [Expo on X](https://x.com/expo/status/2026811977990025364)
- React Native 0.84 (February 2026) made Hermes V1 the default per one roundup. Later SDK timelines conflict (one says SDK 58 shipped in October 2026 with RN 0.88 and React 19.3, another says SDK 57 is current). — [Mringal](https://mringal.com/topics/expo/expo-sdk-versions), [newly.app](https://newly.app/guides/hermes-new-architecture)
- Flutter versions in 2026 conflict (3.44 in May 2026 vs 3.50 on 11 November 2026, both from secondary sources). — [DEV comparison](https://dev.to/devanddeliver/react-native-vs-flutter-in-2026-a-practical-comparison-1g7p), [tech-insider](https://tech-insider.org/react-native-vs-flutter-2026/)

### Inferences
- PWA first is sensible for IVU: one codebase and no app-store review. The constraint is iOS: web push works only for installed PWAs, and background audio, video and offline behavior are limited. Expo later reuses TypeScript skills, shared types and API clients, and some logic.
- MUI does not work in React Native, so the UI layer is not shared. Tamagui, NativeWind or React Native Paper would be needed. That argues mildly for a Tailwind-based web UI (shadcn) if code and token sharing with mobile matters.
- Flutter offers excellent rendering consistency and RTL, but it means a second language and team. Not recommended given the team's skills.

### Gaps
- The current Expo SDK and React Native version as of December 2026 (sources conflict). Check https://expo.dev/changelog.
- iOS PWA capability changes in 2026 (web push, EU DMA status) were not researched.
- Flutter's latest stable version was not confirmed from flutter.dev.
