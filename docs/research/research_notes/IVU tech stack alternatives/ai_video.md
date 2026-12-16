# IVU tech stack alternatives: AI model access, AI gateway, agent and eval tooling, live video, video on demand (as of 16 December 2026)

Method note: about 20 searches and fetches. Primary sources fetched in full: Anthropic data residency docs, Anthropic "Claude Platform on AWS" docs, AWS Bedrock geographic cross-Region inference docs. Most other points come from search-result snippets of official pages (OpenAI, Cloudflare, LiveKit, Mux, Agora, Twilio, Langfuse/ClickHouse, OpenAI/promptfoo, LiteLLM advisories), plus some third-party pages, which are marked as such. Some areas were not researched in this session (Kong AI Gateway, Cloudflare AI Gateway details, Braintrust, LangSmith, Arize Phoenix, Zoom Video SDK, 100ms, AWS IVS/MediaConvert pricing, the full Bedrock model catalogue). They are listed under Gaps and should not be treated as verified.

## 1. Model access: Amazon Bedrock vs direct APIs vs Azure Foundry vs Vertex AI vs OpenRouter

### Takeaway
Bedrock is still a sound primary for an AWS shop that needs "no training on our data". But its residency story depends on per-model inference profiles: geographic cross-Region profiles (EU, US, APAC and others) keep processing inside a geography but can move prompts between Regions in it, and the newest Claude models are often "geo-only" with no single-Region option. A new option matters here. "Claude Platform on AWS" (operated by Anthropic, billed and authenticated through AWS) gets same-day feature parity and has a separate capacity pool from Bedrock, so the two can act as each other's fallback inside AWS billing. All the major platforms now charge about 10% extra for regional or residency-pinned inference compared with global routing.

### Cited Findings
**Amazon Bedrock: data terms and residency**
- Bedrock does not use prompts or completions to train AWS models and does not give them to third parties. Each model provider has its own deployment account, which the provider cannot access, so providers cannot see customer prompts or logs. — [AWS Bedrock data protection](https://docs.aws.amazon.com/bedrock/latest/userguide/data-protection.html); [AWS re:Post: Bedrock model data use](https://repost.aws/knowledge-center/amazon-bedrock-model-data-use)
- Caveat: AWS says that "some models require data retention or data sharing with third-party providers", with trust-and-safety retention of up to 30 days for some models. AWS describes using **Bedrock Projects and organization-wide SCPs** to stop accounts from opting into data sharing, which enforces zero data retention. — [AWS Security Blog: enforce zero data retention on Bedrock](https://aws.amazon.com/blogs/security/enforce-zero-data-retention-on-amazon-bedrock-with-bedrock-projects-and-service-control-policies/)
- Geographic cross-Region inference (CRIS): requests to a geography profile (prefixes `us`, `eu`, `apac`, `in`, and others) stay within that geography. "Your input prompts and output results might move outside of your source Region." Where AWS stores data for abuse detection, it is stored in the *destination* Region. Data is encrypted in transit on Amazon's network. CRIS works for on-demand inference, batch (`CreateModelInvocationJob`), Agents, Knowledge Bases, evaluation, Prompt Management and Flows. Region-deny SCPs must allow the destination Regions or use a `bedrock:InferenceProfileArn` exception. — [AWS docs: Geographic cross-Region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/geographic-cross-region-inference.html)
- Global CRIS can route to any commercial Region and is meant for workloads "with no data residency constraints". AWS cited roughly 10% savings for Claude Sonnet 4.5 on global compared with regional inference. — [AWS ML blog: global CRIS, Sonnet 4.5](https://aws.amazon.com/blogs/machine-learning/unlock-global-ai-inference-scalability-using-new-global-cross-region-inference-on-amazon-bedrock-with-anthropics-claude-sonnet-4-5/)
- An AWS blog (Aug 2026) says eu-west-2 is the only Region with in-Region inference for Claude Opus 4.6 and Sonnet 4.6, and that Opus 4.7 and 4.8 are geo-only on classic Bedrock (no strict single-Region option). Its advice is to use an EU CRIS profile when "somewhere in the EU" is enough. — [AWS ML blog: Enforcing data residency with single-Region Claude Code on Bedrock](https://aws.amazon.com/blogs/machine-learning/enforcing-data-residency-with-single-region-claude-code-on-amazon-bedrock) (from a search snippet, not fetched in full)
- The AWS European Sovereign Cloud (eusc-de-east-1) offers Bedrock with open-weight models (Gemma 4) where all inference stays in that Region. This applies to open-weight models, not Claude. — [AWS Security Blog: open-weight models on Bedrock in the European Sovereign Cloud](https://aws.amazon.com/blogs/security/run-open-weight-models-on-aws-bedrock-in-aws-european-sovereign-cloud/)
- Region availability per model is documented at [Bedrock model Region compatibility](https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html). This session did not extract the full matrix.

**Claude Platform on AWS (new, 2026)**
- Anthropic operates it, with AWS providing auth (SigV4 or API key), IAM and Marketplace billing. Anthropic is the data processor for inference inputs and outputs. It uses the Claude API surface (`/v1/...`), the same model IDs as the first-party API, beta features through `anthropic-beta` headers, and new models "typically launch ... the same day as the first-party Claude API". Bedrock "follows the Amazon Bedrock release schedule". — [Anthropic docs: Claude Platform on AWS](https://platform.claude.com/docs/en/build-with-claude/claude-platform-on-aws)
- It uses "a separate capacity pool from both the first-party Claude API and Amazon Bedrock. You can run workloads on more than one platform and fail over between them." Workspaces are bound to one AWS Region, all commercial Regions are supported, and PrivateLink is available. ZDR is available on request. Workspaces created before 18 Sep 2026 might be processed outside AWS. — [same](https://platform.claude.com/docs/en/build-with-claude/claude-platform-on-aws)
- Anthropic's own guidance: organisations that need FedRAMP High, or need AWS as the *sole* data processor, should use Bedrock. — [same](https://platform.claude.com/docs/en/build-with-claude/claude-platform-on-aws)

**Anthropic direct API: residency and ZDR**
- `inference_geo` per request: `"global"` (default) or `"us"` only. Workspace geo (storage at rest) is `"us"` only and cannot be changed after creation. Workspace admins can set `allowed_inference_geos` and `default_inference_geo`. The response `usage.inference_geo` reports where inference actually ran, which is useful for audit logs. Supported on Claude 4.6 and later. It also works with the Batch API. Rate limits are shared across geos. — [Anthropic docs: Data residency](https://platform.claude.com/docs/en/manage-claude/data-residency)
- Price: US-only inference is 1.1x standard on all token categories (input, output, cache writes, cache reads) for Claude 4.6 and later. On Bedrock and on Vertex (Google-managed), the inference region comes from the endpoint or inference profile, and those platforms set their own regional pricing. — [same](https://platform.claude.com/docs/en/manage-claude/data-residency)
- **There is no EU or other non-US inference geo on the first-party Claude API as of this doc.** Data residency is ZDR-eligible (excluding "Covered Models") and HIPAA-eligible. — [same](https://platform.claude.com/docs/en/manage-claude/data-residency)

**OpenAI direct API**
- Regional domains exist for the US, EU (`eu.api.openai.com`), Australia, India and Japan. Residency is set per project and fixed once the project is created. Regional TLS termination runs through Cloudflare. In Australia, India and Japan, regional *processing* is limited to particular models on Standard pay-as-you-go, and hosted tools are not available. Where a region has no regional processing, content may be processed or temporarily stored outside it. — [OpenAI docs: Data residency](https://developers.openai.com/api/docs/guides/data-residency) (search snippet; model names in snippets varied, so verify)
- Residency endpoints add 10% for models released on or after 5 March 2026. — [OpenAI docs: Data residency (md)](https://developers.openai.com/api/docs/guides/data-residency.md)
- ZDR is available to eligible API customers. Images flagged for potential CSAM are still retained even under ZDR. "Private Safety Processing" (ZDR-compatible) was rolling out in phases as of Sep 2026. — [OpenAI: zero data retention](https://openai.com/index/our-commitment-to-zero-data-retention); [OpenAI: ZDR for frontier models](https://openai.com/index/offering-zero-data-retention-for-frontier-models)

**Microsoft Foundry (Azure) and Google Vertex AI**
- Claude in Microsoft Foundry is GA. On Azure-hosted deployments, the "US Data Zone Standard" deployment keeps inference in the US at a 1.1x multiplier. — [Anthropic docs: Data residency](https://platform.claude.com/docs/en/manage-claude/data-residency); [Claude changelog: Foundry GA](https://claude.com/changelog/claude-in-microsoft-foundry-generally-available)
- Microsoft Foundry pricing update: from 1 Sep 2026, US Data Zone and regional deployments carry a 10% premium over Global, and regional deployments outside the US carry a **25–50% premium**. EU Data Zone pricing was updated and a new APAC Data Zone was launched. — [Microsoft Tech Community: Foundry model deployment pricing update](https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/microsoft-foundry-model-deployment-pricing-update/4535385) (search snippet)
- Vertex AI has global, multi-region (Apr 2026) and regional endpoints for Claude. Multi-region uses standard pay-as-you-go pricing, and "prices may vary across locations, and are generally lower on global endpoints". — [Google Cloud blog: multi-region endpoints for Claude on Vertex](https://cloud.google.com/blog/products/ai-machine-learning/multi-region-endpoints-for-claude-available-on-vertex-ai). A third-party guide says Bedrock and Vertex both charge a 10% regional premium for Sonnet 4.5 and newer. — [Agensi guide](https://www.agensi.io/learn/claude-bedrock-vertex-azure) (third-party, not confirmed against Google's pricing page)
- Anthropic now also offers "Claude Models on Google Cloud (Anthropic managed)", which is separate from Google-managed Vertex and supports `inference_geo`. — [Anthropic docs: Data residency](https://platform.claude.com/docs/en/manage-claude/data-residency)

### Inferences
- **Residency per country is not achievable with frontier Claude on any platform today**. The best available is per *geography* (EU, US, APAC, India, and others through Bedrock CRIS or Azure Data Zones). Per-country pinning needs single-Region model availability (rare for the newest models) or open-weight models in-country (for example Bedrock in the EU Sovereign Cloud, or self-hosting). IVU franchise contracts should promise "processing within [EU/region]", not "within [country]", unless a specific in-Region model is pinned.
- Bedrock CRIS is the most flexible geography-level residency option for an AWS shop: EU, US, APAC, India and more, compared with only "us/global" on the direct Anthropic API. This supports keeping Bedrock primary.
- **Fallback design**: Claude Platform on AWS (separate capacity pool, same-day features, AWS billing) is a natural second path for Claude next to Bedrock. However, its inference geo is only us/global, so for EU tenants it is a weaker residency fallback than Bedrock's EU profile. A cross-vendor fallback (for example OpenAI EU endpoint or Azure EU Data Zone) gives true outage independence but needs per-model rubric re-validation.
- **Version pinning**: Bedrock and Anthropic both use dated or immutable model IDs (for example `anthropic.claude-sonnet-4-5-20250929-v1:0`, from the AWS doc IAM example). Pin the exact ID per exam, and record `usage.inference_geo` or the inference profile ARN in the audit log. Inference profiles route between Regions but use the same model version.
- Budget about +10% (and 25–50% for some Azure non-US regional deployments) for residency-pinned inference compared with global pricing.
- OpenRouter is a poor fit for the regulated core path (extra processor, routing across many upstream providers). It could suit dev or experimentation only. *Not verified this session.*

### Gaps
- Full Bedrock model catalogue as of Dec 2026 (Anthropic, Amazon Nova, Meta Llama, Mistral, Cohere, DeepSeek, OpenAI open-weight, and others) and per-Region availability were not extracted.
- Bedrock prompt-caching and batch discount specifics (historically batch is about 50% off; caching is supported for Claude and Nova) were not re-verified this session.
- Whether OpenRouter offers ZDR or EU routing in 2026 was not researched.
- Exact Vertex regional premium was not confirmed from a Google primary source.
- Feature-lag examples (specific betas missing on Bedrock) were not catalogued. Anthropic's docs only state that Bedrock "follows the Bedrock release schedule".

## 2. AI gateway: build in-house vs LiteLLM vs Portkey vs Cloudflare vs Kong vs AWS

### Takeaway
2026 shook confidence in off-the-shelf OSS gateways. LiteLLM had a series of critical, actively exploited CVEs (pre-auth SQLi, RCE, auth bypass) plus a PyPI supply-chain compromise. Portkey announced a fully open-source gateway in March 2026 but was then acquired by Palo Alto Networks in May 2026, and the promised OSS 2.0 release reportedly has not shipped. That strengthens the case for a thin in-house TypeScript gateway, which is also the only option that easily meets the IVU-specific audit schema (prompt-template version, retrieval refs, tool calls).

### Cited Findings
**LiteLLM**
- CVE-2026-42208: pre-auth SQL injection in the API-key verification path, CVSS 9.3, fixed in 1.83.7-stable. CSA reported exploitation about 36 hours after public indexing, and it is listed in CISA KEV. — [LiteLLM blog: CVE-2026-42208](https://docs.litellm.ai/blog/cve-2026-42208-litellm-proxy-sql-injection); [CSA research note](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/04/CSA_research_note_litellm-cve-2026-42208-ai-proxy-sqli_20260430-csa-styled.pdf); [Rapid7](https://www.rapid7.com/db/vulnerabilities/cve-2026-42208/)
- CVE-2026-42271: command injection affecting 1.74.2–1.83.6, fixed in 1.83.7. It was chained by Horizon3.ai with CVE-2026-48710 for unauthenticated RCE and added to CISA KEV on 8 Jun 2026. — [CSA note on CVE-2026-42271](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/06/CSA_research_note_LiteLLM_RCE_CVE-2026-42271_20260609-csa-styled.pdf); [AhnLab ASEC](https://asec.ahnlab.com/en/tag/cve-2026-42271-en/)
- Check Point found an access-control flaw (low-privileged users reaching admin config) and an SSRF, fixed in 1.83.9 and later. — [Check Point Research](https://research.checkpoint.com/2026/when-llm-gateways-go-wrong-findings-from-litellm/); [Check Point blog](https://blog.checkpoint.com/security/check-point-research-discovers-high-risk-vulnerabilities-in-litellm-one-of-the-most-widely-used-llm-gateways/). CVE IDs differ between sources (59822 vs 59823).
- Sandbox escape CVE-2026-40217 (1.81.8 up to but not including 1.83.10). — [AhnLab ASEC](https://asec.ahnlab.com/en/tag/litellm-en/)
- A PyPI supply-chain compromise of LiteLLM packages in 2026 was the project's "second critical security event in about five weeks" (CSA). — [CSA note on default credentials](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/09/CSA_research_note_litellm_gateway_default_credentials_20260910-csa-styled.pdf); [dev.to summary](https://dev.to/dmaxdev/litellm-vulnerability-6-cves-a-supply-chain-attack-and-the-fixes-20cn) (secondary)
- Default master-key risk: Wiz scanned 3,074 internet-facing LiteLLM gateways (Feb 2026). — [CSA note (Sep 2026)](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/09/CSA_research_note_litellm_gateway_default_credentials_20260910-csa-styled.pdf)
- LiteLLM published a security-hardening post in April 2026. Recommended minimum version is 1.84.0 or later. — [LiteLLM: security hardening April 2026](https://docs.litellm.ai/blog/security-hardening-april-2026)

**Portkey**
- 24 Mar 2026: Portkey announced its production gateway "fully open source" (including an MCP Gateway), processing more than 1 trillion tokens per day. — [GlobeNewswire press release](https://www.globenewswire.com/news-release/2026/03/24/3261574/0/en/Portkey-s-Gateway-is-Now-Fully-Open-Source-Processing-over-1-Trillion-Tokens-Every-Day.html); [GitHub discussion #1576](https://github.com/Portkey-AI/gateway/discussions/1576)
- Palo Alto Networks completed its acquisition of Portkey on 29 May 2026, and the hosted product is now "Prisma AIRS AI Gateway". The OSS 2.0 release had reportedly not shipped, and the last stable OSS release cited was 1.15.2. — [Geekflare](https://geekflare.com/open-source/portkey-gateway/) (third-party; licence reported as MIT by Geekflare and Vercel, but Northflank describes it as Apache 2.0 plus a proprietary platform; check the repo LICENSE)
- The OSS gateway covers a unified API, retries, fallbacks, load balancing, conditional routing and guardrail hooks. Semantic caching, spend analytics, RBAC and SSO are in paid tiers. — [Geekflare](https://geekflare.com/open-source/portkey-gateway/)

### Inferences
- **Build in-house (proposal)**: recommended. Required features (per-tenant quotas, model-ID pinning per exam, fallback chains, an audit record with template version, retrieval IDs, tool calls and output) are domain-specific and fairly small in TypeScript on top of the provider SDKs. It avoids a Python sidecar (LiteLLM) and adds no new internet-exposed attack surface. If an OSS gateway is adopted anyway, run it only on the private network, never with default keys, with pinned versions and a vulnerability feed.
- Portkey's future as an independent OSS project is uncertain after the acquisition by Palo Alto Networks. That counts against making it a core dependency.
- Cloudflare AI Gateway (logging, caching, rate limiting, fallback, DLP), Kong AI Gateway (plugins for semantic routing, PII sanitisation, rate limits) and AWS-native options (Bedrock Guardrails for PII redaction, Bedrock model invocation logging to CloudWatch/S3, application inference profiles for cost tagging) are plausible components. *These descriptions come from background knowledge and were not verified this session.* In particular, the AWS-native pieces can complement an in-house gateway: invocation logging gives a provider-side audit trail, and Guardrails handles PII.

### Gaps
- Cloudflare AI Gateway, Kong AI Gateway and AWS's 2026 gateway-related features were not researched in this session (pricing, data residency of logs, PII redaction).
- LiteLLM licensing (MIT core plus a commercial "enterprise" directory) was not re-verified for 2026.

## 3. Agent frameworks for TypeScript

### Takeaway
The TypeScript ecosystem has converged on three tiers. **Vercel AI SDK** is the de facto model-call and streaming layer, now at v7.x with durable agents. **Mastra** is a batteries-included framework built on the AI SDK. **LangGraph.js** is for durable, resumable graphs. For an audited and regulated use case, the proposed thin in-house runtime on top of a provider-abstraction layer (possibly the AI SDK core, or raw provider SDKs) remains defensible. Framework churn (AI SDK major versions about yearly) is the main risk of going deeper.

### Cited Findings
- AI SDK 6 introduced an agent abstraction (`ToolLoopAgent`), agents-as-tools for multi-agent setups, tool-execution approval, full MCP support, DevTools and structured output for agents, with a codemod for upgrading from v5. — [Vercel blog: AI SDK 6](https://vercel.com/blog/ai-sdk-6)
- AI SDK 7.1 is out, with "durable agents" and a stated cadence of monthly minor releases and one major release per year. — [Vercel blog: AI SDK 7.1](https://vercel.com/blog/ai-sdk-7-1) (from a search snippet; exact date not captured)
- Third-party comparisons agree on the split: AI SDK for model API and UI streaming, LangGraph.js for pause/resume and crash-surviving workflows, Mastra as an all-in-one (agents, workflows, memory, evals, observability, Studio). Mastra uses the AI SDK as its model interface and returns AI-SDK-compatible streams. — [particula.tech comparison](https://particula.tech/blog/mastra-vs-langgraph-vs-vercel-ai-sdk-typescript-agents); [pkgpulse guide](https://www.pkgpulse.com/guides/mastra-vs-langgraph-vs-vercel-ai-sdk-agents-2026); [Mastra 1.0 article (dev.to)](https://dev.to/jangwook_kim_e31e7291ad98/mastra-ai-10-the-typescript-agent-framework-developers-are-actually-shipping-2lan) (all secondary)
- One source says LangGraph Platform does not support serverless deployment. — [pkgpulse](https://www.pkgpulse.com/guides/mastra-vs-langgraph-vs-vercel-ai-sdk-agents-2026) (secondary)
- Anthropic offers Claude Managed Agents (server-hosted agents with a managed sandbox, `inference_geo` pinning per agent, self-hosted sandbox option). — [Anthropic docs: Data residency (Managed Agents note)](https://platform.claude.com/docs/en/manage-claude/data-residency)

### Inferences
- A thin in-house runtime gives full control over the audit record (every step, retrieval ref and tool call), deterministic retry and fallback semantics, and per-tenant policy, all of which are hard to retrofit into an opinionated framework. A pragmatic compromise is to use the AI SDK *core* (`generateText`/`streamText`/structured output and provider adapters) as the adapter layer inside the in-house gateway. This avoids writing provider adapters by hand, keeps orchestration in-house, and does not adopt Mastra or LangGraph.
- The OpenAI Agents SDK (JS) and the Claude Agent SDK each bias toward their own vendor. That conflicts with the multi-provider fallback requirement for the core tutor and grader paths.
- Claude Managed Agents keeps agent state and memory stores at Anthropic (US workspace geo), which conflicts with per-country residency for student data.

### Gaps
- OpenAI Agents SDK (JS) and Claude Agent SDK (TypeScript) versions and maturity in Dec 2026 were not verified this session.
- Mastra licensing (historically Elastic License 2.0 for some parts and Apache for others) was not verified.

## 4. Evals and observability for LLMs

### Takeaway
Both proposed or likely tools changed owners in 2026. **promptfoo is being acquired by OpenAI** (announced 9 Mar 2026), with a commitment to keep the OSS project going. **Langfuse was acquired by ClickHouse** (Jan 2026) and remains MIT and self-hostable. Both are still usable, but promptfoo's vendor neutrality is now a consideration for a multi-provider stack.

### Cited Findings
- OpenAI announced on 9 Mar 2026 that it would acquire Promptfoo. The technology goes into OpenAI Frontier (the enterprise agent platform), and OpenAI says it will keep developing the open-source project. Promptfoo had more than 25% of the Fortune 500 as users and a 23-person team. Terms were undisclosed, and some reports at the time described the deal as pending closing. — [OpenAI announcement](https://openai.com/blog/openai-to-acquire-promptfoo); [Promptfoo blog](https://promptfoo.dev/blog/promptfoo-joining-openai); [TechCrunch](https://www.techcrunch.com/2026/03/09/openai-acquires-promptfoo-to-secure-its-ai-agents/)
- ClickHouse acquired Langfuse (announced 16 Jan 2026). Langfuse stays "100% open-source under its existing MIT license for core features", no licensing changes are planned, self-hosting is "first-class", and Langfuse Cloud continues as a standalone service. A June 2025 change had already open-sourced all features (LLM-as-judge, playground, experiments, annotations) under MIT. — [ClickHouse blog](https://clickhouse.com/blog/clickhouse-acquires-langfuse-open-source-llm-observability); [Langfuse blog: joining ClickHouse](https://langfuse.com/blog/joining-clickhouse); [InfoWorld](https://www.infoworld.com/article/4118621/clickhouse-buys-langfuse-as-data-platforms-race-to-own-the-ai-feedback-loop.html)

### Inferences
- promptfoo is still a reasonable CLI and CI eval harness (OSS, YAML test cases, works with Bedrock, Anthropic, OpenAI and others). The risk is gradual OpenAI-centric drift. Mitigate it by keeping eval datasets and rubrics in IVU's own repo format so the harness can be swapped.
- Langfuse self-hosted (Postgres plus ClickHouse) in each residency region is the best fit for "full audit plus traces stay in-region" without a SaaS processor. The ClickHouse ownership makes the ClickHouse dependency in its stack well supported.
- The LLM trace store should not *be* the compliance audit log. Keep the authoritative audit record (immutable, per tenant) in IVU's own database or S3 Object Lock, and use Langfuse for debugging and evals.

### Gaps
- Braintrust (SaaS, hybrid deployment option), LangSmith (self-host only on Enterprise) and Arize Phoenix (Elastic License 2.0, OTel-based) were not researched this session. These descriptions come from background knowledge and are unverified.
- Whether the OpenAI–promptfoo deal has closed, and any licence change since, was not confirmed.

## 5. Live video: LiveKit vs Daily, Agora, Zoom Video SDK, Chime SDK, Twilio Video, 100ms

### Takeaway
LiveKit remains the strongest fit for "live AI-led voice classes". It has an open-source SFU (self-host option for residency), Cloud pricing with agent session minutes at about $0.01/min beyond plan allotments, and an Agents framework with a Node.js 1.x line (GA Aug 2025), though Python is still reportedly ahead on some features. Twilio Video is **not** being sunset: the Dec 2026 end-of-life was reversed in Oct 2024, and Twilio shipped Video features in 2026. Daily (with Pipecat) is the main AI-voice alternative. Agora is the cheapest at list price.

### Cited Findings
**LiveKit**
- Cloud plans: Build is free ($0, 1,000 agent session minutes, up to 5 concurrent agent sessions, $2.50 inference credits). Ship includes 5,000 agent minutes, Scale includes 50,000, both then $0.01/min. Enterprise is custom. Agent time is metered per second with a 10-second minimum per session. Recording overage on Ship is $0.005/min. Model inference is billed separately. — [LiveKit pricing](https://livekit.com/pricing); [LiveKit billing docs](https://docs.livekit.io/deploy/admin/billing/); [LiveKit Inference pricing](https://livekit.com/pricing/inference). One snippet showed different per-minute numbers ($0.0012/min), and third parties cite Scale at $500/mo, so verify on the live page. — [Fora Soft LiveKit vs Agora](https://www.forasoft.com/blog/article/livekit-vs-agora-cost-analysis)
- Agents for Node.js 1.0 shipped in Aug 2025, with `AgentSession` as the shared orchestrator (same model as Python), pipeline nodes and hooks in Node, and transcriptions as text streams on topic `lk.transcription` (useful for captions). — [LiveKit Node.js migration guide](https://docs.livekit.io/reference/migration-guides/v0-migration/nodejs/); [LiveKit pipeline nodes](https://docs.livekit.io/agents/logic/nodes.md); [agents-js GitHub](https://github.com/livekit/agents-js)
- A third-party guide says Python still has extra features (MCP toolsets, most prebuilt tasks, conversation judges). — [flaviocopes LiveKit guide](https://flaviocopes.com/livekit.md) (unverified against official sources)

**Twilio Video**
- Mar 2024: EOL announced for 5 Dec 2026. Oct 21 2024: reversed, and Twilio Video "will remain a standalone product". Existing customers need no action. — [Twilio changelog (Oct 2024)](https://www.twilio.com/en-us/changelog/-twilio-video-will-remain-a-standalone-product); [BlogGeek.me](https://bloggeek.me/twilio-programmable-video-back/)
- 2026 activity: Media SDK for Node.js in public beta (30 Sep 2026), Samsung Browser support (29 Apr 2026). — [Twilio changelog (Video)](https://www.twilio.com/en-us/changelog?products=video)

**Daily, Agora, Amazon Chime SDK**
- Daily: list video rate reported at $0.004 per participant-minute by third parties, but Daily's own page snippet shows $0.0059 per unmuted participant-minute (conflict). Recording costs extra. Daily also sells Pipecat Cloud for voice agents. — [Daily video SDK pricing](https://www.daily.co/pricing/video-sdk/); [Daily Pipecat Cloud pricing](https://www.daily.co/pricing/pipecat-cloud); [activepieces (third-party)](https://www.activepieces.com/blog/dailyco-pricing-2026-per-minute-rates-and-plans)
- Agora: audio $0.99, HD video $3.99, Full HD $8.99 per 1,000 participant-minutes, with the first 10,000 minutes free each month. Volume discounts run from 5% at 100K minutes to 10% at 1M–3M. Agora also has a Conversational AI platform. — [Agora RTC pricing](https://www.agora.io/en/pricing/agora-rtc); [Agora docs pricing](https://docs.agora.io/en/realtime-media/video/reference/pricing.md); [Agora Conversational AI pricing](https://www.agora.io/en/pricing/agora-conversational-ai-platform)
- The Amazon Chime *application* reached end of support on 20 Feb 2026. AWS says the Chime SDK is unaffected. However, the "Amazon Chime SDK – Carrier Voice Focus" feature reached end of support on 30 Jun 2026. — [AWS: Update on support for Amazon Chime](https://aws.amazon.com/blogs/messaging-and-targeting/update-on-support-for-amazon-chime); [AWS service availability updates (Jun 2026)](https://aws.amazon.com/about-aws/whats-new/2026/06/aws-service-availability/)

### Inferences
- LiveKit Cloud first, with a path to self-host (Apache-2.0 SFU) in a specific country, matches the franchise residency model better than closed CPaaS (Agora, Zoom). Before committing to Cloud for EU or other tenants, check LiveKit Cloud's region pinning options (not verified here).
- For a TypeScript team, LiveKit Agents Node is usable. Expect occasional feature lag behind Python. A Python agent worker is an acceptable fallback, since the worker is a separate process anyway.
- Chime SDK is technically alive, but AWS winding down the Chime app and SDK features is a weak long-term signal.
- Twilio Video is viable again, but it has no AI-agent framework comparable to LiveKit Agents or Pipecat.

### Gaps
- Zoom Video SDK and 100ms 2026 pricing and status were not researched.
- LiveKit Cloud data-region pinning, and WebRTC participant-minute or bandwidth pricing on top of agent minutes, were not confirmed.
- No authoritative Node-vs-Python LiveKit feature-parity table was found.

## 6. Video on demand: Mux vs Cloudflare Stream vs AWS vs Bunny Stream vs api.video

### Takeaway
Mux is still the developer-friendly choice, with free auto-generated on-demand captions, DRM GA since Nov 2025 ($100/mo plus $0.003 per play) and offline DRM in 2026. Cloudflare Stream is the simplest and cheapest per minute ($5 per 1,000 minutes stored, $1 per 1,000 delivered, free encoding and egress), but reportedly has no DRM. Bunny is cheapest per GB, with DRM at $99/mo. api.video reportedly blocks new US-incorporated customers.

### Cited Findings
- Mux DRM: GA on 10 Nov 2025, priced at $100/month plus $0.003 per play. Offline DRM playback was added in May 2026, and Widevine offline downloads on Android in Aug 2026. — [Mux pricing](https://www.mux.com/pricing/video); [Mux changelog](https://www.mux.com/changelog)
- Mux on-demand auto-generated captions are free. Live captions are a paid add-on, with the rate inconsistent across Mux pages ($0.024 vs $0.0024/min after 6k free minutes). Premium captions through Mux Robots are about $0.005/min. — [Mux docs: pricing](https://mux.com/docs/pricing/video); [Mux pricing](https://mux.com/pricing)
- Mux plans reported at Launch $20/mo and Scale $500/mo by third parties. A Nov 2026 analysis warns that delivery minutes dominate the bill. — [activepieces: Mux pricing 2026](https://www.activepieces.com/blog/mux-pricing-in-2026-is-cheap-until-delivery-minutes-add-up) (secondary)
- Cloudflare Stream: $5 per 1,000 minutes stored (prepaid), $1 per 1,000 minutes delivered. Ingress and encoding are free, there is no egress fee, and client-side preload and buffering count as billable delivery. Media transformations are $0.50 per 1,000 after 5,000 free. — [Cloudflare Stream pricing](https://developers.cloudflare.com/stream/pricing)
- DRM availability: a third-party comparison (Aug 2026) says DRM is a paid add-on on Mux, Gumlet and Bunny, and *not* available on Cloudflare Stream or api.video. — [dev.to: 5 video APIs compared](https://dev.to/masonwritescode/5-video-apis-compared-on-whats-included-before-you-pay-extra-2026-21c2); [Gumlet: video DRM cost](https://www.gumlet.com/learn/video-drm-cost/) (both third-party; Gumlet is a competitor)
- Bunny Stream bills mainly per GB (storage plus bandwidth) with a $1 monthly minimum. Enterprise DRM is $99/mo plus $0.005 per licence (up to 20k per month), and transcription is a paid add-on. — [Kinescope vs Bunny](https://kinescope.com/kinescope-vs-bunny) (competitor source); [pkgpulse Mux vs Cloudflare vs Bunny](https://www.pkgpulse.com/guides/mux-vs-cloudflare-stream-vs-bunny-stream-video-cdn-2026)
- api.video: one guide reports that subscriptions are no longer available to US-incorporated businesses. — [FastPix: Mux alternatives 2026](https://fastpix.com/blog/best-mux-alternatives-2026) (competitor source; unverified)

### Inferences
- For a university, the main VOD needs are signed playback (all major vendors support signed URLs or tokens), captions for accessibility (Mux has free auto-captions; Cloudflare's caption pricing is unclear), and DRM only for premium content. **Mux is a reasonable default.** Cloudflare Stream is a strong cost-down alternative if DRM is not required.
- AWS-native (S3 + MediaConvert + CloudFront, optionally with SPEKE DRM and Amazon Transcribe captions) gives the most control over per-country storage residency and keeps everything in one cloud bill. It costs much more engineering effort. AWS IVS suits live broadcast (one-to-many), not VOD. *Not verified this session.*
- Residency: Mux and Cloudflare store and deliver globally. If a franchise country requires in-country storage of lecture recordings, an AWS-native pipeline in that Region (or Bunny's region-selectable storage) may be necessary.

### Gaps
- AWS IVS, MediaConvert and CloudFront 2026 pricing was not researched.
- Mux per-minute encoding, storage and delivery rates were not extracted from the primary page.
- Cloudflare Stream caption pricing (AI-generated captions) and DRM status were not confirmed from a Cloudflare primary source.
- Storage-region controls for Mux and Cloudflare Stream were not researched.
