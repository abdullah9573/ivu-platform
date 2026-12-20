# SRS coverage: backend plan and frontend

**Status:** audit of 2026-12-20; the owner decided on it the same day (see below). **Source:** `Imperial_Virtual_University_SRS_v2_Franchises.docx` (SRS v2.0, 148 numbered requirements plus TC-SEC and the sections without IDs).
**Compared against:** the backend design and plan on `main` (architecture, database design, data model, threat model, Milestone 0 (done) and Milestone 1 (approved) task lists, code), the open backend PRs #31, #32 and #37, and the frontend in PR #22 (branch `feat/web/foundation`, head `694e4b9`, running on mock data).

## Owner decisions (2026-12-20)

The owner answered the audit on 2026-12-20. Each answer is a dated row in [`docs/00-decision-log.md`](../00-decision-log.md); architecture section 10 and the Milestone 1 task list are updated to match.

1. **All recommendations accepted** in section 4 of the five detail files, except where decisions 2 and 4 override them.
2. **Phase order follows SRS section 27:** franchise settlements and quality dashboards move into Phase 2 (with learning and AI delivery); master franchise hierarchy, regional deployments, localization and more countries move into Phase 3 (with assessment and exams). Each phase exit needs academic, legal, security and operational sign-off. Phase 2 quality dashboards show operational metrics; academic-outcome metrics join with Phase 3 data. Settlements come after the pilot (HQ collects tuition in Milestone 1, M1 Q-8). This supersedes the recommendations to keep the architecture's order.
3. **Go-live gates** before any real student or real personal data: a funded, approved teach-out plan per franchise checked before activation (HEF-12); a safeguarding report route to a designated HQ officer with its own permission (OPS-09); the privacy module with privacy-officer screens (SEC-08, TEN-06); an incident runbook with a tabletop drill and a subprocessor register with data-processing agreements (SEC-11, SEC-12). Decisions 5 and 6 widen the list (architecture section 10.1, gates (a) to (f)).
4. **Frontend pilot scope:** later-phase screens stay visible as they are; they are not hidden (overrides campus decision 11 and learning decision 4).
5. **Follow the SRS completely:** where the plan, a decision or an accepted recommendation differs from the SRS text, the SRS wins; only the SRS's own open decisions stay open. The lead's sweep is the "Owner decision 5 applied" row of the decision log; for example AI also grades summative work (AI-ASSESS-03), the full helpdesk, refunds with dual approval, the equivalence workflow and enrolment letters move into Milestone 1, and course import comes with export.
6. **Renewal, exit and offboarding in full before any franchise goes live** (FMS-10, TEN-09, REG-06, HEF-12): go-live gate (e), Milestone 1 tasks 50–53 and 62.
7. **Authorization matrix:** five different named people sign each row (SRS §30); the database refuses a row without five distinct approvers; the owner names them.
8. **Permission keys:** the role catalog gets later-phase codes; later-phase pages are read-only for the roles that will use them, with actions locked until built.
9. **Later-phase screens** load clearly labelled sample data (updates decision 4), under safety conditions the lead recorded.

The findings below describe the state before these decisions.

## Answer first

- **Nothing in the SRS is forgotten outright on the backend, but a lot is only partly planned.** 7 rows are marked "not planned" (the library, careers and alumni, and 5 security and regulatory items). About 20 more numbered requirements are designed (tables in the data model) but have no phase in the delivery plan (architecture section 10). About 55 rows are "partly planned": some parts are designed, others are not.
- **The plan's phase order differs from the SRS's own delivery sequence** (SRS section 27), for example franchise settlements and quality dashboards move from SRS Phase 2 to Phase 4. At the time of the audit this change was not recorded as a decision; on 2026-12-20 the owner chose the SRS order instead (owner decision 2 above).
- **The frontend is a broad, healthy start, not a finished product.** Only about 6 requirements are fully done on the frontend. Most screens exist but lack actions, states or roles; about 30 requirements have no screen at all. 10 of the 23 backend roles have no screens.
- **The frontend and backend disagree in a few places** that must be fixed before they are connected: permission codes (only one of the codes the web app proposes matches the backend role catalog), the chosen tenant is not sent to the API, the applicant draft and exam answers are kept in browser storage, and some screens exist for features with no planned backend.
- **About 45 owner decisions are needed.** Each has a recommendation. Most are "which phase", and a few are legal or policy questions.

## Coverage by area

Backend counts are numbered requirements. "Phase" means only in the architecture phased plan, with no milestone task yet. Frontend "Later" means the screen waits for a later backend phase.

| Area | Detail file | IDs | Backend: built / in progress / M1 task / later phase / partly / not planned | Frontend: done / partial / missing / later / no UI |
|---|---|---|---|---|
| Campus: admissions, records, fees, awards, services | [campus-cms.md](campus-cms.md) | 28 | 0 / 2 / 9 / 7 / 8 / 2 | 0 / 16 / 5 / 5 / 2 |
| Learning, exams, labs, AI teaching and grading | [learning-and-ai.md](learning-and-ai.md) | 39 | 0 / 0 / 0 / 36 / 3 / 0 | 1 / 23 / 2 / 11 / 2 |
| Franchise, tenancy, franchise finance | [franchise-tenancy-finance.md](franchise-tenancy-finance.md) | 26 | 3 / 0 / 7 / 4 / 12 / 0 | 0 / 14 / 9 / 0 / 3 |
| Higher-education franchise rules, operations | [hef-and-operations.md](hef-and-operations.md) | 26 | 1 / 1 / 3 / 12 / 9 / 0 | 0 / 13 / 7 / 6 / 0 |
| Security, privacy, regulatory, NFR, unnumbered sections, roles | [security-regulatory-nfr.md](security-regulatory-nfr.md) | 30 + 35 section rows | 11 / 2 / 7 / 14 / 26 / 5 (all 65 rows) | 5 / 24 / 6 / 6 / 24 (all 65 rows) |

Each detail file has the full table (one row per requirement: requirement, backend status and evidence, frontend status and evidence, gap and action), a gaps summary by severity, the frontend screens that have no requirement or backend, and its owner decisions with recommendations.

Note: the SRS text has no section 15 (it goes from section 14 to section 16). If the original document has a section 15, it was not audited.

## High-severity gaps (legal, money, grades, tenant walls, security, student protection)

**Backend plan**

1. **Privacy workflows have no phase** (SEC-08, TEN-06): data-subject requests, retention jobs, legal holds, correction and deletion are designed but not scheduled, and there are no privacy-officer screens. Must exist before any real person's data.
2. **Student protection at franchise closure** (HEF-12, FMS-10, TEN-09, REG-06): the SRS requires a funded teach-out plan before a territory is activated. It is not an activation check in M1-21, and renewal, exit and tenant offboarding have no phase.
3. **Awarding body and recognition limits before payment** (HEF-03, REG-02, CMS-ADM-01): the public catalog (M1-22) and checkout do not carry them; the website says "Ask us".
4. **Safeguarding** (OPS-09, REG-04): Phase 4 only. No designated-officer queue, no escalation to HQ, no student report route, no AI safeguards for minors.
5. **Student records have no phase** (CMS-SIS-04, 05, 06): GPA, progression, probation, leave, graduation clearance, transcripts and enrolment letters.
6. **Franchise finance pieces have no task** (FINF-01, 05, 06, 07): royalty billing, arrears policy, statements, tax exports and accounting integration. The settlement screen has one approver; the design needs two.
7. **HQ emergency access and bulk exports** (TEN-05): the expiry alert, the independent review after break-glass, and the second approval for large exports have no task.
8. **AI governance** (SRS sections 18 and 20): no AI incident register, model cards, dataset provenance, student "this answer is wrong" report, or model rollback runbook. Content licence expiry (LMS-COURSE-06) has no phase, so expired material could stay in what the AI tutor searches.
9. **Security operations** (SEC-06, 07, 11, 12): no incident-response runbook or tabletop, no SIEM target, no egress allow-list task, no audit-log viewer, no subprocessor register or data-processing agreements.
10. **Sign-off and governance** (SRS sections 21, 28, 30; GOV): the SRS names five or six signatories for the country and program matrix and phase exits; today the owner alone approves. No requirement-to-test evidence register exists (TC-SEC).

**Frontend**

1. **Permission codes do not match the backend role catalog**, and the backend's new franchise permissions (PR #31) have no menus or actions. 10 roles have no screens: invigilator, finance officer, finance approver, marker, academic board, privacy officer, security auditor, HQ staff admin, HQ network admin, due-diligence reviewer.
2. **The chosen tenant is not sent to the API** (`src/lib/api.ts`).
3. **Personal data in browser storage:** the applicant draft (name, email, birth date) in `sessionStorage`; exam answers only in local storage until "Finish" (fails the 15-second server autosave, NFR-05 and LMS-EXAM-02).
4. **Apply flow disagrees with the backend:** the form sends the email in the body (M1-2 takes it only from the verified token), and there is no sign-up screen.
5. **Missing staff flows:** admissions eligibility, offers and the HQ exception queue; franchise activate, suspend, reinstate, terminate with a second approver; onboarding checklist; ending a franchise staff member's access; transfer HQ final approval; exam extra-time approval and suspicious-pattern review; settlement dual approval.
6. **Dead or misleading actions:** the Pay button has no action, the tutor's "ask a person" does nothing, the Help page links to itself, the offer page lets the applicant join the waitlist (only staff may), and `/hq/authorizations` suggests editing approvals that change only through reviewed files (decision 8).

The medium and low gaps are in each detail file.

## Owner decisions needed (answered 2026-12-20)

Each detail file lists its questions with a recommended answer (about 45 in total, some overlapping). The owner accepted them on 2026-12-20, except groups 2 and 4 below, which owner decisions 2, 4, 8 and 9 replace; decision 5 changes any recommendation that differs from the SRS. The main groups:

1. **Phases for requirements with none:** student records (SIS-04..06), equivalence and transfer credit (ADM-06, HEF-02), support and helpdesk (SVC-02), adviser, library, careers (SVC-01, 03, 05), course import and licences (LMS-COURSE-04, 06), low bandwidth (LMS-CLASS-06), renewal and exit (FMS-10, TEN-09), privacy module (SEC-08), OPS-04, OPS-10, HEF-03, HEF-07, HEF-13, HEF-15.
2. **Accept the architecture's phase order over SRS section 27** and record it.
3. **Go-live gates before real students:** teach-out plan, safeguarding report route, privacy module, incident runbook, subprocessor register.
4. **Pilot scope on the frontend:** hide screens whose backend is in a later phase (tutor, exams, grades, refunds, settlements, library) behind a flag or permissions no pilot role holds.
5. **Policy and legal:** awarding-body wording in the catalog, who signs the authorization matrix, arrears policy, financial-aid evidence as sensitive data, AI grading oversight levels, no remote proctoring in the pilot, learner memory retention, recording consent.
6. **Contract shape:** how the tenant reaches the API (recommended: a path segment `/v1/tenants/{tenantId}/...` checked against server-side membership), and which proposed permission codes to accept into the role catalog.

## Next steps

1. Done 2026-12-20: the owner answered the decisions.
2. Done 2026-12-20: each answer is in `docs/00-decision-log.md`; architecture section 10 has the new phases and the go-live gates (section 10.1).
3. Done 2026-12-20: the Milestone 1 task changes are in `docs/milestones/m1-pilot.md` (Decisions 15–25, tasks 45–65); the owner approved the updated task list on 2026-12-21 (Decisions 26).
4. Send the frontend gaps to the frontend developer as a prioritized list, starting with the contract mismatches (permissions, tenant, browser storage, apply flow), then the M1 pilot screens.
