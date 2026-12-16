# Cloud Provider, Compute, IaC and Observability Options for IVU (as of mid-December 2026)

Research date: 2026-12-16. Method: web searches and page fetches (about 17 tool calls). Many 2026 sources are secondary blogs or vendor comparison sites, and these are flagged where it matters. Primary pages fetched directly: the AWS Regions page, the AWS App Runner availability-change documentation (via search excerpt), and the Grafana Cloud pricing page.

## Q1. Cloud choice: AWS vs Azure vs Google Cloud (vs Oracle and regional clouds), regions, data laws, managed PostgreSQL, startup credits, AI access

### Takeaway
None of AWS, Azure or Google Cloud has a region in Pakistan, and none has announced one. Pakistani workloads normally run from the UAE, Bahrain, Qatar, Saudi Arabia or India. Pakistan still has no enacted data protection law (the bill is a draft that would localise "critical personal data"). Saudi Arabia's PDPL is moving toward in-Kingdom storage by default (draft amendments, consultation closed 5 Nov 2026). Saudi in-Kingdom hosting is now available on Google Cloud (Dammam, since 2023) and Oracle (Riyadh/Jeddah). Azure Saudi Arabia East is in preview or rolling out in Q4 2026. AWS's Saudi region is still listed as "announced" on AWS's own page as of 16 Dec 2026. AWS remains the largest cloud, but its share is shrinking. AWS is a defensible default for IVU. The main gaps against IVU's needs are the Saudi region (pending) and the fact that GCP had in-Kingdom Saudi capacity first.

### Cited Findings

**Market position**
- Synergy Research Q3 2026 (secondary reports): AWS ~26%, Microsoft ~19%, Google ~16% of worldwide cloud infrastructure services. The Q3 2026 market was about $167.7B (+~55% YoY). AWS was ~29% in Q3 2025 and ~31% in Q3 2024, and Google rose from 13% (Q3 2025) to 16%. These figures come from secondary coverage, not Synergy's own release. — [ieudora.com, 19 Nov 2026](https://ieudora.com/2026/11/19/cloud-market-share-2026/); [marketintelligencetools.com](https://marketintelligencetools.com/reports/cloud-market-share/); [shattered.io](https://shattered.io/aws-falls-28-percent-google-cloud-record-15-2026/)

**Pakistan: regions**
- No in-country region from any of the three hyperscalers. Pakistani teams typically use the UAE, Bahrain or Mumbai. — [techjacksolutions.com](https://techjacksolutions.com/cloud-tools/foundations/cloud-regions-zones-data-residency/); [1soluk.com, Google Cloud in Pakistan](https://1soluk.com/blog/google-cloud-pakistan-regions-data-residency-partners.html)
- For Google, the nearest regions to Pakistan are Doha, Dammam, Mumbai and Delhi. AWS has India regions in Mumbai and Hyderabad, and Azure in Pune, Chennai and Mumbai. None of the three has announced Pakistan plans (article ~4 months old). — [1soluk.com](https://1soluk.com/blog/google-cloud-pakistan-regions-data-residency-partners.html); [khalidmasood.com](https://khalidmasood.com/from-chromebooks-to-cloud-pakistan-30-billion-it-economy/)
- No official provider announcement of a Pakistan region was found in any 2026 search. This is evidence of absence from secondary sources only.

**Pakistan: data protection law**
- Pakistan has no enacted comprehensive data protection law as of Oct 2026. The Personal Data Protection Bill is still a draft. Sources disagree on its stage: one says it has cleared Cabinet and awaits Parliament, another says a revised draft had not been finalised or submitted as of May 2026, and an Oct 2026 source says it has not passed Parliament. — [pakcec.com 2026 guide](https://pakcec.com/data-protection-law-pakistan/); [cybersilo.tech](https://cybersilo.tech/pakistan-personal-data-protection-bill); [bvlogic.com](https://bvlogic.com/b2b/pakistan/); [irfanlaw.com](https://irfanlaw.com/blog/data-protection-peca-businesses-pakistan.html)
- The draft reportedly requires "critical personal data" to be processed only on servers in Pakistan. It would allow cross-border transfers only to jurisdictions with adequate protection or under approved mechanisms. There is currently no general statutory restriction on exporting personal data, and PECA 2016 (amended 2025) is the main criminal statute in use. — [recordinglaw.com](https://www.recordinglaw.com/world-laws/world-data-privacy-laws/pakistan-data-privacy-laws/); [bvlogic.com](https://bvlogic.com/b2b/pakistan/); [1originn.com on PECA](https://1originn.com/blog/peca-2016-explained-for-businesses/)
- The draft creates a National Commission for Personal Data Protection. Its status is unclear across sources. — [Wikipedia](https://en.wikipedia.org/wiki/National_Commission_for_Personal_Data_Protection)

**Saudi Arabia: PDPL and regions**
- SDAIA published draft amendments to the PDPL Implementing Regulations for public consultation from 6 Oct to 5 Nov 2026. No final text had been published as of late Nov 2026. The proposed change to Article 23 adds a default requirement to store personal data inside the Kingdom, while still allowing transfers abroad under the law. Registration would become mandatory for controllers that transfer data abroad (proposed Art. 34), and the rules would take effect 60 days after publication in the Official Gazette. — [Clyde & Co, Oct 2026](https://www.clydeco.com/en/insights/2026/10/sdaia-publishes-draft-amendments-to-the-pdpl); [Lexology, 10 key changes](https://www.lexology.com/library/detail.aspx?g=9a9b2d89-6c5f-41e1-8b9c-91de913836a5); [saudicompliance.com](https://saudicompliance.com/en/insights/sdaia-pdpl-implementing-regulation-draft-amendments/)
- Current transfer rules (PDPL Art. 29): a transfer must not harm national security, the destination must offer protection no lower than the PDPL's, and only the minimum data may be transferred. One law firm reads the draft as allowing a Saudi primary copy plus lawful processing abroad, but says that keeping the only copy abroad would be hard to reconcile. — [Clyde & Co](https://www.clydeco.com/en/insights/2026/10/sdaia-publishes-draft-amendments-to-the-pdpl)
- AWS's official Regions page (fetched 16 Dec 2026) lists 40 launched regions and 127 AZs, plus one announced region in Saudi Arabia (4 AZs announced) with no date. — [AWS Regions and AZs](https://aws.amazon.com/about-aws/global-infrastructure/regions_az/)
- Secondary sources say AWS's Saudi region is "on track for December 2026" (a $5.3B investment, 3 AZs, with HUMAIN's ALLaM model planned for Bedrock). Some low-authority sites claim a launch as "me-central-2" in Jan 2026, but that conflicts with AWS's own page and should be treated as false or unverified. — [AWS Builder Center](https://builder.aws.com/content/3JYWGEZ8wa6SraEB59GQp89MIc3/aws-is-coming-to-saudi-arabia-what-the-dollar53-billion-cloud-region-means-for-developers); [Dealroom](https://app.dealroom.co/news/note/aws-commits-5-3b-to-saudi-cloud-region-launching-december-2026); [vision2030.ai tracker](https://vision2030.ai/sectors/technology/saudi-arabia-cloud-regions/); contradicted by [dcpulse.com](https://dcpulse.com/project/aws-saudi-arabia-region-launch-jan)
- Google Cloud Dammam (me-central2) has been live since Nov 2023, with core Vertex AI services in-Kingdom. Doha (me-central1) is a separate region in Qatar. — [keyt.cloud](https://keyt.cloud/guides/cloud-regions-uae-saudi/); [ismena.com](https://www.ismena.com/articles/google-cloud-vs-aws-saudi-arabia/)
- Azure Saudi Arabia East (Eastern Province, 3 AZs) is described as a preview region by one source and as becoming available Nov/Q4 2026 by others. — [infraswift GCC tracker](https://infraswift.com/insights/gcc-cloud-regions-data-residency-tracker); [keyt.cloud](https://keyt.cloud/guides/cloud-regions-uae-saudi/); [vlinkinfo.com](https://vlinkinfo.com/blog/cloud-service-provider-aws-vs-azure-vs-gcp)
- Oracle has an in-Kingdom region in Riyadh (in addition to Jeddah). — [Oracle OCI release note](https://docs.oracle.com/iaas/releasenotes/changes/45cb2bf5-290f-40fb-af89-b7b9455f35fe/index.htm); [vision2030.ai](https://vision2030.ai/sectors/technology/saudi-arabia-cloud-regions/)

**Gulf, Africa: Azure**
- Azure UAE North (Dubai) is live with 3 AZs. UAE Central (Abu Dhabi) is restricted. Qatar Central (Doha) is live with 3 AZs. South Africa North (Johannesburg) has 3 AZs, and South Africa West is restricted. Israel Central has 3 AZs. — [infraswift GCC tracker, 1 Dec 2026](https://infraswift.com/insights/gcc-cloud-regions-data-residency-tracker); [atlasavd.com](https://www.atlasavd.com/blog/azure-availability-zones-by-region); [devops.ae](https://devops.ae/hub/cloud-regions)

**Managed PostgreSQL**
- Aurora PostgreSQL and AlloyDB use disaggregated storage with storage-layer HA, while Azure Flexible Server runs on managed disks. AlloyDB has a built-in columnar engine. Aurora uses zero-ETL to Redshift. — [clickhouse.com guide](https://clickhouse.com/resources/engineering/choose-managed-postgresql-provider); [datastorage.com](https://datastorage.com/articles/top-7-managed-postgresql-providers-of-2026-ranked/)
- Aurora keeps logical replication slots through failover, while Flexible Server may need manual slot recreation after zone failover. This matters for CDC and outbox pipelines. — [estuary.dev](https://estuary.dev/blog/managed-postgresql-hosting/)
- Aurora added PostgreSQL 18 on 11 Jun 2026, and AlloyDB made PG18 the default from 3 Nov 2026. Azure HorizonDB (a new high-throughput Postgres service) reportedly went GA on 17 Nov 2026, from a single source. — [shattered.io](https://shattered.io/aws-aurora-vs-azure-horizondb-vs-google-alloydb-managed-postgres-2026/)
- AlloyDB can cost 2-3x Cloud SQL at equivalent sizes. — [queryplane.com](https://queryplane.com/blog/top-managed-postgresql-cloud-providers/)

**Startup credits**
- AWS's official startups page offers up to $200,000 in Activate credits, plus additional credits for AI startups. Activate Founders (self-funded) gives $1,000, up to $5,000 for some startups. Activate Portfolio (via an Activate Provider VC or accelerator) gives up to $200,000, and one source says the ceiling was $100,000 until 3 Jun 2026. AWS Credits for AI Startups is invite-only, from $200K. — [AWS for Startups](https://aws.amazon.com/startups/); [cloudroutehq.com](https://www.cloudroutehq.com/startup-credits/aws); [AWS Builder Center guide](https://builder.aws.com/content/3JOxPQzn2fITkrTWsBYDV4jCeZE)

**AI model availability (brief; another researcher covers this)**
- HUMAIN's ALLaM Arabic model is planned for Bedrock with the AWS Saudi region. Google Dammam offers core Vertex AI in-Kingdom. — [AWS Builder Center](https://builder.aws.com/content/3JYWGEZ8wa6SraEB59GQp89MIc3/aws-is-coming-to-saudi-arabia-what-the-dollar53-billion-cloud-region-means-for-developers); [ismena.com](https://www.ismena.com/articles/google-cloud-vs-aws-saudi-arabia/)

### Inferences
- Pakistan has no hyperscaler region, so a Pakistan deployment must run either in a nearby region (UAE me-central-1 / Azure UAE North / GCP Doha or Mumbai) or with a local Pakistani provider if the PDPB passes with "critical data" localisation. The architecture should keep a "sovereign cell" option open (for example, a portable container and Postgres stack deployable on a local DC or co-lo). This argues for portable building blocks (containers, standard Postgres, OpenTofu/Terraform) over deep proprietary lock-in.
- On Saudi Arabia, if the draft PDPL amendments are adopted, a KSA franchise will likely need an in-Kingdom primary copy. With AWS, the plan depends on the Saudi region going GA (still pending on 16 Dec 2026), so a fallback (GCP Dammam, Oracle Riyadh/Jeddah, or a local provider such as a STC/HUMAIN partner) should be documented.
- AWS keeps the broadest region footprint for the other target markets (UK/EU, India, UAE, Bahrain, South Africa, North America) and the most mature Postgres (Aurora, with cross-region Global Database) for RPO ≤ 15 min. Azure is a strong alternative where franchisees are Microsoft-centric and Azure OpenAI is the priority. GCP leads on Saudi in-Kingdom availability today.
- Multi-cloud per franchise country is likely to become necessary eventually (for example, AWS everywhere plus GCP or Oracle for KSA if AWS slips). IaC and observability choices should not be AWS-only for that reason.

### Gaps
- **AWS region names from background knowledge, not verified in this session:** me-south-1 Bahrain, me-central-1 UAE, af-south-1 Cape Town, ap-south-1 Mumbai, ap-south-2 Hyderabad, eu-west-2 London, eu-central-1 Frankfurt. GCP: me-central1 Doha, me-central2 Dammam, africa-south1 Johannesburg, asia-south1 Mumbai, asia-south2 Delhi, europe-west2 London. Check them on the official pages before the report states them.
- Could not confirm whether the AWS Saudi region goes GA before end of Dec 2026, and its API code name is unconfirmed.
- No information found on a Kenya or Nigeria hyperscaler region status for 2026.
- Pakistan "Cloud First Policy" (2022) and any 2026 data governance policy were not retrieved. A Dawn article from Aug 2026 is referenced in secondary sources but was not read.
- Microsoft for Startups and Google for Startups Cloud Program credit amounts for 2026 were not found.
- UAE (PDPL 2021) and Qatar laws were not researched in detail.
- Bedrock / Azure AI Foundry / Vertex model-by-region availability was left to the AI researcher.

## Q2. Compute: ECS Fargate vs EKS / EKS Auto Mode, App Runner, Lambda, Azure Container Apps / Cloud Run; untrusted-code sandboxes

### Takeaway
ECS on Fargate remains the low-ops AWS default for a TypeScript team with limited Kubernetes experience. ECS has no control-plane fee, and the new ECS Express Mode (Nov 2025) packages ALB, TLS, autoscaling and Fargate into an App-Runner-like experience at no extra charge. App Runner closed to new customers on 30 Apr 2026, so it should not be chosen. EKS adds about $73/month per cluster ($438 in extended support), and EKS Auto Mode adds about a 12% surcharge on EC2. For untrusted student code, Firecracker microVM-based sandboxes (E2B, or self-run Firecracker) give the strongest isolation, while gVisor (Modal, GKE Sandbox) is a middle ground. Plain Docker on shared hosts is not enough.

### Cited Findings
- AWS docs: "AWS App Runner is no longer open to new customers. Existing customers can continue to use the service as normal." AWS will invest in security and availability but plans no new features, and recommends ECS Express Mode. The page appeared ~31 Mar 2026, and closure to new customers took effect 30 Apr 2026. No end-of-life date has been published. — [AWS App Runner availability change](https://docs.aws.amazon.com/apprunner/latest/dg/apprunner-availability-change.html); [bex.co, Jul 2026](https://bex.co/blog/2026/07/08/aws-app-runner-closes-new-customers); [kkm-mako.com](https://kkm-mako.com/en/blog/articles/aws-app-runner-end-of-new-customers/)
- ECS Express Mode (announced 21 Nov 2025) provisions a Fargate ECS service with a URL, ALB with TLS, autoscaling, monitoring and networking, at no additional charge. Up to 25 services can share one ALB. Task definitions remain editable (sidecars and so on). It is Fargate-only. — [AWS ECS Express Mode docs](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-overview.html); [AWS announcement](https://www.amazonaws.cn/en/new/2026/announcing-amazon-ecs-express-mode/); [jeroenreijn.com, IaC view](https://www.jeroenreijn.com/2025/12/amazon-ecs-express-mode-from-an-iac-perspective.html)
- EKS cluster fee: $0.10/h (~$73/month) in standard support and $0.60/h (~$438/month) in extended support. ECS has no control-plane fee. EKS Auto Mode adds a management fee of ~12% of the EC2 on-demand price, which Savings Plans do not cover (for example, ~$600/month on a $5,000 EC2 footprint). Fargate rates are the same on ECS and EKS: ~$0.04048/vCPU-h and $0.004445/GB-h (us-east-1). ECS Managed Instances also carries a per-instance management fee. — [cloudburn.io](https://cloudburn.io/blog/amazon-eks-pricing); [tech-insider.org](https://tech-insider.org/eks-vs-ecs-auto-mode-managed-instances-fee-gap-2026/); [alexandre-vazquez.com](https://alexandre-vazquez.com/eks-auto-mode/)
- Sandbox isolation: Firecracker microVMs give stronger isolation than gVisor for multi-tenant untrusted code, because escaping requires a hypervisor exploit rather than a syscall-layer bug. E2B uses Firecracker and is purpose-built for untrusted code, with sessions up to 24h. Modal uses gVisor (and allows GPUs in the sandbox). Daytona defaults to Docker/OCI containers (shared kernel) with Kata optional, though sources conflict. Vercel Sandbox uses Firecracker. Northflank offers BYOC. Cold-start figures conflict widely (E2B 5 ms-150 ms, Firecracker 150 ms-2 s). — [northflank.com](https://northflank.com/blog/best-alternatives-to-e2b-dev-for-running-untrusted-code-in-secure-sandboxes); [amux.io](https://amux.io/guides/ai-agent-sandboxing/); [spheron.network](https://www.spheron.network/blog/ai-agent-code-execution-sandbox-e2b-daytona-firecracker/); [cadenya.com](https://cadenya.com/other-content/running-agent-generated-code-safely)

### Inferences
- For IVU's long-lived streaming (SSE/WebSocket for AI tutors, live classes) and background workers, ECS Fargate services behind an ALB fit better than Lambda, which has duration limits and a per-invocation model that is awkward for long connections. Use ECS services for API and streaming, and ECS workers fed by SQS for jobs. Express Mode is a good start, with a move to full ECS service definitions in Terraform/OpenTofu when needed.
- EKS (or Auto Mode) becomes worthwhile only if IVU needs Kubernetes-native tooling (for example, running Judge0 or gVisor/Kata node pools for sandboxes, or portability to non-AWS sovereign clouds). Portability is a real argument given the Pakistan and KSA residency uncertainty, but it adds ops burden.
- Sandbox options, in rough order of fit:
  - E2B or a similar managed Firecracker service. This is the fastest route, but student code leaves IVU's cloud, which is a data residency question per country; check BYOC or self-host options.
  - Self-hosted Judge0 (open source) for compile-and-run grading, on isolated hosts.
  - Firecracker on EC2 metal, or GKE Sandbox (gVisor) for self-run options.
  - AWS Lambda, which runs on Firecracker per function and can serve as a cheap per-run sandbox for short programs, with network egress disabled through VPC config.
  - Fargate tasks, which also run in microVM-style isolation but start slowly (tens of seconds).
- Azure Container Apps and Google Cloud Run are the equivalents of ECS Express Mode / Fargate on the other clouds. Both are serverless containers with scale-to-zero, which matters if a KSA or Qatar deployment ends up on another cloud.

### Gaps
- Not verified in this session: current Fargate regional prices for me-central-1 and ap-south-1, ALB idle-timeout limits (believed configurable up to 4000 s), Lambda response-streaming limits, and the Azure Container Apps / Cloud Run pricing and timeout limits.
- Judge0 did not appear in the 2026 comparison results, so its current maintenance status is unverified.
- No independent benchmark of sandbox escape history (CVE counts) for gVisor vs Firecracker was retrieved.

## Q3. IaC: Terraform (BSL, IBM) vs OpenTofu vs AWS CDK vs Pulumi

### Takeaway
In late 2026 the Terraform/OpenTofu fork is a real decision. Terraform is BUSL 1.1 under IBM (HashiCorp has been part of IBM since early 2025), while OpenTofu is MPL 2.0 under the Linux Foundation. The two have diverged: OpenTofu has client-side state encryption and provider-defined functions, while Terraform has Stacks and HCP Terraform. Adoption numbers are mostly vendor-sourced. For an end-user company like IVU the BSL licence is not a legal barrier, but OpenTofu is increasingly the default for new projects that want open governance. Moving from Terraform to OpenTofu is low-friction, but the reverse is not. Pulumi or CDK in TypeScript match the team's language but tie IVU to AWS (CDK) or to Pulumi's ecosystem.

### Cited Findings
- OpenTofu is MPL 2.0 under Linux Foundation governance, and Terraform is BUSL 1.1 with IBM as licensor. HashiCorp's acquisition by IBM is a driver of the split. — [scalr.com](https://scalr.com/learning-center/opentofu-vs-terraform); [cloudmagazin.com, Jun 2026](https://www.cloudmagazin.com/en/2026/06/05/opentofu-vs-terraform-which-iac-tool-really-delivers); [ajayk.sh](https://www.ajayk.sh/blog/infrastructure-as-code-2026-terraform-opentofu-ai/)
- Divergence: OpenTofu has client-side state encryption and provider-defined functions, which Terraform lacks. Terraform shipped ephemeral values first. Terraform Stacks and HCP Terraform have no OpenTofu equivalent. The two forks were at roughly 1.16 (Terraform) and 1.13 (OpenTofu) per one 2026 blog. — [ajayk.sh](https://www.ajayk.sh/blog/infrastructure-as-code-2026-terraform-opentofu-ai/); [adroit.io](https://adroit.io/field-notes/opentofu-vs-terraform-2026); [cloudaqube.com](https://cloudaqube.com/blog/opentofu-vs-terraform-2026)
- Adoption: ~12% of IaC practitioners use OpenTofu and 27% are evaluating it (Apr 2026, a figure some call unconfirmed). Terraform's share is estimated at 33-62% depending on the survey. Scalr (a vendor) reports OpenTofu on ~63% of runs and ~72% of new workspaces on its platform by mid-2026, though this skews toward users who have already left HCP. — [scalr.com](https://scalr.com/learning-center/opentofu-vs-terraform); [bex.co, Sep 2026](https://bex.co/blog/2026/09/09/opentofu-majority-terraform-engine-iac-layer); [ajayk.sh](https://www.ajayk.sh/blog/infrastructure-as-code-2026-terraform-opentofu-ai/); [medium.com](https://medium.com/@surbhi19/terraform-vs-opentofu-in-2026-should-you-stay-or-switch-6653dd4fa1c0)
- The OpenTofu registry lists ~3,900 providers and ~23,600 modules, and most providers are published to both registries. Migrating Terraform to OpenTofu is low-friction, while the reverse is harder if OpenTofu-only features are used. — [codeoxi.com](https://codeoxi.com/blog/opentofu-vs-terraform); [adroit.io](https://adroit.io/field-notes/opentofu-vs-terraform-2026)
- The Pulumi vs OpenTofu vs Terraform cost framing is "$0 vs $0.10" (managed-state per-resource pricing). — [tech-insider.org](https://tech-insider.org/opentofu-vs-terraform-vs-pulumi-2026/)

### Inferences
- OpenTofu fits IVU well. It is HCL-compatible, so the team can use the large Terraform module ecosystem, and its native state encryption helps with security and compliance across many franchise accounts. It also avoids future licence-change risk under IBM. Keep code compatible with both (avoid fork-only features early) to retain optionality.
- Choose Pulumi (TypeScript) if the team strongly prefers one language, accepting a smaller community and a reliance on Pulumi Cloud for state, or a self-managed backend. AWS CDK fits only if IVU is certain to stay AWS-only, which the Saudi and Pakistan residency risk argues against.
- Use a per-country "stamp" module pattern (one module instantiated per franchise region and account) with Terragrunt or OpenTofu workspaces. The managed backend options are Spacelift, Scalr, env0, HCP Terraform (Terraform-only), or self-hosted state in S3.

### Gaps
- No authoritative survey (CNCF or similar) of OpenTofu vs Terraform adoption for 2026 was found. All numbers are vendor or blog estimates.
- The exact current versions and release dates of Terraform and OpenTofu were not verified on their release pages.
- The current pricing of HCP Terraform's managed-resource tier was not verified.

## Q4. Observability: Grafana Cloud vs Datadog vs New Relic vs Honeycomb vs AWS-native; Sentry

### Takeaway
Grafana Cloud's published usage-based pricing is generally the cheapest of the SaaS options for logs and traces. Its Pro tier is a $19/month platform fee, metrics from $6.50 per 1k active series, and logs/traces at $0.05 processed + $0.40 written + $0.10 retained per GB. It is native to OpenTelemetry and Prometheus, and offers Adaptive Metrics/Logs to cut cost. Datadog's main cost traps are custom-metric cardinality and per-event log indexing. New Relic's trap is per-full-user pricing. Honeycomb is event-priced and strong for high-cardinality tracing. OTel → Grafana Cloud + Sentry is a sound, portable choice across clouds.

### Cited Findings
- Grafana Cloud Free: 10k active series, 50 GB each of logs, traces and profiles per month, 14-day retention, 3 visualization users, 3 IRM users. — [Grafana pricing (fetched 16 Dec 2026)](https://grafana.com/pricing/)
- Grafana Cloud Pro pricing:
  - $19/month platform fee with 8x5 email support.
  - Retention: 13 months for metrics, 30 days for logs, traces and profiles.
  - Metrics from $6.50 per 1k active series.
  - Logs, traces and profiles: $0.05/GB processed, $0.40/GB written, $0.10/GB retained.
  - Kubernetes Monitoring $0.01/host-h. App Observability $0.025/host-h (~$18/host).
  - Frontend Observability $0.75 per 1k sessions.
  - Visualization users $8/active user. IRM $20/active user. Grafana Assistant AI $20/active user.
  - Enterprise from a $25k/year commitment, with a BYOC option.
  - Adaptive Metrics claims "up to 80%" reduction and Adaptive Logs "up to 50%".
  - [Grafana pricing](https://grafana.com/pricing/)
- Datadog charges separately for log ingestion and indexing, with indexing cited at ~$1.70 per million events (15-day retention) or $2.55 per million (sources differ). Custom metrics are ~$5 per 100 per month, and adding a tag can multiply the custom-metric count. — [tech-insider.org](https://tech-insider.org/datadog-pricing-vs-new-relic-grafana-dynatrace-elastic-2026/); [dev.to billing math](https://dev.to/guang_diyuzhi_74b0fec2c09/grafana-vs-datadog-vs-new-relic-the-2026-billing-math-48o4); [cloudmonitoringplatforms.com](https://cloudmonitoringplatforms.com/cloud-monitoring-pricing)
- New Relic: 100 GB/month free ingest, then ~$0.40/GB with no separate indexing charge. Full platform users are ~$99/user per one source. — [saasversus.com](https://www.saasversus.com/compare/datadog-vs-grafana-vs-new-relic); [tutorsbot.com](https://tutorsbot.com/blog/datadog-vs-new-relic-pricing-2026)
- Honeycomb: event-based pricing, with Pro from $150/month for 50M events. A single source reports a new-plan rate of $3.00 per million events from Jul 2026, which is unverified. — [saaspicks.org](https://saaspicks.org/blog/best-observability-tools/); [daily.dev](https://daily.dev/posts/best-observability-tools-in-2026-8-platforms-compared-bat0dc7jo)
- Sources agree that Datadog is the most expensive for log-heavy or high-cardinality workloads, Grafana Cloud is cheaper on logs, and New Relic is cheapest for small teams within its free allowance. — [guptadeepak.com](https://guptadeepak.com/tools/top-5-observability-platforms-2026/); [spyglassci.com](https://www.spyglassci.com/datadog-vs-grafana-vs-new-relic)

### Inferences
- **Cost traps for IVU:**
  - High-cardinality labels (student_id, course_id, tenant/franchise IDs) on metrics. Put these in traces and logs, not metric labels.
  - Verbose LLM prompt/response logging, which drives GB written. Sample it and redact PII before export.
  - Per-user seats (New Relic, Grafana viz/IRM).
  - Datadog custom metrics.
  - CloudWatch Logs ingestion (~$0.50/GB in us-east-1, from background knowledge, not verified here) if all logs are also sent to CloudWatch. Avoid double-shipping.
  - NAT gateway data charges for telemetry egress to a SaaS endpoint.
- **Data residency:** Grafana Cloud and Sentry both offer EU stacks, while Gulf, Pakistan or KSA hosting options are unverified. If franchise rules ever forbid student data leaving the country, telemetry must be PII-scrubbed in the OTel Collector. Alternatively, self-hosted LGTM (Grafana OSS, Loki, Tempo, Mimir) or AWS Managed Prometheus/Grafana in-region can serve as a fallback. OTel keeps that switch cheap.
- **AWS-native (CloudWatch, X-Ray, Amazon Managed Prometheus, Amazon Managed Grafana):** stays in-region by default, which is good for residency, but brings weaker cross-region and multi-cloud dashboards and a clunkier developer experience. It is a good complement for infrastructure metrics and alarms, not a replacement for app-level tracing.
- **Sentry** remains the standard for frontend and Node error tracking and release health, and complements OTel traces. It can ingest OTel data.

### Gaps
- Sentry 2026 pricing and data-region list (US, EU, other) were not verified in this session.
- AWS CloudWatch, X-Ray and Managed Grafana 2026 pricing were not fetched. The CloudWatch figure above is unverified background knowledge.
- No verified info on Grafana Cloud or Datadog regions in the Middle East or South Asia.
- No SIEM comparison (AWS Security Hub/GuardDuty/Security Lake vs Microsoft Sentinel vs Google SecOps vs Grafana/Datadog Cloud SIEM) was retrieved. This needs follow-up research.
