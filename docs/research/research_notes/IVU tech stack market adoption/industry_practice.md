# Industry Practice: What Comparable Companies Run (EdTech/LMS, Multi-tenant B2B SaaS, AI-native apps, Voice AI)

Research date: 2026-12-16. Scope: concrete, cited examples to check the IVU stack (TypeScript/NestJS modular monolith, Next.js/React, PostgreSQL, Keycloak, AWS, in-house LLM gateway over Bedrock and direct APIs, LiveKit for voice) against what real companies use. Vendor self-reports are labelled "(vendor claim)". Items older than 2025 are labelled "(older)".

## EdTech/LMS: what do the major platforms run, what migrations happened, and which LLMs power their AI tutors?

### Takeaway
No major EdTech/LMS platform found runs TypeScript/NestJS on the backend. They run Ruby on Rails (Canvas), Python/Django (Open edX), Go (Khan Academy, after a large migration), and Python/Scala/Java (Duolingo). The two common choices across them are a React frontend and a relational core database, PostgreSQL or MySQL. AI tutoring products are split across providers: Duolingo Max uses OpenAI GPT-4, Coursera Coach uses Google Gemini, and Canvas has an OpenAI partnership while its IgniteAI layer is built on AWS Bedrock. That multi-provider pattern supports IVU's gateway approach.

### Cited Findings
**Canvas (Instructure)**
- Canvas LMS is an open-source Ruby on Rails application with a React frontend. Its primary database is PostgreSQL, sharded horizontally with Instructure's Switchman gem. Redis handles caching, background jobs run on a separate worker tier, and files are stored on AWS S3 or InstFS. — [DeepWiki: instructure/canvas-lms](https://deepwiki.com/instructure/canvas-lms); [Canvas production setup wiki](https://raw.githubusercontent.com/wiki/instructure/canvas-lms/Production-Start.md)
- Instructure publishes architecture PDFs describing Canvas as a cloud-native, multi-tenant deployment on AWS (older, 2021–2022). — [Canvas Architecture 2022 (PDF)](https://www.instructure.com/sites/default/files/file/2022-03/Canvas%20Architecture%20%282022%29.pdf)
- Instructure and OpenAI announced a global partnership on 23 July 2025 to embed OpenAI models in Canvas. The first feature is "LLM-Enabled Assignments", in which teachers set the AI's behaviour with natural-language prompts. Instructure says learner data is not shared with OpenAI. — [Axios, 2025-07-23](https://www.axios.com/2025/07/23/openai-chatgpt-schools-canvas-instructure); [PR Newswire](https://www.prnewswire.com/apac/news-releases/instructure-and-openai-announce-global-partnership-to-embed-ai-learning-experiences-within-canvas-302512556.html)
- At the same time Instructure launched IgniteAI, reported as built on AWS Bedrock, which supports both native and partner AI tools. — [GovTech](https://www.govtech.com/education/instructure-partners-with-openai-launches-embedded-ai-features); [Instructure blog, InstructureCon 2025](https://www.instructure.com/resources/blog/instructurecon-2025-partner-product-announcements)

**Open edX**
- Open edX is a Python/Django modular monolith plus some "independently deployable applications" (IDAs), with React micro-frontends (MFEs). The standard setup uses MySQL 8.0, MongoDB 7.x and Memcached. MySQL holds relational data (users, enrolments, grades). MongoDB holds course content and forums. — [Open edX architecture docs (Ulmo)](https://docs.openedx.org/en/ulmo/developers/references/developer_guide/architecture.html); [MIT xPRO Open edX container docs](https://engineering.ol.mit.edu/system_architecture/xpro-openedx/container/)

**Khan Academy**
- In the "Goliath" project, Khan Academy rewrote its Python 2 monolith as Go services, prompted by Python 2's end of life on 1 Jan 2020. — [Khan Academy blog: Go + Services = One Goliath Project](https://blog.khanacademy.org/go-services-one-goliath-project) (older, 2019–2022)
- Scale of the rewrite: about 1M lines of Python became more than 40 services, mostly in Go, over about 3.5 years with about 100 engineers. — [Pragmatic Engineer](https://newsletter.pragmaticengineer.com/p/real-world-eng-8?open=false)
- More than 500k lines of Go now run in production, and all backend and full-stack engineers write Go. — [Khan Academy blog: Half a million lines of Go](https://blog.khanacademy.org/half-a-million-lines-of-go/) (older)

**Duolingo**
- Duolingo rewrote its lesson "Session Generator" from Python to Scala, and latency fell from 750ms to 14ms. Course data is serialised to AWS S3. — [Duolingo blog: Rewriting Duolingo's engine in Scala](https://blog.duolingo.com/rewriting-duolingos-engine-in-scala) (older)
- Duolingo's interview guide says backend interviews use Python or Java, with Kotlin for Android and Swift for iOS. — [Duolingo blog: interviewing](https://blog.duolingo.com/interviewing-with-duolingos-engineering-team)
- A third-party job-posting aggregator counts Python in 87 postings, Java in 42 and Kotlin in 29, and lists AWS and GCP as clouds. This is not a primary source. — [Crustdata](https://crustdata.com/tools/tech-stack-lookup/duolingo)
- Duolingo Max (Role Play, Explain My Answer) is built on OpenAI GPT-4. The collaboration began in September 2022. — [Duolingo investor release](https://investors.duolingo.com/news-releases/news-release-details/duolingo-max-shows-future-ai-education); [OpenAI customer story (vendor claim)](https://openai.com/index/duolingo/) (older, 2023)

**Coursera**
- Coursera says Google Gemini is "the first LLM to power Coach for interactive instruction". The University of Michigan was the first university to use Gemini-powered Coach in a live course. — [Coursera blog](https://blog.coursera.org/announcing-ai-powered-capabilities-enabling-educators-to-use-coursera-coach-to-deliver-interactive-personalized-instruction); [U-M Record](https://record.umich.edu/articles/ai-powered-coursera-coach-aids-interactive-instruction)
- LiveKit's homepage lists Coursera as a customer (vendor claim). — [livekit.com](https://www.livekit.com/)

### Inferences
- IVU choosing TypeScript/NestJS departs from the incumbent LMS stacks. Those stacks largely date from the 2008–2015 era (Rails, Django, PHP), so this is not evidence against NestJS, only that no EdTech precedent exists for it.
- **PostgreSQL:** Canvas is the closest analogue to IVU (multi-tenant, global, institution-sold), and it runs on PostgreSQL with application-level sharding. That supports IVU's PostgreSQL choice and suggests IVU should plan a tenant-to-shard mapping early.
- **Modular monolith:** Open edX describes itself as a "modular monolith" plus satellite services. Khan Academy went the other way, a full rewrite into services that took about 3.5 years and about 100 engineers. That cost argues for IVU's modular-monolith-first approach.
- **LLM providers:** EdTech AI vendors use different providers (OpenAI, Google, AWS Bedrock), and Instructure uses more than one at once. This supports a provider-agnostic gateway.

### Gaps
- No primary sources were retrieved this session for D2L Brightspace, Blackboard/Anthology, Udemy, Byju's/upGrad, Chegg, Quizlet or Brilliant. Their stacks are unverified and should not be claimed in the report without further research.
- Moodle: no source was retrieved. It is widely known to be PHP with MySQL/PostgreSQL support, but that was not verified in this session.
- Khanmigo's LLM provider: search did not return a primary source. It was widely reported in 2023 as OpenAI GPT-4-based, but that is not verified here, and any 2025–2026 provider changes are unknown.
- Coursera's backend stack (historically Scala/Play) and any later migration: no 2025–2026 source was found.
- Whether Duolingo has since "standardised on Python" for the backend: one interview-prep site claims it, but no primary source confirms it.

## Multi-tenant B2B SaaS: NestJS and Next.js at enterprises, PostgreSQL RLS, Keycloak at scale, OpenFGA/Zanzibar in production

### Takeaway
Each IVU building block has credible production adopters. NestJS's official adopter list includes Adidas, Roche, Decathlon, Autodesk, GitLab, BMW, IBM, Mercedes-Benz and Sanofi. AWS's own SaaS guidance treats PostgreSQL row-level security (RLS) as the required isolation mechanism in a pooled multi-tenant model. Keycloak has 2025 CNCF case studies at the 200k–2M+ user scale. OpenFGA became a CNCF Incubating project in late 2025, with Docker, Grafana Labs and Canonical among its production users.

### Cited Findings
**NestJS**
- The official "Who is using Nest?" page shows logos for Roche, Adidas, Capgemini, Société Générale, REWE, Decathlon, Autodesk, Neo4j, BMW, GitLab, IBM, JetBrains, Mercedes-Benz, TotalEnergies, ByteDance, Shipt, Sanofi, Hinge Health and others. The page says the list is not fully up to date. A logo listing is self-reported. It does not show how large or critical each company's use is. — [docs.nestjs.com/discover/companies](https://docs.nestjs.com/discover/companies)
- Other mentions of Adidas and Decathlon NestJS use come from agency blogs and aggregators (secondary). — [Selleo](https://selleo.com/blog/why-choose-nest-js-as-your-backend-framework); [eSpark statistics](https://www.esparkinfo.com/software-development/technologies/nestjs/statistics)

**TypeScript trend**
- TypeScript became the #1 language on GitHub by monthly contributors in August 2025, overtaking Python and JavaScript. It had about 2.64M monthly contributors, up about 66% year on year. GitHub links the rise to AI-assisted coding favouring typed languages. — [GitHub Octoverse 2025](https://github.blog/news-insights/octoverse/octoverse-a-new-developer-joins-github-every-second-as-ai-leads-typescript-to-1/); [Visual Studio Magazine](https://visualstudiomagazine.com/Articles/2025/10/31/TypeScript-Tops-GitHub-Octoverse-as-AI-Era-Reshapes-Language-Choices.aspx)

**PostgreSQL RLS for multi-tenancy**
- AWS Prescriptive Guidance: "Row-level security (RLS) is required to maintain tenant data isolation in a pool model with PostgreSQL." — [AWS Prescriptive Guidance: RLS recommendations](https://docs.aws.amazon.com/prescriptive-guidance/latest/saas-multitenant-managed-postgresql/rls.html); [Pool model](https://docs.aws.amazon.com/prescriptive-guidance/latest/saas-multitenant-managed-postgresql/pool.html)
- AWS warns that table owners bypass RLS unless FORCE ROW LEVEL SECURITY is set. AWS's pattern sets tenant context per request or transaction (for example `current_setting('app.current_tenant')`), derived from the JWT. — [AWS Database Blog: multi-tenant data isolation with RLS](https://aws.amazon.com/blogs/database/multi-tenant-data-isolation-with-postgresql-row-level-security); [AWS: Enforce RLS with RDS Data API](https://aws.amazon.com/blogs/database/enforce-row-level-security-with-the-rds-data-api)
- Very large tenants or strict data-residency needs may fit a separate schema or database better than pooled RLS. — [Encore, Nov 2026](https://encore.dev/articles/postgres-row-level-security-multi-tenant)

**Keycloak at scale**
- BRZ (Austrian federal IT provider) migrated the Austrian Business Service Portal, with 2M+ users, to Keycloak on Kubernetes (Aug 2025). — [CNCF case study](https://www.cncf.io/case-studies/brz-migrated-the-austrian-business-service-portal-with-2m-users-to-keycloak/); [Keycloak blog](https://www.keycloak.org/2025/08/brz-case-study)
- Other 2025 CNCF case studies: OpenTalk, a videoconferencing provider (May 2025), and a Japanese healthcare platform with 200k+ users on Azure (Infosys client). — [CNCF OpenTalk](https://www.cncf.io/case-studies/opentalk/); [CNCF Infosys client](https://www.cncf.io/case-studies/infosys-ltd-client-5/); [Keycloak case studies index](https://www.keycloak.org/case-studies)
- CERN runs its single sign-on on Keycloak. — [CERN SSO evolution (PDF)](https://auth.docs.cern.ch/files/CERN%20Single%20Sign-On%20-%20service%20evolution%20in%20the%20last%20two%20years.pdf). A secondary source cites about 300k users and 13k OAuth clients, unverified against CERN's own figures.

**OpenFGA / Zanzibar-style authorization**
- The CNCF TOC accepted OpenFGA as an Incubating project (announced 11 Nov 2025; the move took effect 28 Oct 2025). CNCF reports 37 companies publicly acknowledging production use. — [CNCF blog](https://www.cncf.io/blog/2025/11/11/openfga-becomes-a-cncf-incubating-project/); [OpenFGA blog](https://openfga.dev/blog/incubation-announcement)
- Docker adopted OpenFGA in early 2024 to centralise authorization across products. — [OpenFGA adopters: Docker](https://openfga.dev/docs/adopters/docker)
- Grafana Labs adopted OpenFGA to replace a single-tenant access-control engine that did not fit Grafana Cloud's multi-tenant architecture, and Grafana engineers became maintainers. — [OpenFGA adopters: Grafana](https://openfga.dev/docs/adopters/grafana)
- Canonical, Twilio, Mercado Libre, Wolt and Italia.it are also listed as adopters (project-maintained list). — [openfga.dev/docs/adopters](https://openfga.dev/docs/adopters)

### Inferences
- **Grafana is the closest analogue for IVU's authorization layer.** It moved off a single-tenant permission engine because it needed multi-tenant, relationship-based authorization, which is the same problem IVU has with franchise, institution, faculty, course and student hierarchies.
- **AWS guidance supports IVU's isolation pattern.** PostgreSQL RLS keyed on a tenant context taken from the Keycloak JWT is exactly what AWS recommends. The two known pitfalls are owner-role bypass and context leaking across pooled connections. A hybrid design (pooled RLS by default, dedicated database for large or data-residency-bound franchises) matches industry guidance.
- **Keycloak's public evidence is mostly government, healthcare and research,** at the 0.2M–2M+ user scale. That is adequate for IVU's needs, but few public examples involve high-churn consumer or B2B SaaS. Expect to own the operations, or use a managed Keycloak vendor such as Phase Two.

### Gaps
- Next.js enterprise users: Vercel's customer list (Notion, TikTok, Nike, Washington Post, etc.) was not retrieved or verified this session.
- No primary engineering blog was found from a named large SaaS company describing PostgreSQL RLS in production (beyond AWS guidance). Commonly cited users such as Supabase-based products and Nile were not verified.
- Keycloak's CNCF maturity level (incubating) was not confirmed in the retrieved sources.
- The scale and criticality of NestJS use at each listed company is not public. Only the logo listing was confirmed.

## AI application stacks: survey data on LLM provider share, vector databases, agent frameworks, gateways, and Python vs TypeScript

### Takeaway
Enterprise LLM API spend shifted decisively during 2025. Menlo Ventures (Dec 2025) puts Anthropic at 40% of enterprise LLM API usage, OpenAI at 27% and Google at 21%, with Anthropic at 54% of coding. Most enterprises use more than one vendor. Retool's 2024 survey (older) found vector database use jumped to 63.6%, with pgvector and MongoDB Atlas statistically tied as most-loved (21.3% vs 21.1%). LangChain's late-2025 survey shows observability is near-universal (89%) while evaluations lag (about 52%). Python still dominates new AI repositories, while TypeScript became GitHub's #1 language overall.

### Cited Findings
**LLM provider market share (Menlo Ventures)**
- Menlo Dec 2025: enterprise gen-AI spend was $37B in 2025, up from $11.5B in 2024 (3.2x). The application layer took $19B and infrastructure $18B. — [Menlo Ventures, 2025 State of Generative AI in the Enterprise](https://menlovc.com/perspective/2025-the-state-of-generative-AI-in-the-enterprise/); [PDF](https://menlovc.com/wp-content/uploads/2025/12/menlo_ventures_enterprise_ai_report-2025.pdf)
- Enterprise LLM API share: Anthropic 40% (24% in 2024, 12% in 2023), OpenAI 27% (50% in 2023), Google 21% (7% in 2023), others 12% combined. — [Menlo Ventures 2025](https://menlovc.com/perspective/2025-the-state-of-generative-AI-in-the-enterprise/)
- Coding is $4.0B, 55% of departmental AI spend. Anthropic holds about 54% of coding share versus OpenAI's 21%. — [Menlo Ventures 2025](https://menlovc.com/perspective/2025-the-state-of-generative-AI-in-the-enterprise/)
- Open-source models fell to 11% of enterprise LLM spend, from 19%. — [Menlo Ventures 2025](https://menlovc.com/perspective/2025-the-state-of-generative-AI-in-the-enterprise/)
- 76% of AI solutions are bought rather than built in 2025, versus 53% bought in 2024. — [Menlo Ventures 2025](https://menlovc.com/perspective/2025-the-state-of-generative-AI-in-the-enterprise/)
- Only 16% of enterprise deployments and 27% of startup deployments qualify as true agents. Most are fixed-sequence or routing workflows around a single model call. — [Menlo Ventures 2025](https://menlovc.com/perspective/2025-the-state-of-generative-AI-in-the-enterprise/)
- Menlo mid-year update (July 2025, about 150 technical leaders): Anthropic 32%, OpenAI 25%, Google 20%, with total spend of $8.4B. Its sample differs from the December report, so the two are not a strict time series. — [Menlo mid-year LLM market update](https://menlovc.com/insights/2025-mid-year-llm-market-update); [TechCrunch](https://techcrunch.com/2025/07/31/enterprises-prefer-anthropics-ai-models-over-anyone-elses-including-openai/)
- The Menlo report has no dedicated statistics on vector databases, agent frameworks, gateways or education. Education is only mentioned as a vertical. — [Menlo Ventures 2025](https://menlovc.com/perspective/2025-the-state-of-generative-AI-in-the-enterprise/)

**Vector databases (Retool)**
- Retool State of AI 2024 (older): vector database use among respondents rose from 20% (2023) to 63.6% (2024). pgvector got 21.3% and MongoDB Atlas Vector Search 21.1% for "most loved" (reported by MongoDB, an interested party). — [MongoDB blog on Retool 2024 report](https://mongodb.com/blog/post/retool-state-of-ai-report-mongodb-vector-search-most-loved-vector-database)
- Retool's own hosted vector storage is built on pgvector. — [Latent Space interview with Retool](https://www.latent.space/p/retool)
- Retool 2023 (older): Pinecone ranked first by usage, followed by MongoDB and pgvector (secondary summary). — [Wing VC summary](https://www.wing.vc/content/insights-from-retools-state-of-ai-report-how-businesses-are-really-using-artificial-intelligence-today)

**Agent engineering (LangChain)**
- LangChain State of Agent Engineering survey: 1,340 responses, fielded 18 Nov – 2 Dec 2025 (called the "2026" report in some places). — [LangChain State of Agent Engineering](https://www.langchain.com/2026-state-of-agent-engineering); [LangChain 2027 report methodology note](https://langchain.com/state-of-agent-engineering)
- Production agent use rose from 51% to 57% (as reported in Japanese coverage of the survey). — [@IT, Dec 2025](https://atmarkit.itmedia.co.jp/ait/articles/2512/19/news028.html)
- Observability: 89% of organisations have some observability (94% of production-agent teams), and 62% have detailed tracing. About 52% have implemented evaluations. The year attribution was not fully confirmed; the figures most likely come from the Dec 2025 survey. — [LangChain AI observability page](https://www.langchain.com/resources/ai-observability); [DEV Community summary](https://dev.to/syncsoftai/the-eval-gap-your-agent-has-observability-but-no-idea-if-its-any-good-1551)

**Python vs TypeScript**
- Nearly half of new AI projects on GitHub are built primarily in Python (as of Aug 2025), even though TypeScript is now the #1 language overall. — [GitHub Octoverse 2025](https://github.blog/news-insights/octoverse/octoverse-a-new-developer-joins-github-every-second-as-ai-leads-typescript-to-1/)

### Inferences
- **Multi-provider gateway:** No single provider holds a majority. Menlo's split is roughly 40/27/21, and the leader changed between 2023 and 2025. That supports IVU's in-house gateway routing across Bedrock (which hosts Anthropic models) and direct APIs, and it argues against hard-coding to one provider.
- **pgvector:** pgvector is at least as popular as dedicated vector databases among builders, and Retool itself uses it. That supports starting with pgvector inside PostgreSQL rather than adding Pinecone, with the caveat that the latest available Retool data is from 2024.
- **Python for ML-heavy work:** Python's dominance in new AI repositories suggests IVU should expect Python sidecars for ML-heavy work (evaluation, fine-tuning, data pipelines). A TypeScript-first application layer is consistent with the market: LiveKit Agents ships Node.js as well as Python, and TypeScript is GitHub's top language.
- **Agents and observability:** Most "agents" in enterprise are really workflows (Menlo), and observability is table stakes (LangChain). IVU's gateway should therefore include tracing, cost metering per tenant, and an evaluation harness from day one.

### Gaps
- No a16z enterprise AI survey (2025/2026) was retrieved. Its CIO survey data on multi-model usage and provider preference is missing.
- No Retool State of AI 2025 or 2026 data was found. Only the 2023 and 2024 data are cited.
- No survey figures on LLM gateway adoption (LiteLLM, Portkey, Kong AI Gateway, etc.) or on agent framework market share (LangGraph, Vercel AI SDK, Mastra, etc.) were found.
- The exact year attribution of LangChain's observability figures was not confirmed against the primary report page.

## Voice AI: who uses LiveKit, Daily/Pipecat, and Agora

### Takeaway
LiveKit is the de facto infrastructure for production voice AI at the top end. OpenAI built ChatGPT Advanced Voice on LiveKit Cloud. Other reported customers include xAI, Salesforce and Tesla, and LiveKit reached a $1B valuation in January 2026. Daily/Pipecat is the main open-source alternative and is being acquired by Deepgram (Oct 2026). No concrete Agora conversational-AI production customers were found.

### Cited Findings
- LiveKit states that OpenAI built ChatGPT Advanced Voice on LiveKit Cloud, serving millions of users (vendor claim, corroborated by TechCrunch). — [livekit.com](https://www.livekit.com/); [TechCrunch, 2026-01-22](https://www.techcrunch.com/2026/01/22/voice-ai-engine-and-openai-partner-livekit-hits-1b-valuation/)
- TechCrunch (Jan 2026): LiveKit reached a $1B valuation. Customers include OpenAI, xAI, Salesforce and Tesla, as well as 911 emergency operators and mental-health providers. — [TechCrunch](https://www.techcrunch.com/2026/01/22/voice-ai-engine-and-openai-partner-livekit-hits-1b-valuation/)
- LiveKit's homepage also lists Nvidia, Oracle, Spotify, Skydio, Decagon, Cresta and Coursera (vendor claim). — [livekit.com](https://www.livekit.com/)
- LiveKit Agents 1.0 launched with a $45M Series B in April 2025. It is an open-source framework for realtime AI agents in Python and Node.js. — [TechCrunch, 2025-04-10](https://techcrunch.com/2025/04/10/livekits-tools-help-power-real-time-communications/); [GitHub livekit/agents](https://github.com/livekit/agents)
- OpenAI's developer docs list LiveKit as a partner integration for building voice agents with OpenAI's realtime models. — [OpenAI live partner integrations](https://developers.openai.com/api/docs/guides/live-partner-integrations)
- Deepgram announced it is acquiring Daily, maker of the open-source Pipecat voice-agent framework (late Oct 2026). Daily had moved Daily Bots customers to Pipecat Cloud, which is now generally available. — [audioXpress](https://audioxpress.com/news/deepgram-acquires-daily-to-build-open-conversational-voice-ai-platform-around-pipecat); [Daily: Pipecat Cloud GA](https://www.daily.co/blog/pipecat-cloud-is-now-generally-available/); [GitHub pipecat-ai/pipecat](https://github.com/pipecat-ai/pipecat)
- Daily lists AWS, Azure, Google, OpenAI, NVIDIA and ElevenLabs as partners (vendor claim). — [Daily partners](https://www.daily.co/partners)

### Inferences
- LiveKit is the safest voice infrastructure choice for IVU by adoption evidence. It is the same platform OpenAI uses for ChatGPT voice, it ships a Node.js agents SDK (consistent with IVU's TypeScript team), and its media server is open source, so IVU can self-host on AWS if data residency requires it.
- Pipecat is a credible open-source fallback. Its pending ownership change to Deepgram, a speech-to-text vendor, may bias its roadmap toward Deepgram's own STT/TTS models.

### Gaps
- No verified named production customers of Agora's Conversational AI Engine were found.
- No LiveKit case study from an EdTech AI-tutor product was retrieved. The Coursera listing is a logo only, with no published use case.
