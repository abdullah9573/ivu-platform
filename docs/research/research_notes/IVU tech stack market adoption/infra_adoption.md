# Market adoption of cloud, infrastructure, DevOps, identity and observability tools (2025–2026)

Research date: 2026-12-16. IVU's choices being checked: AWS, ECS on Fargate, OpenTofu, GitHub Actions, OpenTelemetry + Grafana Cloud + Sentry, Keycloak, OpenFGA, Aurora PostgreSQL, ElastiCache Valkey.

Source-quality legend: [Primary] = the publisher's own data page or press release; [Secondary] = a news or blog summary; [Vendor-run] = a survey run by a vendor with a stake in the answer, so it may be biased.

## 1. Cloud market share 2026 (AWS, Azure, GCP), and AWS among startups and SaaS companies

### Takeaway
AWS is still number one but is losing share. Synergy puts it at 26% in Q3 2026, down from 29% a year earlier, while Google is gaining. Among developers, AWS has a clear lead: about 42–46% use it, against roughly 25% each for Azure and GCP.

### Cited Findings
- Synergy Research, Q3 2026: worldwide enterprise cloud infrastructure services spending was about $168B (earlier reports said $167.7B), up 55% year on year. Shares: AWS 26% (29% in Q3 2025), Microsoft 19% (20%), Google 16% (13%), Oracle 4% (3%), Alibaba 4%, SpaceX/xAI 3% (new), Anthropic 2% (new), CoreWeave 2%, Salesforce 2%. [Secondary, citing Synergy] — [CRN Asia](https://www.crnasia.com/news-network/2026/cloud-market-share-q3-google-cloud-gains-as-aws-loses-ground-anthropic-and-spacex-crack-into-top-10)
- AI-specific cloud services are about one-third of the total market, according to search-snippet summaries of Synergy's Q3 2026 data. I did not verify this on the primary page. — [TechInsights Q3 2026 update](https://techinsights.com/blog/global-cloud-market-q3-2026-growth)
- Older figures (an earlier quarter, about $107B market: AWS 29%, Microsoft 20%, Google 13%) still circulate. Do not mix them with the Q3 2026 data. — [TechTarget](https://www.techtarget.com/searchcloudcomputing/news/366634757/The-big-three-grab-two-thirds-of-107B-cloud-market-in-Q3)
- Stack Overflow Developer Survey 2026 (30,903 responses from 169 countries; 10,889 answered the cloud question; fielded Jun 23–Aug 5, 2026). Past-year use: AWS 41.8%, Azure 25.1%, Cloudflare 24.6%, Google Cloud 24.5%, Firebase 11.1%, Vercel 10.7%, DigitalOcean 9.6%, Hetzner 7.8%, Supabase 6.9%. [Secondary] — [Virtualization Review](https://virtualizationreview.com/articles/2026/10/06/stack-overflow-survey-aws-leads-cloud-usage-azure-and-google-nearly-tied.aspx)
- Stack Overflow 2025 (24,473 respondents to the cloud question): AWS 43.3% of all respondents and 45.9% of professionals; Azure 26.3% and 27.2%; GCP 24.6% and 24.3%. [Primary] — [SO 2025 Technology](https://survey.stackoverflow.co/2025/technology/)

### Inferences
- AWS's lead in revenue share is shrinking because AI/GPU spending is going to Google, Microsoft, Oracle and neoclouds. For ordinary web/SaaS workloads (CPU containers plus a managed database), AWS is still the most-used platform among developers by about 17 percentage points. That makes AWS a mainstream, low-risk choice for IVU.
- Canalys and Gartner IaaS numbers for 2026 were not retrieved. Historically they rank the providers in the same order as Synergy.

### Gaps
- I found no reliable 2025–2026 data on AWS share among startups or SaaS companies specifically. Vendor marketing claims exist but none came from a survey I could verify.
- I did not retrieve the Canalys Q3 2026 or Gartner 2025 IaaS market-share figures.

## 2. Container platforms: ECS vs EKS on AWS, and serverless containers

### Takeaway
No current independent source gives an ECS vs EKS split. Kubernetes dominates cloud-native community surveys, while ECS/Fargate is widely used among AWS-only teams. Datadog's latest report (2025 State of Containers and Serverless) does not publish the split.

### Cited Findings
- Datadog 2025 State of Containers and Serverless (data through Oct 2025; "thousands" to "tens of thousands" of Datadog customers, skewed toward cloud-heavy companies) [Vendor telemetry]:
  - Cloud Run is used by 70% of Google Cloud customers, Lambda by 65% of AWS customers, and Azure App Service by 56% of Azure customers.
  - 66% of organizations that use serverless functions also use a container orchestration service in the same cloud.
  - Most workloads, including those on ECS Fargate, Cloud Run, Azure Container Apps, Lambda and Kubernetes, use less than 50% of the memory and less than 25% of the CPU they request.
  - Karpenter's share of Kubernetes node provisioning rose from about 11% to about 34%.
  - The report gives no ECS vs EKS vs Fargate share.
  — [Datadog](https://datadoghq.com/state-of-containers-and-serverless)
- Historical Datadog data: Fargate's share of AWS container environments grew from 6% (2018) to 19% (2019) to 32% (2020). These are older reports, cited for trend only. — [Datadog container report 2020](https://datadoghq.com/container-report-2020)
- AWS says customers launch "billions of ECS tasks each week" and run "millions of EKS clusters". These are scale claims, not shares. An older, undated AWS quote said almost half of new AWS container customers chose ECS on Fargate. [Vendor] — [Last Week in AWS](https://www.lastweekinaws.com/blog/reader-mailbag-is-ecs-deprecated); [AWS Builder Center](https://builder.aws.com/content/3MDEoicn2ZmaPxtmiUyfGe7EizI/amazon-ecs-vs-amazon-eks-architecture-cost-skills-and-running-agentic-ai-workloads)
- CNCF Annual Survey 2025, as reported in a search summary: 82% of container users run Kubernetes in production. The sample is the cloud-native community, which favors Kubernetes. [Secondary snippet; not verified on the primary page] — [CNCF annual survey](https://www.cncf.io/reports/cncf-annual-survey/)
- Stack Overflow 2026: Kubernetes 26% and Docker 59.1% of respondents. [Secondary] — [Virtualization Review](https://virtualizationreview.com/articles/2026/10/06/stack-overflow-survey-aws-leads-cloud-usage-azure-and-google-nearly-tied.aspx). Stack Overflow 2025: Kubernetes 28.5% (all) and 30.1% (professionals). [Primary] — [SO 2025](https://survey.stackoverflow.co/2025/technology/)
- 6sense modeled share in "containers and microservices": ECS 2.29% vs EKS 1.80%. This is modeled technographic data and low quality. — [6sense](https://6sense.com/tech/containers-and-microservices/amazon-ecs-market-share)
- AWS was named a Leader in the 2026 Gartner Magic Quadrant for Container Management. [Vendor blog] — [AWS](https://aws.amazon.com/blogs/containers/aws-named-a-leader-in-the-2026-gartner-magic-quadrant-for-container-management/)

### Inferences
- Kubernetes (EKS) is the cross-cloud industry standard and is what most large or platform-engineering teams use. ECS on Fargate is a common, well-supported AWS-native choice for smaller ops teams. Choosing it at the start is defensible, but it is not "what most senior teams standardize on" at scale. Plan a possible path to EKS later.
- Serverless containers are mainstream across all three clouds (Cloud Run at 70% of GCP customers per Datadog).

### Gaps
- I found no 2025–2026 independent percentage for ECS vs EKS among AWS container users.
- I found no adoption figure for Azure Container Apps.

## 3. Infrastructure as code: Terraform vs OpenTofu vs Pulumi vs CDK vs CloudFormation

### Takeaway
Terraform is still the clear leader (about 18% of all SO respondents). OpenTofu is growing and highly admired, but its usage is about one-fifth of Terraform's (3.6% vs 18.3% in SO 2026). Pulumi is around 2%.

### Cited Findings
- Stack Overflow 2026 [Secondary]: Terraform 18.3% usage and 45.7% admired; Ansible 12%; OpenTofu 3.6% usage and 61.1% admired; Pulumi 2%. — [Virtualization Review](https://virtualizationreview.com/articles/2026/10/06/stack-overflow-survey-aws-leads-cloud-usage-azure-and-google-nearly-tied.aspx)
- Stack Overflow 2025 [Primary]: Terraform 17.8% (all) and 18.7% (professionals). OpenTofu and Pulumi were not in the content I retrieved. — [SO 2025](https://survey.stackoverflow.co/2025/technology/)
- Claims about OpenTofu share range widely: "about 12% of practitioners in early 2026, 27% evaluating", "28% in 2026", and "roughly 50% of Spacelift deployments use OpenTofu" (a single vendor's platform). All come from blogs or vendors and I could not verify them. [Low quality / Vendor] — [devstarsj blog](https://devstarsj.github.io/devops/cloud/iac/2026/04/24/terraform-vs-opentofu-2026-infrastructure-as-code-decision/); [DEV Community](https://dev.to/mechcloud_academy/opentofu-vs-terraform-in-2026-is-the-fork-finally-worth-it-3nd1)
- UK job market, six months to Aug 23, 2026: Terraform appeared in 2,324 permanent job ads (2.15% of IT vacancies) vs Pulumi in 45 (0.042%). [Secondary, citing ITJobsWatch-style data] — [commandlinux](https://commandlinux.com/statistics/terraform-vs-ansible-vs-pulumi-usage/)
- GitHub stars as of 2026-12-16, fetched from the GitHub API: hashicorp/terraform 50,491; opentofu/opentofu 31,239; pulumi/pulumi 26,006. [Primary, API] — [GitHub opentofu](https://github.com/opentofu/opentofu), [GitHub terraform](https://github.com/hashicorp/terraform)
- A CNCF Tech Radar survey (Nov 2026) on IaC exists, but I did not read it. — [CNCF PDF](https://www.cncf.io/wp-content/uploads/2026/11/CNCF-Tech-Radar-survey-W5-261020-3.pdf)
- Firefly State of IaC 2025 exists [Vendor-run], but I did not retrieve figures from it. — [Firefly](https://www.firefly.ai/state-of-iac-2025)

### Inferences
- The "Terraform-language/HCL" ecosystem (Terraform plus OpenTofu, about 22% combined in SO 2026) is the market standard. OpenTofu is the community/open-license branch of that standard and its admiration score beats Terraform's, so moving between the two is low-risk. OpenTofu is still the minority choice by usage.
- For a TypeScript team, CDK and Pulumi are alternatives, but neither is the market standard.

### Gaps
- I found no reliable usage numbers for AWS CDK or CloudFormation in 2025–2026 surveys.
- I did not retrieve figures from the Firefly, env0 or Spacelift 2025/2026 reports.

## 4. CI/CD: GitHub Actions vs GitLab CI vs Jenkins vs CircleCI

### Takeaway
GitHub Actions is the most-used CI/CD tool and is still growing: 47% of organizations in JetBrains' 2026 report, up from 41% in 2025. GitLab CI and Jenkins are flat or declining.

### Cited Findings
- JetBrains State of CI/CD 2026 (organizational use): GitHub Actions 47%, GitLab CI 32%, Jenkins 28%. [Vendor-run: JetBrains sells TeamCity; numbers from search snippets, as the primary page returned 403] — [JetBrains blog](https://blog.jetbrains.com/teamcity/2026/10/state-of-cicd-2026-report/); Jenkins confirms the 28% figure — [jenkins.io](https://www.jenkins.io/blog/tags/popularity/)
- JetBrains State of CI/CD 2025 (reported as 805 full-time tech workers): organizational use was GitHub Actions 41%, GitLab CI 34%, Jenkins 31%, Azure DevOps Server 14%; personal use was GitHub Actions 62%, GitLab CI 24%, Jenkins 14%. 32% of organizations use two CI tools and 9% use three or more. GitHub Actions is used much more at small companies, while enterprises still lean on Jenkins and GitLab. [Vendor-run; secondary summary] — [ITmedia](https://atmarkit.itmedia.co.jp/ait/articles/2510/14/news037.html); [JetBrains blog 2025](https://blog.jetbrains.com/teamcity/2025/10/the-state-of-cicd/)

### Inferences
- GitHub Actions is the de facto default for new SaaS and startups, and its share is rising year on year. IVU's choice matches the market standard.

### Gaps
- I found no 2026 CircleCI figure.
- Stack Overflow CI/CD numbers for 2025–2026 were not in the content I retrieved.

## 5. Observability: vendor share, OpenTelemetry adoption, Sentry

### Takeaway
OpenTelemetry has become a standard: 76% of organizations invest in it, nearly the same as Prometheus at 77%, and it has stronger momentum. Datadog is the most-used commercial APM among developers (about 9% of SO respondents). Grafana Labs is a Gartner Leader. I found no independent global market-share percentages.

### Cited Findings
- Grafana Labs Observability Survey 2026 (1,363 responses, 76 countries, fielded Oct 1, 2025–Jan 2026, run by Censuswide) [Vendor-run: Grafana]:
  - OpenTelemetry: 76% invest in it, but only 10.3% use it in all production workloads. Prometheus: 77% invest, 21.3% in all production. 65% invest in both.
  - OpenTelemetry signals in use: metrics 57%, traces about 50%, logs 48%, profiles 9%.
  - 35% are evaluating or building a proof of concept with OpenTelemetry, vs 18% for Prometheus. 47% increased OpenTelemetry investment, vs 42% for Prometheus.
  - 50% use SaaS observability in some form (42% in 2025).
  - 77% say open source and open standards are important.
  — [Grafana survey 2026](https://grafana.com/observability-survey/2026/); [Press release](https://grafana.com/press/2026/03/18/grafana-labs-4th-annual-observability-survey-reveals-a-field-at-a-crossroads-ai-economics-complexity-and-the-enduring-power-of-open-source/)
- Stack Overflow 2025 [Primary]: Prometheus 11.8% (all) and 12.1% (professionals); Datadog 8.9% and 9.7%; New Relic 3.8% and 4.0%. — [SO 2025](https://survey.stackoverflow.co/2025/technology/)
- 2025 Gartner Magic Quadrant for Observability Platforms. Leaders: Chronosphere, Coralogix, Datadog, Dynatrace, Elastic, Grafana Labs, IBM, New Relic. Challengers: Splunk, AWS, Microsoft, Alibaba, LogicMonitor. [Secondary; the edition may differ] — [Network World](https://www.networkworld.com/article/4197973/ai-workloads-shake-up-observability-market.html); Datadog has been a Leader for five years in a row [Vendor PR] — [Datadog](https://www.datadoghq.com/newsroom/press-releases/datadog-named-a-leader-in-the-2025-gartner-magic-quadrant-for-observability-platforms/)
- Datadog had a 52.3% share of Japan's operations management and observability segment in FY2025, per Fuji Chimera Research, as relayed by a Datadog employee. [Unverified, vendor-relayed] — [LinkedIn](https://tw.linkedin.com/in/pierre-chang-73803a86)
- Market size estimates conflict: $2.9B vs $22.8B for 2025, depending on definition. Gartner forecasts $14.3B by 2028. — [MarketsandMarkets](https://www.marketsandmarkets.com/ResearchInsight/observability-tools-and-platforms-market.amp); [worldmetrics](https://worldmetrics.org/observability-industry-statistics/)
- GitHub stars as of 2026-12-16 [Primary, API]: grafana/grafana 78,560; getsentry/sentry 45,996; open-telemetry/opentelemetry-collector 7,875. — [GitHub](https://github.com/grafana/grafana), [GitHub](https://github.com/getsentry/sentry)

### Inferences
- Choosing OpenTelemetry for instrumentation is the market direction: it is vendor-neutral, and investment in it is now equal to Prometheus. Grafana Cloud is a mainstream Leader-tier backend. Datadog is the most common commercial "default" among well-funded teams.
- Sentry is very widely used for error tracking (about 46k GitHub stars), but I found no survey percentage for it.

### Gaps
- I found no independent global revenue-share percentages for Datadog, Dynatrace, Splunk, New Relic, Elastic or Grafana (Gartner ITOM market share is paywalled).
- I found no Sentry usage percentage in 2025–2026 surveys.
- I did not retrieve the CNCF OpenTelemetry adoption figures.

## 6. Identity and authorization: Auth0/Okta, Cognito, Keycloak, Entra ID, Firebase Auth, Clerk; OpenFGA, SpiceDB, Cerbos, OPA

### Takeaway
I found no credible survey or analyst share data for customer identity (CIAM) tools. By community metrics, Keycloak is the most-used open-source identity provider (about 38k GitHub stars, far ahead of other open-source options). Auth0 is described as the default in enterprise deals. In authorization, OPA (CNCF graduated) is the most widely used policy engine. OpenFGA (CNCF incubating since Oct 2025) leads Zanzibar-style systems on Docker pulls, while SpiceDB has more GitHub stars.

### Cited Findings
- GitHub stars as of 2026-12-16, from the GitHub API [Primary]: keycloak/keycloak 38,388; authelia 29,941; authentik 26,683; zitadel 15,826; supertokens-core 15,341; logto 15,058; ory/kratos 14,046. — [GitHub keycloak](https://github.com/keycloak/keycloak)
- Docker Hub pulls for keycloak/keycloak: 21.2M as of 2026-12-16 [Primary, API]. Keycloak also publishes to quay.io, which is its main registry, so this undercounts. — [Docker Hub](https://hub.docker.com/r/keycloak/keycloak)
- Website-detection data: Auth0 is more popular than Keycloak in every segment measured, and Keycloak is 2.1 times more popular than Clerk. This misses self-hosted and non-web deployments. [Technographic, low quality] — [wmtips](https://www.wmtips.com/technologies/compare/clerk-vs-keycloak/); [wmtips Auth0 vs Keycloak](https://www.wmtips.com/technologies/compare/auth0-vs-keycloak/)
- Analyst commentary: Auth0 shows up in most enterprise CIAM deals, while Clerk, Stytch and WorkOS win on ease of adoption. [Sacra, AI-generated analyst chat] — [Sacra](https://sacra.com/chat/h/1c730c65-bd74-4ed1-8a3f-b7964896ae73/)
- Keycloak is Apache 2.0 licensed and sponsored by Red Hat/IBM. The current release is 26.x. — [Authgear](https://www.authgear.com/post/keycloak-vs-auth0) [Vendor competitor]
- OpenFGA moved to CNCF Incubating on Oct 28, 2025 (Sandbox since 2022). — [CNCF](https://www.cncf.io/blog/2025/11/11/openfga-becomes-a-cncf-incubating-project/); [OpenFGA](https://openfga.dev/blog/incubation-announcement)
- OPA is a CNCF graduated project. AWS's Cedar joined the CNCF Sandbox in Jan 2026. — [InfoQ](https://www.infoq.com/news/2026/01/cedar-joins-cncf-sandbox)
- Authorization tools as of 2026-12-16, from the GitHub and Docker Hub APIs [Primary]:
  - GitHub stars: OPA 12,594; SpiceDB 7,281; OpenFGA 6,284; Cerbos 4,692.
  - Docker Hub pulls: openfga/openfga 53.2M; authzed/spicedb 15.2M. SpiceDB also publishes to ghcr/quay, so its count is a lower bound.
  — [GitHub OpenFGA](https://github.com/openfga/openfga), [GitHub SpiceDB](https://github.com/authzed/spicedb)

### Inferences
- For self-hosted, open-source, multi-tenant B2B/university identity (SAML/OIDC federation with universities), Keycloak is the dominant open-source choice. Managed Auth0/Okta is the commercial default. Cognito is used mainly by AWS-native teams that want minimal operations. Entra ID is the dominant workforce identity provider, which matters for university SSO federation, not for CIAM.
- Fine-grained relationship-based authorization (Zanzibar-style) is still an early-adopter category. OpenFGA and SpiceDB are the two leaders, and neither is yet a "mass market standard". OpenFGA has the CNCF backing.

### Gaps
- I found no credible 2025–2026 survey or analyst market-share data for Auth0/Okta, Cognito, Entra ID, Firebase Auth or Clerk among developers.
- I found no npm download comparison (for example @auth0 vs @clerk vs keycloak-js); I did not collect it.

## 7. Databases and cache: PostgreSQL vs MySQL vs MongoDB; Redis vs Valkey

### Takeaway
PostgreSQL is the most-used database among developers (55.6% in SO 2025, reportedly about 58% in SO 2026) and the fastest-rising engine on DB-Engines. Redis still dominates cache usage (28% vs Valkey's 2.4% in SO 2025). Valkey is now the recommended engine on ElastiCache and is offered by Google Cloud.

### Cited Findings
- Stack Overflow 2025 (26,083 respondents to the database question) [Primary]: PostgreSQL 55.6% (all) and 58.2% (professionals); MySQL 40.5% and 39.6%; SQLite 37.5% and 36.9%; Redis 28% and 30.7%; MongoDB 24% and 24.3%; Valkey 2.4% and 2.5%. — [SO 2025](https://survey.stackoverflow.co/2025/technology/)
- Stack Overflow 2026: PostgreSQL is reported at about 57.9–58%, SQLite about 42%, MySQL about 35%. [Secondary; not verified on survey.stackoverflow.co/2026] — [cadence blog](https://cadence.withremote.ai/blog/stack-overflow-survey-2026); [SO blog announcement](https://stackoverflow.blog/2026/10/06/the-results-of-the-2026-developer-survey-are-here/)
- Valkey was among the most admired databases in SO 2025 (64.7%, just behind PostgreSQL). [Secondary] — [DEV Community](https://dev.to/davidshq/thoughts-on-stackoverflow-2025-developer-survey-part-1-3d5o)
- DB-Engines, November 2026: Oracle lost 143.63 points over the year, while fourth-place PostgreSQL gained 38.32 and is 3.84 points behind third-place SQL Server. [Secondary] — [x-cmd](https://www.x-cmd.com/blog/261210-database-ladder/). PostgreSQL had the largest score gain in H1 2026 (+21.97). [Redgate PR] — [Redgate](https://www.red-gate.com/our-company/newsroom/press-releases/db-engines-postgresql-leads-h1-2026-database-growth-as-data-platforms-gain-momentum/). In July 2026, PostgreSQL was fourth with a score of 687. — [HelloGitHub](https://hellogithub.com/report/db-engines)
- Valkey history: forked from Redis OSS 7.2.4 under the BSD-3 license after Redis's March 2024 license change. Redis added AGPLv3 as an option in May 2025. — [encore.dev](https://encore.dev/articles/valkey-vs-redis); [DEV Community](https://dev.to/synsun/redis-vs-valkey-in-2026-what-the-license-fork-actually-changed-1kni)
- AWS describes Valkey as the "recommended engine" on ElastiCache. Valkey 9.0 launched in May 2026 and 9.1 in June 2026 in all regions. AWS claims Valkey is "the default key-value datastore across nearly every major cloud provider and open source distribution". [Vendor] — [AWS Valkey 9.0](https://aws.amazon.com/about-aws/whats-new/2026/05/valkey-amazon-elasticache/); [AWS "Valkey turns two"](https://aws.amazon.com/blogs/database/valkey-turns-two/)
- Google Memorystore for Valkey: Valkey 9.0 became generally available in March 2026. [Search snippet] — [AWS/Valkey context](https://aws.amazon.com/blogs/opensource/why-aws-supports-valkey)
- Linux distros: a claim that Valkey is the default package on Ubuntu, Debian and Fedora appeared only in a LinkedIn post and is unverified. — [LinkedIn](https://bg.linkedin.com/in/lgrozdanov)
- Repository metrics as of 2026-12-16 [Primary, API]: GitHub stars are redis/redis 77,971 vs valkey-io/valkey 28,067. Docker Hub pulls are library/redis about 11.96B (all-time) vs valkey/valkey about 482M. — [GitHub Valkey](https://github.com/valkey-io/valkey)

### Inferences
- PostgreSQL is the clear market standard for new projects, and Aurora PostgreSQL is a mainstream managed choice.
- Valkey is the "new default" on hyperscaler managed caches (AWS, Google), while self-hosted and developer mindshare is still mostly Redis. Because Valkey is protocol-compatible, IVU's choice of ElastiCache Valkey follows AWS's own recommendation and carries little lock-in risk.

### Gaps
- I did not retrieve the December 2026 DB-Engines ranking (latest found: November 2026, via a secondary source).
- I found no independent measure of the share of new projects using PostgreSQL beyond SO usage.
- I did not verify Linux distro defaults for Valkey from primary sources (Fedora/Debian package pages).
- Redis and Valkey percentages for SO 2026 were not found.
