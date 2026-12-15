# Decision log

Every decision, dated, newest at the bottom. Add a line the moment a decision is made.

| Date | Decision |
|---|---|
| 2026-12-14 | Project started with the `dev-workflow` setup. Name: IVU (Imperial Virtual University). Purpose: AI-native university platform (Campus, Learning and Franchise Management) for worldwide franchises. |
| 2026-12-14 | Stack: not decided yet. Phase is Discovery; no product code or dependencies until the stack is approved. Draft proposal stays in `docs/architecture/01-tech-stack-and-architecture.md` as Proposed. |
| 2026-12-14 | Language rule: English-only files; other languages allowed only in `locales/`. |
| 2026-12-14 | Merging: the agent merges its own pull request after both reviewer agents report no open findings and CI passes. |
| 2026-12-14 | Plugin marketplace: `MuhammadAbdullah95/claude-setup`, pinned to tag `v0.2.1`. |
| 2026-12-14 | Architecture approved: `docs/architecture/01-tech-stack-and-architecture.md` with ADR-001 to ADR-008 accepted (AWS, NestJS modular monolith, PostgreSQL + RLS, Keycloak + OpenFGA, AI gateway Bedrock-first, TypeScript AI services). Discovery ends; Phase 0 (Foundation) begins with milestone planning. |
| 2026-12-14 | Milestone 0 (Foundation) task list approved: `docs/milestones/m0-foundation.md`. |
| 2026-12-14 | GitHub: the code goes in a private repository in the user's GitHub organization; the organization and repository name are still to be confirmed. |
| 2026-12-14 | No AWS account yet, so Milestone 0 runs locally only; AWS foundation and staging deploy (tasks 15–16) move to Milestone 1. Staging region is decided later. |
| 2026-12-16 | GitHub repository: private `MuhammadAbdullah95/ivu-platform` (the user's personal account, not an organization; can be transferred to an organization later). The SRS `.docx` is committed as the source of requirement IDs. |
