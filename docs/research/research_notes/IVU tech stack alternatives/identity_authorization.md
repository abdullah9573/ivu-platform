# Identity Provider and Authorization Engine Options for IVU (as of December 2026)

Research date: 2026-12-16. Most pricing figures come from third-party aggregators dated Aug–Nov 2026, not vendor pricing pages. Treat every price as directional and check it against the vendor's page before budgeting.

## Identity: Keycloak vs Auth0/Okta, Zitadel, Cognito, WorkOS, Clerk, Ory, FusionAuth, Better Auth

### Takeaway
Keycloak 26.x is now a strong fit for B2B multi-tenancy. Organizations are fully supported, and recent releases add organization groups, per-organization admin roles and fine-grained admin permissions (FGAP), and identity providers shared across organizations. Zero-downtime patch upgrades and stateless multi-cluster HA are also now supported. The cost is operational: one source puts it at about 0.5–1.0 FTE plus infrastructure (~$5k/month at 1M MAU). Among managed options, Cognito (~$275/month at 100k MAU) and WorkOS AuthKit ($0 up to 1M MAU, with SSO connections billed separately) are much cheaper per MAU than Auth0 (~$1,200 at 100k and ~$9,500 at 1M before extras) or Clerk. Auth0's B2B plans, which IVU's per-franchise federation needs, cost much more than its B2C plans.

### Cited Findings
**Keycloak**
- The latest version in the official release notes is **26.8.3**, a patch release that also enforces SAML OneTimeUse for identity brokering — [Keycloak Release Notes](https://www.keycloak.org/docs/latest/release_notes/index.html)
- Feature timeline from the official release notes — [Keycloak Release Notes](https://www.keycloak.org/docs/latest/release_notes/index.html):
  - 26.0.0: Organizations fully supported; highly available multi-site deployments.
  - 26.1.0: OpenTelemetry tracing; `jdbc-ping` becomes the default cluster transport.
  - 26.2.0: Fine-grained admin permissions (v2) supported; rolling updates for optimized and custom images; zero-configuration secure cluster communication.
  - 26.3.0: Rolling updates for patch releases (preview).
  - 26.4.0: Passkeys, DPoP and FAPI 2 Final supported; optional email domain for organizations.
  - 26.5.0: Organization invitation management; Workflows (preview).
  - 26.6.0: Zero-downtime patch releases supported; organization groups; Workflows supported; Java 25 support.
  - 26.7.0: FGAP for organizations and new organization admin roles; organization group role inheritance; new WebAuthn/passkey policy options; multi-cluster HA without external caches (preview).
  - 26.8.0: Identity providers shared across organizations; multi-cluster v2 (stateless) supported and v1 deprecated; token-exchange delegation uses FGAP v2 scopes.
- Keycloak 26.6.0 release announcement (April 2026) — [keycloak.org](https://www.keycloak.org/2026/04/keycloak-2660-released). Organization groups give each organization its own group hierarchy, and IdP mappers can place federated users into organization groups based on external claims — [Keycloak blog: Organization Groups (Apr 2026)](https://www.keycloak.org/2026/04/org-groups)
- Fine-grained admin permissions for organizations: the `manage-organizations` role, and manage or view access scoped to individual organizations instead of the whole realm — [Keycloak blog (May 2026)](https://www.keycloak.org/2026/05/org-fgap)
- Search results say 26.8.2 (around 5 Nov 2026) fixed two CVEs in the Organization login flow and theme caching. I did not verify this directly — [GitHub releases](https://github.com/keycloak/keycloak/releases)
- Keycloak was accepted as a CNCF **Incubating** project on 10 April 2023 and was still listed as incubating in late 2025. I found no evidence of graduation — [CNCF blog](https://www.cncf.io/blog/2023/04/11/keycloak-joins-cncf-as-an-incubating-project/); [CNCF OpenFGA incubation post listing incubating projects](https://www.cncf.io/blog/2025/11/11/openfga-becomes-a-cncf-incubating-project/)
- Estimated Keycloak TCO at 1M MAU: ~$5,000/month in infrastructure plus 0.5–1.0 FTE (no licence) — [CIAM Compass, CIAM Pricing at Scale 2026 (verified Aug 2026, updated 4 Nov 2026)](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/)

**Auth0 / Okta**
- Free tier: up to 25,000 MAU with 5 organizations and 1 enterprise connection — [idsync Auth0 pricing](https://idsync.com/guides/auth0-pricing); [casdoor](https://www.casdoor.com/blog/auth0-pricing)
- B2C and B2B have separate price lists. At 500 MAU: B2C Essentials $35/month, B2C Professional $240/month, B2B Essentials $150/month, B2B Professional $800/month. B2B Essentials is ~$2,100/month at 10k MAU and $3,800/month at 20k MAU. B2B Professional is ~$2,400/month at 10k MAU. Extra enterprise connections cost about $100/month each, up to 30. Enterprise pricing is quote-only — [ssojet](https://ssojet.com/blog/auth0-pricing-growth-penalty); [stacktie](https://www.stacktie.com/blog/auth0-pricing); [itsecureops](https://itsecureops.com/pricing/auth0-pricing/)
- Once you leave the Free plan, enterprise connections, Self-Service SSO and SCIM require a B2B plan — [itsecureops](https://itsecureops.com/pricing/auth0-pricing/)
- Estimated cost: ~$1,200/month at 100k MAU and ~$9,500/month at 1M MAU, before FGA and extra connections (assumes 60% activity, 2 SSO connections) — [CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/). Note that self-serve tiers stop well below 100k MAU, so IVU would get an Enterprise quote.

**Zitadel**
- The licence changed from Apache 2.0 to **AGPL-3.0** with v3 on 31 March 2025. SDKs, APIs and examples keep their earlier licences. Zitadel says the change mainly affects companies that modify Zitadel and offer it as a service — [Zitadel v3 announcement](https://zitadel.com/blog/zitadel-v3-announcement); [Zitadel on X](https://x.com/zitadel/status/1902702096660795628)
- v3 also standardised on PostgreSQL and streamlined the release cycle — [Zitadel on X](https://x.com/zitadel/status/1900181769049063627)
- A commercial licence that replaces the AGPL is available for self-hosted Enterprise — [marcobeierer directory](https://www.marcobeierer.com/resources/software-directory/products/zitadel)
- Cloud pricing reported by third parties: free up to 100 DAU; Pro from $100/month with 25,000 DAU included; Enterprise custom. Note that it is billed on **daily** active users. Zitadel's own blog says pricing is tailored by SLA, DAU and technical account management — [casdoor comparison](https://www.casdoor.com/blog/zitadel-vs-authentik); [Zitadel vs Keycloak blog](https://zitadel.com/blog/zitadel-vs-keycloak)

**AWS Cognito**
- Since the late-2024 tier change, Cognito has three tiers — [markaicode (Nov 2026)](https://markaicode.com/pricing/amazon-cognito-pricing/); [dev.to](https://dev.to/rafagross/amazon-cognito-pricing-tiers-mau-counting-and-the-defaults-that-inflate-the-bill-25hg); [idppricing](https://idppricing.com/idp/aws-cognito/):
  - **Lite:** from $0.0055/MAU, falling with volume.
  - **Essentials:** the default for new pools; 10k MAU free, then $0.015/MAU.
  - **Plus:** $0.02/MAU with no free tier; adds threat protection (risky sign-in, compromised credentials) and a 99.99% SLA.
- **SAML/OIDC federated users** get only 50 free MAU, then cost $0.015/MAU on every tier. Pools created before the change reportedly keep a 50,000-MAU free allowance — [markaicode](https://markaicode.com/pricing/amazon-cognito-pricing/); [frontegg](https://frontegg.com/guides/aws-cognito-pricing)
- Estimate: ~$275/month at 100k MAU and ~$5,225/month at 1M MAU, with advanced security extra — [CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/)

**WorkOS, Clerk, Ory, FusionAuth, Stytch, Descope**
- WorkOS AuthKit is free up to 1M MAU. SSO connections are billed separately at about $125 per connection per month. Estimate: $0 at 100k MAU and ~$3,500/month at 1M (driven by SSO and SCIM) — [CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/); [techplained](https://www.techplained.com/best-auth-providers)
- Clerk: ~$1,025/month at 100k MAU ($25 + 50k × $0.02) and ~$17,225/month at 1M. It bills on retained users, so these are upper bounds — [CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/); [Clerk pricing explained](https://clerk.com/articles/clerk-pricing-explained)
- FusionAuth uses plans, not per-MAU metering. Community (self-hosted) is free; Starter is $162/month on an annual basis; Essentials is $2,970/month; Enterprise is by quote. Estimate: ~$400/month at 100k and ~$3,000/month at 1M — [futurepicker](https://futurepicker.com/en/okta-alternatives-clerk-auth0-workos-descope-fusionauth-2026-en/); [CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/)
- Ory Network Production: $70/month base plus $0.14 per "aDAU" (average daily active user). Another comparison estimates ~$350/month at 100k MAU. The two figures do not reconcile cleanly — [CIAM Compass Ory vs FusionAuth](https://guptadeepak.com/ciam-compass/compare/ory-vs-fusionauth/); [skycloak](https://skycloak.io/blog/the-top-11-identity-as-a-service-idaas-powerhouses-on-the-market/)
- Stytch: ~$950/month at 100k and ~$6,200/month at 1M. Descope: ~$850/month at 100k and ~$5,800/month at 1M — [CIAM Compass](https://guptadeepak.com/ciam-compass/guides/ciam-pricing-at-scale-2026/)

**Better Auth (TypeScript library)**
- The `@better-auth/sso` plugin supports OIDC, OAuth2 and SAML 2.0 identity providers that customers can register at runtime, one per organization. Looking up a provider by organization slug requires the organization plugin, and SSO users can be added to the linked organization automatically. SAML first appeared in v1.3. A v1.8 beta docs set exists — [Better Auth SSO docs](https://better-auth.com/docs/plugins/sso); [v1.8 beta docs](https://better-auth.com/docs/beta/plugins/sso); [Better Auth 1.3 blog](https://better-auth.com/blog/1-3)
- WorkOS publishes a guide to adding WorkOS enterprise SSO and SCIM to a Better Auth app (targeting 1.7.x), which suggests teams pair the two for enterprise SSO — [WorkOS blog](https://workos.com/blog/add-enterprise-sso-scim-better-auth-app)

### Inferences
- **Keycloak** covers IVU's needs out of the box: OIDC and SAML, brokering per organization (franchise BYO-IdP), MFA and passkeys, session revocation, and organization groups for franchise sub-structure. Organization groups and FGAP v2 for organizations (26.6–26.7) mean franchise admins can manage their own organization without realm-wide rights. The main costs are staffing (Java/Quarkus, Infinispan, theming and SPI extensions are foreign to a TypeScript team), CVE patching cadence (several CVEs in the Organization login flow in 2026), and running multi-site HA per residency region. Keycloak's realm and organization model does not express HQ → region → country → franchise → centre natively beyond organization groups. Keep that hierarchy in the authorization layer, not in the IdP.
- **Data residency** with self-hosted Keycloak probably means separate deployments (or realms in regional clusters) per residency zone. That multiplies the operational burden. Managed SaaS IdPs need region-specific tenants for the same effect: Auth0 has regional tenants, and Cognito pools are regional.
- **Cost at 100k–500k MAU:** Cognito and WorkOS are the cheapest managed options. Auth0 B2B at that scale is Enterprise-quote territory, likely tens of thousands of dollars a month at 500k (inferred from ~$9.5k at 1M for B2C-style usage plus B2B uplift; no public figure). Interpolating linearly from the CIAM Compass figures, very roughly: Auth0 ~$5k, Cognito ~$2.5k, Clerk ~$8.5k, WorkOS ~$1.5–2k (SSO-driven) and FusionAuth ~$1.5k per month at 500k. These are my interpolations, not published numbers.
- **Cognito's federated-MAU pricing hurts IVU.** If many students sign in through a franchise's own IdP, each one counts as a $0.015 federated MAU with almost no free allowance.
- **Zitadel's AGPL** is unlikely to bind IVU if it runs Zitadel unmodified as its own IdP. Modifications offered as a service to franchisees could arguably trigger the AGPL. Get legal review, or buy the commercial licence.
- **Better Auth** keeps identity data in IVU's own Postgres, which helps with residency and costs nothing per MAU. But IVU would then own the hardening, SAML edge cases and security audits. That is risky for a platform that requires privileged-user MFA and break-glass access.

### Gaps
- I did not fetch official pricing pages for Auth0, Okta Customer Identity, Ory Network, Zitadel Cloud, WorkOS or Clerk; all figures come from third-party sources. No vendor publishes a 500k-MAU price.
- I did not research Keycloak managed hosting options (Red Hat build of Keycloak support, Phase Two, Cloud-IAM, Skycloak, Inteca) for current prices.
- I could not find exact release dates for each Keycloak 26.x minor version. The cadence appears to be roughly one minor release per quarter in 2026 (26.6 in April, the organization FGAP post in May, 26.8.2 around November).
- I did not verify Zitadel's multi-tenancy model (instances, organizations, projects) or its v4 changes this session.
- I did not verify the Ory Kratos/Hydra self-hosted licence (Apache 2.0) or recent Ory licensing changes this session.

## Authorization: OpenFGA vs SpiceDB, Cerbos, Permit.io, Oso, Casbin, Amazon Verified Permissions

### Takeaway
OpenFGA, a CNCF Incubating project since late October 2025, fits IVU's deep hierarchy well: parent-relation inheritance in Zanzibar-style ReBAC. Its CEL conditions handle time-bound delegation and break-glass natively, since conditional tuples expire by evaluation and ListObjects honours conditions. SpiceDB is the closest peer (Apache 2.0, with caveats and expiring relationships, plus a commercial AuthZed cloud). Cerbos is stateless and policy-based, which suits ABAC but does not store relationships. Amazon Verified Permissions (Cedar) became cheap after a 97% price cut in 2025 but is AWS-locked. The Oso open-source library is deprecated, and Oso's ownership appears to be in flux.

### Cited Findings
**OpenFGA**
- Accepted into CNCF **Incubation**. CNCF announced it on 11 Nov 2025; several sources give 28 Oct 2025 as the vote date — [CNCF blog](https://www.cncf.io/blog/2025/11/11/openfga-becomes-a-cncf-incubating-project/); [OpenFGA blog](https://openfga.dev/blog/incubation-announcement); [idsync](https://idsync.com/directory/openfga)
- Originally built by Auth0/Okta and donated to the CNCF in 2022. Maintainers come from Okta and Grafana Labs. The managed version is Auth0 FGA / Okta FGA — [druce.ai wiki](https://druce.ai/governance/wiki/vendors/openfga); [GitHub org](https://github.com/openfga)
- Conditions (from the official docs):
  - A named condition is a CEL expression with typed parameters, for example `current_time < grant_time + grant_duration`. A type restriction such as `user with non_expired_grant` forces tuples to carry the condition.
  - Persisted tuple context and request context are merged, and persisted values win.
  - Limits: tuple condition context max 32 KB; request max 512 KB; default max CEL evaluation cost 100.
  - ListObjects supports conditions, so results depend on request context such as the current time.
  - Use cases include temporal access, IP allowlists, geo-fencing and resource attributes.
  - Source: [OpenFGA docs: Conditions](https://openfga.dev/docs/modeling/conditions)
- A KubeCon EU 2026 talk covered "OpenFGA for Agents: Safe Delegation" — [TalksIntel](https://talksintel.ai/cloud-infrastructure/conferences/kubecon-eu-2026/openfga-for-agents-safe-delegation-in-5-minutes/)
- Security history: an advisory reports that OpenFGA ≤ v1.3.0 could return more objects than authorised from ListObjects (an authorization bypass). The CNCF self-assessment notes that Check, ListObjects and ListUsers cap concurrent graph paths and enforce depth limits — [GitHub advisory GHSA-jcf2-mxr2-gmqp](https://github.com/advisories/GHSA-jcf2-mxr2-gmqp); [CNCF TAG-Security self-assessment](https://tag-security.cncf.io/community/assessments/projects/openfga/self-assessment/)

**SpiceDB / AuthZed**
- SpiceDB is Apache 2.0 and free to self-host, with no relicensing. AuthZed offers a usage-based cloud (reported from ~$2/hour), dedicated deployments and a self-hosted enterprise licence priced per region and per vCPU. Some capabilities, such as audit logging, are reserved for SpiceDB Enterprise — [idsync AuthZed](https://idsync.com/directory/authzed); [Permit.io authz-as-a-service guide](https://www.permit.io/blog/authorization-as-a-service); [Oso SpiceDB alternatives](https://www.osohq.com/learn/spicedb-alternatives-authorization-tools-comparison)

**Cerbos**
- The Cerbos PDP is open source, free and stateless. Cerbos Hub is an optional commercial control plane for authoring, testing, distribution and audit-log aggregation, priced by monthly active principals. Reported tiers: $0 up to 100 principals; Growth from $25/month — [Permit.io guide](https://www.permit.io/blog/authorization-as-a-service); [guptadeepak PBAC tools](https://guptadeepak.com/tools/top-5-authorization-pbac-tools-2026/)

**Permit.io**
- Free Community tier. Reported prices: Startup from $5/month and Pro from $25/month, with Enterprise custom. Older material cites ~$150/month for 10k MAU, so figures conflict — [devtoollab](https://devtoollab.com/blog/best-authorization-permissions-tools); [gbhackers](https://gbhackers.com/best-fine-grained-authorization-compared/). Note that Permit.io writes many of the comparison articles cited here.

**Oso**
- The legacy open-source Oso library (Polar) is **deprecated** but not end-of-lifed; critical fixes continue. The docs point to Oso Cloud (managed). Oso Cloud SDKs are still published (Ruby gem 1.10.1, around Feb 2026) — [GitHub osohq/oso](https://www.github.com/osohq/oso); [Oso changelog](https://www.osohq.com/docs/changelog)
- Unverified: a LinkedIn profile claims the Oso team is joining Temporal and that Tiny is taking over Oso Cloud. An aggregator claims an acquisition by Tiny Ltd in October 2026 — [LinkedIn](https://nl.linkedin.com/in/revekafili); [Permit.io guide](https://www.permit.io/blog/authorization-as-a-service). **Treat this as unconfirmed, but it is a vendor-stability red flag.**

**Amazon Verified Permissions (Cedar)**
- In June 2025 AWS cut single authorization request prices by up to 97%, to **$5 per million** (IsAuthorized and IsAuthorizedWithToken) — [AWS What's New (June 2025)](https://aws.amazon.com/about-aws/whats-new/2025/06/amazon-verified-permissions-reduces-price/)
- Cedar was reportedly accepted as a CNCF Sandbox project on 8 Oct 2025 (a single secondary source). The Cedar engine (Rust) is open source and free — [druce.ai wiki](https://druce.ai/governance/wiki/vendors/amazon-verified-permissions)

**Casbin**
- I collected no sources on Casbin this session.

### Inferences
- **Hierarchy (HQ → region → country/master franchise → franchise → centre):** ReBAC engines (OpenFGA, SpiceDB) model this directly. Each unit has a `parent` relation, and roles inherit down the tree (for example, `admin from parent`). Moving a franchise to another country is then one tuple change. Policy engines (Cerbos, Cedar without entity store data, OPA) need the ancestor chain passed in on every request, or need an attribute lookup.
- **Time-bound, revocable delegation and break-glass:** OpenFGA conditional tuples with grant_time and duration give automatic expiry. Deleting the tuple revokes access immediately. You still need audit logging, approval workflow and alerting around break-glass outside the engine. SpiceDB has comparable caveats and relationship expiration (from prior knowledge; not verified this session).
- **Operational burden:** Self-hosted OpenFGA or SpiceDB needs its own datastore (Postgres works for both), a tuple-sync pipeline from the source-of-truth database, and consistency tuning. Managed options include Okta FGA (pricing not public), AuthZed Cloud and Oso Cloud. Cerbos PDP is the lightest to run (stateless sidecar) but leaves relationship data to the application.
- **Data residency:** Self-hosted engines can be deployed per region. With managed FGA services, check regional availability.
- **Licensing:** OpenFGA, SpiceDB and Cerbos PDP are Apache 2.0 (OpenFGA and SpiceDB per the sources above; Cerbos is described as open source). No AGPL risk.
- **Choice:** OpenFGA is a defensible primary choice given its CNCF backing, a Node SDK from the maintainers, conditions, and a managed fallback in Okta FGA if IVU moves to Auth0. SpiceDB is the main alternative if stronger consistency semantics (ZedTokens) and a commercial support path matter more. Avoid building new on Oso OSS.

### Gaps
- No public benchmark numbers for OpenFGA or SpiceDB latency or throughput were collected this session.
- I did not confirm the OpenFGA latest version number or verify its Node SDK version.
- No Okta/Auth0 FGA pricing was found.
- Casbin was not researched.
- I did not verify Permit.io's current pricing on its official page.
- Oso's ownership is not confirmed by any primary source.

## Combining an external authorization service with PostgreSQL row-level security: pitfalls and best practices

### Takeaway
Use the external engine (OpenFGA) as the authoritative decision point at the API and object level. Use Postgres RLS as a coarse defence-in-depth tenant wall, for example franchise_id or residency-region scoping set from a verified session variable. Do not try to mirror the full ReBAC graph in RLS. Known footguns include table owners and BYPASSRLS roles silently skipping RLS, RLS not protecting columns, and drift between FGA tuples and database rows.

### Cited Findings
- Table owners bypass RLS unless `FORCE ROW LEVEL SECURITY` is set. If the app connects as the table owner, RLS does nothing. Never grant BYPASSRLS to application roles, and test with non-superuser accounts — [Bytebase: Postgres RLS footguns](https://www.bytebase.com/blog/postgres-row-level-security-footguns/)
- RLS filters rows only. Sensitive columns in allowed rows remain visible — [Bytebase RLS limitations](https://www.bytebase.com/blog/postgres-row-level-security-limitations-and-alternatives/)
- Permit.io argues that RLS alone is not enough for production authorization and that time-based access is awkward to express in RLS — [Permit.io RLS guide](https://www.permit.io/blog/postgres-rls-implementation-guide)
- Recommended pattern (WorkOS FGA + Postgres): pre-filter by querying FGA for the object IDs a user can access, then put those IDs in the SQL WHERE clause — [WorkOS blog](https://workos.com/blog/how-to-build-row-level-access-control-with-workos-fga-and-postgres); [repo](https://github.com/workos/fga-row-level-access-control-postgres)
- Discussion of when RLS is and is not appropriate — [Neon blog](https://neon.com/blog/is-postgres-rls-for-everything-and-everyone)
- OpenFGA's ListObjects has had a bypass bug in the past (≤ v1.3.0), and graph traversal is capped by depth and path limits — [GHSA-jcf2-mxr2-gmqp](https://github.com/advisories/GHSA-jcf2-mxr2-gmqp); [CNCF self-assessment](https://tag-security.cncf.io/community/assessments/projects/openfga/self-assessment/)

### Inferences
- **Split responsibilities.** RLS enforces invariant walls that rarely change: tenant or franchise ID, and residency region. It reads them from `current_setting('app.franchise_id')`, set per transaction with `SET LOCAL` after the API verifies the JWT. OpenFGA decides fine-grained, delegated, hierarchical and time-bound access. Do not call FGA from inside RLS policies, because network calls from SQL are fragile and slow.
- **Connection pooling.** With PgBouncer in transaction mode, always use `SET LOCAL` inside an explicit transaction. Session-level settings can leak between tenants.
- **Lists vs single objects.** Use Check for single objects. For lists, either use ListObjects then `WHERE id = ANY($ids)`, which works for small or medium result sets but degrades with large ones because of traversal caps, or denormalise coarse scope (franchise or centre IDs) into rows and filter by the user's accessible scopes. Prefer filtering at unit level (centre IDs) over per-object IDs.
- **Consistency.** Write tuples and database rows through an outbox or transactional pattern so revocations reach FGA promptly. Revocation and break-glass expiry must not depend on cache TTLs; use higher-consistency reads for sensitive checks.
- **Deny by default.** Enable RLS with FORCE on every tenant table and add no permissive default policy. The application role is not the table owner and has no BYPASSRLS. Run separate migration and admin roles. Add CI tests asserting that cross-tenant queries return zero rows.
- **Column-level protection.** Use views, column grants or API-layer field filtering for PII; RLS does not cover columns.
- **Audit.** Log every FGA decision for privileged and break-glass paths, and alert on break-glass tuple creation.

### Gaps
- No primary source found that specifically documents OpenFGA + Postgres RLS together. The pattern above is synthesised from separate sources.
- No measured data on ListObjects performance at hundreds of thousands of objects per user scope.
