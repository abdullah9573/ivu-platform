# Frontend screen plan: every IVU screen, in build order

For the frontend developer who builds `apps/web`. Written on 2026-12-25 by the lead agent under standing authority (decision log, 2026-12-25). It lists every screen the SRS needs, says whether its backend exists, and groups the work into packages (FE-1, FE-2, ...) that you build one pull request at a time.

**Sources:** the SRS v2.0 (`Imperial_Virtual_University_SRS_v2_Franchises.docx`, the source of truth), the screen designs in `Design/IVU portal UI design/` (page index in its `README.md`), the design system in `Design/IVU design system/`, `docs/milestones/m1-pilot.md`, `docs/milestones/m2-learning-ai-finance.md`, `docs/architecture/01-tech-stack-and-architecture.md` section 10 (phases), the API controllers under `apps/api/src/modules/**/api/` and `packages/contracts/src/`. What exists was checked on `main` at `839aa3b4` plus open PR #130 (`fix/web/env-example`) on 2026-12-25.

Where this plan and the SRS disagree, the SRS wins. Where it and a design page disagree on layout, the design page wins. Tell the owner either way.

## 1. How to use this plan

**One work package, one branch, one pull request.**

- Branch `feat/web/<short-name>`, for example `feat/web/applicant-real-routes`.
- Pull request title `feat(web): <description> (FE-<n>)`, lowercase and imperative, at most 66 characters. Commit subjects follow the same form (at most 72). End the commit body with `Refs: FE-<n>`.
- Follow-ups inside code are `TODO(FE-<n>): ...` (the lint rule accepts this form).
- A package that is too big for one reviewable pull request may be split as `FE-<n>a`, `FE-<n>b`. Say so in the pull request.

**Rules for every screen** (full rules: `docs/frontend-handover.md`, `CONTRIBUTING.md`, `apps/web/AGENTS.md`, `AGENTS.md`):

1. **Match the design page.** Each screen below names its page, for example `03-05` means `Design/IVU portal UI design/03-student-portal/page-05.jpg`. "None" means there is no page: use the design system and the nearest page named. Keep the phone layout (`08-*` pages) for student and teacher screens. Every screen has the empty, loading, error, offline and "AI not available" states of page `01-07`.
2. **Real routes and contract types only.** Call only routes that exist in `apps/api/src/modules/**/api/*.controller.ts`, with request and response types from `@ivu/contracts` (`packages/contracts/src/`). Never invent a route or a field. Before you push, run each screen once with `NEXT_PUBLIC_USE_MOCKS=false` against the local API (`docs/frontend-handover.md` section 2). The mock server in `src/mocks/` must answer the same routes with the same shapes.
3. **Permission-gated.** Menus and pages come from the permission codes in `GET /v1/me`; buttons on a record follow the server's `allowedActions` or the codes the route needs. Only codes from `apps/api/refdata/role-catalog.json`. Hiding is a convenience: the API decides.
4. **Two-person actions are never done by one person.** Where a rule needs a second person (approving a refund, a lifecycle change, a role grant, a legal-hold release, a link release, an export, an erasure, a fee schedule version, a credit note), the person who asked never sees Approve on their own request. Show "A second person approves this." Use `hq@example.com` and `hq-approver@example.com` in mock mode to test it.
5. **Small files.** Files under 400 lines, functions under 60 lines, split by responsibility (the size-limit test fails otherwise).
6. **Honest content.** AI output always carries the AI badge; AI personas are Prof. Aria, Prof. Nova and Prof. Orin. Awarding body and recognition text only from the API, word for word. Fake data only (`Example Student`, `example.com`).
7. **Later-phase pages** keep the "Sample data — this feature is coming" banner and locked actions (`src/features/later-phase/laterPhase.ts`) until their package is built. Remove a page from that list in the same pull request that connects it.
8. **Accessibility.** WCAG 2.2 AA, 44 px targets, visible focus, reduced motion. Add an axe check to `apps/web/e2e/journeys.spec.ts` for every new screen or state.

**Before you push** (from the repository root):

```sh
git fetch origin && git merge origin/main      # merge the latest main first; never rebase a pushed branch
pnpm format:check
pnpm --filter @ivu/web lint
pnpm --filter @ivu/web check-types
pnpm --filter @ivu/web test                    # only the web tests; never the full repository suite
```

Then open the pull request. **The lead agent reviews every pull request** and merges it when the review has no open items and CI is green. Never push to `main`, never force-push, never use `--no-verify`.

## 2. Status key

| Status | Meaning |
|---|---|
| **Done** | Built and connected to real routes, on `main` or in PR #130. |
| **Ready** | The backend routes exist on `main`. Build the screen, or switch an existing mock-only screen to the real routes ("rewire"). |
| **Wait: `<task>`** | The backend task named is approved but not merged. `M1-33` means Milestone 1 task 33; `M2-25` means Milestone 2 task 25. "Needs a backend task" means no task exists yet (section 5.2). |
| **Hold: `<reason>`** | On hold: a later phase with no milestone yet (Phase 3, 4 or 5 of the architecture section 10), or the AWS work that is on hold. |

"Rewire" means a screen exists on mocks but calls a route that does not exist. Known mismatches found on 2026-12-25 are listed under each package.

## 3. Screen inventory

Columns: **ID**, **screen and route**, **who** (role from the role catalog), **what it does**, **SRS** requirement IDs, **design** page, **backend** route(s) (all under `/v1`) or the task that builds them, **status**.

### 3.1 Public website and franchise portal

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| PUB-01 | Home `/` | Visitor | Introduces IVU and featured programmes | CMS-AWARD-04, CMS-ADM-01 | 02-01, 02-02, 02-03, 02-13 | `GET /public/catalog` | Done |
| PUB-02 | Programmes `/programmes` | Visitor | Search and filter programmes | CMS-ADM-01, CMS-AWARD-04 | 02-04 | `GET /public/catalog`, `/public/catalog/filters` | Done |
| PUB-03 | Programme page `/programmes/[id]` | Visitor | Entry criteria, fees, duration, outcomes, deadlines, awarding body and recognition limits, Apply | CMS-ADM-01, HEF-01, HEF-03, REG-02 | 02-05, 02-06 | `GET /public/catalog/{entryId}` | Done |
| PUB-04 | How learning works `/how-learning-works` (new) | Visitor | "AI teaches. People decide.": who does what | CMS-AWARD-04, SRS §18 (AI identity label) | 02-09, 02-10 | None needed (static) | Ready |
| PUB-05 | News `/news` | Visitor | News list and article | CMS-AWARD-04 | None: design system + 02-08 | Payload content (M1-33) | Wait: M1-33 |
| PUB-06 | Policies `/policies` | Visitor | Published policies with their version | CMS-AWARD-04 | None: design system + 02-08 | Payload content (M1-33) | Wait: M1-33 |
| PUB-07 | Admissions enquiry `/enquire` | Visitor | Ask a question, with consent | CMS-AWARD-04, OPS-02 | None: design system + 02-06 | `POST /inquiries` (M1-33) | Wait: M1-33 |
| PUB-08 | Franchise opportunities `/franchise-opportunities` | Prospective franchisee | Opportunities, FAQs, eligibility criteria | FMS-04 | 02-15 (nearest) | Static now; FAQs from Payload (M1-33) | Done (static; content in FE-11) |
| PUB-09 | Franchise application `/franchise-apply` | Prospective franchisee | Step form with documents; submit, withdraw | FMS-04, FMS-05 | 02-15 | `POST /franchise-applications`, `/me/franchise-applications/*`, `/me/files` | Done (upload control in FE-1) |
| PUB-10 | Study centres `/centres` | Visitor | Verified directory of active approved centres | FMS-04, OPS-04 | 02-07 | None (centres are Phase 4) | Hold: Phase 4 |
| PUB-11 | Check an enrolment letter (section of `/verify`) | Employer, embassy | Check a letter's code | CMS-SIS-06 | 02-16 | `POST /enrolment-letter-verifications` | Ready |
| PUB-12 | Check a certificate `/verify` | Employer | Valid, revoked or unknown, minimal disclosure | CMS-AWARD-03, HEF-10 | 02-16 | None (credentials are Phase 5) | Hold: Phase 5 |
| PUB-13 | Public help `/help` | Visitor | Common answers and contact routes | CMS-SVC-02 | None: design system + 03-12 | None needed | Done |
| PUB-14 | Public site in Arabic, right to left | Visitor | Same pages in RTL with local dates | REG-03, NFR-09 | 02-11, 02-12 | `locales/` (localization is Phase 3) | Hold: Phase 3 |
| PUB-15 | Public layout and footer | Everyone | Links, policies, text size | CMS-AWARD-04, NFR-06 | 02-08 | None needed | Done |

### 3.2 Sign-in and personal account (every signed-in person)

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| AUTH-01 | Sign in `/login` | Everyone | Keycloak sign-in; MFA for staff | SEC-01, TEN-04 | 02-14 | Keycloak, `GET /me` | Done |
| AUTH-02 | Reset password `/reset-password` | Everyone | Secure recovery | SEC-01 | 02-14 | Keycloak | Done |
| AUTH-03 | Register `/register` | New applicant | Creates the IVU person after the first sign-in | CMS-ADM-02 | None: design system + 02-14 | `POST /registrations` | Done |
| AUTH-04 | Accept a staff invitation `/invitation` (new) | Invited staff | Accepts the invitation after sign-in | OPS-05, FMS-07 | None: design system + 02-14 | `POST /invitations/accept` | Ready |
| AUTH-05 | Sign-in callbacks and signed-out pages | Everyone | Finish or end a session | SEC-01 | None | Keycloak | Done |
| AUTH-06 | My privacy requests (profile tab; link from `/application-status`) | Applicant, student | Ask for a copy, correction or deletion; download the export | SEC-08, TEN-06 | None: design system + 03-08 | `POST/GET /me/privacy-requests`, `.../{id}/export-link`, `.../{id}/export` | Ready |
| AUTH-07 | Notifications `/app/notifications`, `/staff/notifications`, `/franchise/notifications`, `/hq/notifications` | Everyone | In-app notices, mark read | CMS-AWARD-05 | None: design system + 03-01 | `GET /me/notifications`, `.../unread-count`, `.../{id}/read`, `.../read-all` | Done |
| AUTH-08 | Notification preferences (profile) | Everyone | Choose channels | CMS-AWARD-05 | 03-08 | `GET/PUT /me/notification-preferences` | Done |

### 3.3 Applicant journey

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| APP-01 | My applications `/application-status` | Applicant | Progress timeline; withdraw | CMS-ADM-02, CMS-ADM-04 | 02-18 | `GET /me/applications`, `POST .../{id}/withdraw` | Done |
| APP-02 | Application form `/apply/[id]` | Applicant | Steps: programme, details, education, documents and identity, consent, review, submit | CMS-ADM-02, CMS-ADM-06, HEF-03 | 02-17 | `PATCH /me/applications/{id}`, `GET/POST .../privacy-notice`, `POST/DELETE .../documents`, `POST /me/files` + `/complete`, `POST .../submit` | Ready (rewire) |
| APP-03 | Offer `/offer/[ref]` | Applicant | Offer and conditions; accept or decline | CMS-ADM-04, CMS-ADM-05 | 02-18 | `GET /me/applications/{id}/offers`, `POST .../offers/{offerId}/response` | Ready (rewire) |
| APP-04 | Appeal a decision `/appeal/[ref]` | Applicant | Grounds for an appeal | CMS-ADM-04 | None: design system + 03-07 | `POST /me/applications/{id}/appeals` | Done |
| APP-05 | Help ticket and complaint (applicant) | Applicant | Open a ticket, reply, withdraw | CMS-SVC-02 | 03-12 | `/me/tickets`, `/me/tickets/{id}`, `.../messages`, `.../withdrawal` | Ready |
| APP-06 | Report a safeguarding concern | Applicant, student | Private report, receipt and status | REG-04, OPS-09 | None: design system + 03-12 | `POST /me/safeguarding-reports`, `GET .../{reportId}` (students: PR #147, M2-2) | Ready |

### 3.4 Student portal and AI classroom

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| STU-01 | Home `/app` | Student | Today, notices, quick links (up next and grade widgets later) | CMS-SIS-01 | 03-01, 08-01 | `GET /students/me`; up next: M2-28 | Ready (rewire) |
| STU-02 | My programme `/app/programme` | Student | Programme, cohort, awarding body disclosure | CMS-SIS-01, HEF-03 | None: design system + 03-08 | `GET /students/me` | Ready (rewire) |
| STU-03 | Profile and settings `/app/profile` | Student | Profile, emergency contact, accessibility settings, own accommodations | CMS-SIS-01, NFR-06 | 03-08 | `GET /students/me`, `GET/PUT /me/emergency-contact`, `GET /students/me/accommodations`, `/me/privacy-requests*` (Privacy and my data, live-test batch 3) | Ready (rewire) |
| STU-04 | Academic history (tab of `/app/programme`) | Student | Programmes, courses, transfer credit | CMS-SIS-01, HEF-02 | None: design system + 03-04 | `GET /students/me/academic-history` | Ready |
| STU-05 | Enrolment `/app/enrolment` | Student | Registered courses, waitlist, overrides (read); add and drop | CMS-SIS-03 | 03-09 | Read: `GET /students/me/registration`. Drop and withdraw: `POST /students/me/course-enrollments/{id}/drop`, `/withdrawal` (task 29b). Add: no route lists the offerings open to the student | Done (read, drop, withdraw; add waits for the offerings list, live-test batch 2) |
| STU-06 | Holds `/app/holds` | Student | Holds and what clears them | CMS-SIS-03 | None: design system + 03-17 | `holds` in `GET /students/me/registration` | Ready (rewire) |
| STU-07 | ~~Requests `/app/requests`~~ (retired) | Student | Enrolment letters and tickets live under Help (STU-08); own transfers still to do | CMS-SIS-06, OPS-06, CMS-SVC-02 | 03-17 | `/students/me/enrolment-letters*`, `/me/tickets*` (on STU-08); `GET /students/me/transfers` | Retired 2026-12-26 (decision log): the later-phase sample page is removed |
| STU-08 | Help and support `/app/help` | Student | Help topics, ticket, accessibility request, complaint, report a concern | CMS-SVC-02, REG-04 | 03-12 | `/me/tickets*`, `/me/safeguarding-reports` (PR #147), `/students/me/enrolment-letters*` | Done (live-test batch 2: requests with replies and withdrawal, a complaint about the own centre to HQ, enrolment letters, a safeguarding concern) |
| STU-09 | Fees and payments `/app/fees` | Student | Invoices, balance, plan, payment history | CMS-FIN-01, CMS-FIN-02 | 03-05, 08-08 | No student read of own invoices, payments or plan | Wait: needs a backend task |
| STU-10 | Invoice and pay `/app/fees/[id]`, `/app/fees/return` | Student | Award disclosure, hosted checkout, result | CMS-FIN-02, HEF-03 | 03-05 | `POST /students/me/invoices/{id}/checkout-sessions`, `GET /students/me/checkout-sessions/{id}`; invoice read missing | Wait: needs a backend task |
| STU-11 | Timetable `/app/timetable` | Student | Calendar in local time, reminders, attendance | LMS-CLASS-05 | 03-16 | M2-28 | Wait: M2-28 |
| STU-12 | My courses `/app/courses`, course `/app/courses/[id]` | Student | Units, activities, materials | LMS-COURSE-01, LMS-COURSE-03 | None: design system + 04-03 | M2-16, M2-25 | Wait: M2-25 |
| STU-13 | Lesson player `/app/courses/[id]/lessons/[lessonId]` | Student | Media with captions and transcripts; resume, bookmarks, notes, offline reading, low bandwidth | LMS-COURSE-03, LMS-COURSE-05, LMS-CLASS-03, LMS-CLASS-06 | 03-02 | M2-25, M2-26, M2-27 | Wait: M2-25..27 |
| STU-14 | Package player (SCORM, cmi5) | Student | Plays imported course packages | LMS-COURSE-04 | None: design system + 03-02 | M2-33 | Wait: M2-33 |
| STU-15 | Live AI class `/live/[id]` | Student | Voice and text, slides, captions, whiteboard, question queue, reconnect | LMS-CLASS-01, LMS-CLASS-06, AI-TEACH-05 | 03-02, 08-05 | M2-30, M2-39 (cloud media M2-68 is on hold; local LiveKit works) | Wait: M2-30, M2-39 |
| STU-16 | Recordings and transcripts | Student | Search transcripts and chapters; consent rules | LMS-CLASS-02 | None: design system + 03-02 | M2-31 | Wait: M2-31 |
| STU-17 | Course discussion and study rooms `/app/courses/discussions` | Student | Forums, groups, report abuse | LMS-CLASS-04 | 03-14 | M2-29 | Wait: M2-29 |
| STU-18 | AI tutor `/app/tutor` | Student | Chat with citations, AI label, uncertainty, hand-off to a person | AI-TEACH-03, AI-TEACH-05, AI-TEACH-07, AI-TEACH-08, SEC-09 | 08-02 | M2-35, M2-38 | Wait: M2-35, M2-38 |
| STU-19 | Tutor memory | Student | See, correct and reset what the tutor remembers | AI-TEACH-06, TEN-03 | None: design system + 08-02 | M2-36 | Wait: M2-36 |
| STU-20 | Degree planner and AI adviser `/app/planner` (new) | Student | Remaining requirements, adviser explanation, referral | CMS-SVC-01, AI-TEACH-04 | 03-18 | M2-41 (adaptation M2-37) | Wait: M2-41 |
| STU-21 | Library `/app/courses/library` | Student | Search, licensed access, citations | CMS-SVC-03 | 03-10 | M2-62 | Wait: M2-62 |
| STU-22 | Surveys | Student | Confidential course and service surveys | OPS-11, CMS-SVC-05 | None: design system + 03-17 | M2-58 | Wait: M2-58 |
| STU-23 | Financial aid application | Student | Apply with restricted documents | CMS-FIN-04 | None: design system + 03-05 | M2-53 | Wait: M2-53 |
| STU-24 | Assignments and exams `/app/assignments` | Student | Due work, submissions, exam entry | LMS-EXAM-01, LMS-EXAM-03 | 03-03, 08-06 | None (Phase 3) | Hold: Phase 3 |
| STU-25 | Exam `/exam/[id]` | Student | Timed attempt, autosave, controlled resume, accommodations, identity-check notice | LMS-EXAM-01, LMS-EXAM-02, LMS-EXAM-04 | 03-06 | None (Phase 3) | Hold: Phase 3 |
| STU-26 | Grades and feedback `/app/grades` | Student | Released grades only, criterion feedback | AI-ASSESS-05, LMS-EXAM-06, CMS-SIS-04 | 03-04, 08-07 | None (Phase 3) | Hold: Phase 3 |
| STU-27 | Request a grade review | Student | Regrade or appeal | AI-ASSESS-09 | 03-07 | None (Phase 3) | Hold: Phase 3 |
| STU-28 | Practice lab `/app/courses/labs` | Student | Browser lab with an AI demonstrator | LMS-LAB-01, LMS-LAB-02, LMS-LAB-03 | 03-13 | None (Phase 5) | Hold: Phase 5 |
| STU-29 | Graduation and certificates | Student | Clearance, certificates, transcripts | CMS-SIS-05, CMS-AWARD-02 | 03-11 | None (Phase 5; transcripts Phase 3) | Hold: Phase 5 |
| STU-30 | Internships and careers | Student | Placements, careers, alumni directory opt-in | LMS-LAB-04, CMS-SVC-05, HEF-07 | 03-15 | None (Phase 5) | Hold: Phase 5 |
| STU-31 | My research project | Student | Proposal, ethics, supervisor, thesis, viva | CMS-SVC-04, HEF-05, HEF-06 | 03-19 | None (Phase 5) | Hold: Phase 5 |
| STU-32 | Search `/app/search` | Student | Finds own pages | — | None | None needed | Done |
| STU-33 | Mobile app | Student | Native app (the web app is responsive meanwhile) | SRS §2 (mobile clients) | 08-01..08 | None (Phase 5) | Hold: Phase 5 |

### 3.5 Teacher area (staff portal)

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| TCH-01 | Teacher home | `academic_reviewer`, `examiner`, `marker`, teaching roles (M2-12) | Today's classes, reviews to do | LMS-CLASS-05, AI-ASSESS-07 | 04-01, 08-03 | M2-28 (classes); reviews Phase 3 | Wait: M2-28 |
| TCH-02 | Course page `/staff/courses` | Teaching staff | Units, sessions, roster, attendance | LMS-COURSE-01, LMS-CLASS-05 | 04-03 | M2-16, M2-25, M2-28 | Wait: M2-16, M2-25, M2-28 |
| TCH-03 | Live class host view | Teaching staff | Moderate the question queue, watch the AI participant | LMS-CLASS-01 | None: design system + 03-02 | M2-30, M2-39 | Wait: M2-30, M2-39 |
| TCH-04 | Forum moderation | Teaching staff | Moderate posts and abuse reports | LMS-CLASS-04 | None: design system + 03-14 | M2-29 | Wait: M2-29 |
| TCH-05 | Review an AI mark `/staff/moderation`, `/staff/moderation/[id]` | `marker`, `examiner` | Confirm or change an AI mark with evidence | AI-ASSESS-05, AI-ASSESS-07, AI-ASSESS-08 | 04-02, 08-04 | None (Phase 3) | Hold: Phase 3 |
| TCH-06 | Grade appeal `/staff/appeals`, `/staff/appeals/[id]` | Independent reviewer | Review original evidence; decide | AI-ASSESS-09 | 04-04 | None (Phase 3) | Hold: Phase 3 |
| TCH-07 | Question bank | `examiner` | Items, variants, approval, embargo | AI-ASSESS-01, AI-ASSESS-02 | 04-05 | None (Phase 3) | Hold: Phase 3 |
| TCH-08 | Capstone and internship supervision | Supervisor | Milestones and contribution evidence | LMS-LAB-04 | None | None (Phase 5) | Hold: Phase 5 |

### 3.6 Registry and exam board (staff portal)

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| RGY-01 | Results release `/staff/release` | `registrar`, `academic_board` | Release moderated results | LMS-EXAM-06, AI-ASSESS-07 | 05-01 | None (Phase 3) | Hold: Phase 3 |
| RGY-02 | Awards and graduation `/staff/awards` | `registrar`, `academic_board` | Degree audit and the two authorizations | CMS-AWARD-01, CMS-SIS-05, HEF-04 | 05-02 | None (Phase 5) | Hold: Phase 5 |
| RGY-03 | Curriculum versions `/staff/curriculum` | `academic_board`, curriculum reviewer (M2-12) | Versions, outcome map, approvals, release, rollback | CMS-SIS-02, LMS-COURSE-01, LMS-COURSE-02 | 05-03 | M2-14, M2-23, M2-24 | Wait: M2-23, M2-24 |
| RGY-04 | Exam timetable | `registrar` | Exams by time zone with accommodations | LMS-EXAM-01 | 05-04 | None (Phase 3) | Hold: Phase 3 |
| RGY-05 | Academic quality | `academic_board` | AI marker calibration, integrity cases, results by centre | AI-ASSESS-06, LMS-EXAM-05, HEF-09, HEF-11 | 05-05 | None (Phase 3; operational metrics in M2-60) | Hold: Phase 3 |
| RGY-06 | Academic calendars and sessions | `registrar` (HQ) | Calendars, sessions, key dates | CMS-SIS-02, CMS-SIS-03 | None: design system + 05-04 | `/academic-calendars`, `/academic-calendars/{id}/sessions`, `/academic-sessions/{id}`, `PUT /academic-sessions/{id}/dates/{kind}` | Ready |
| RGY-07 | Course offerings and sections | `registrar` (HQ) | Offer courses per session; sections and seats | CMS-SIS-03 | None: design system + 05-03 | `/academic-sessions/{id}/course-offerings`, `PATCH /course-offerings/{id}`, `/course-offerings/{id}/sections`, `PATCH /sections/{id}` | Ready |
| RGY-08 | Student record `/staff/records/[id]` | `registrar` | Profile, academic history, accommodations (end, replace), holds | CMS-SIS-01, NFR-06 | 06-04 | `GET /students/{id}/academic-history`, `/students/{id}/accommodations` (+ `/end`, `/replace`), `GET /students/{id}/registration` | Ready (rewire) |
| RGY-09 | Registration management (tab of RGY-08) | `registrar` | Add, drop, withdraw, defer, override, waitlist, place and release holds | CMS-SIS-03 | 06-04 | `/students/{id}/course-enrollments*`, `/enrollment-overrides`, `/waitlist-entries*`, `/holds*` | Ready |
| RGY-10 | Student records list `/staff/records` | `registrar`, franchise staff | Find a student | CMS-SIS-01 | 06-04 (nearest) | No list or search route (stopgap: open a record by its student ID, decision log 2026-12-26) | Wait: needs a backend task |
| RGY-11 | Enrolment letters `/staff/letters` | `registrar` | Approve, reject, revoke letters | CMS-SIS-06 | None: design system + 05-01 | `/enrolment-letters*` | Done |
| RGY-12 | Transcripts and standing reports | `registrar` | Generate with approval | CMS-SIS-04, CMS-SIS-06 | None | None (Phase 3) | Hold: Phase 3 |
| RGY-13 | Transfers between franchises (HQ side) | `registrar` (HQ) | Start, approve or reject a transfer | OPS-06 | None: design system + 06-04 | `POST /transfers`, `.../{id}/approval`, `.../{id}/rejection`, `GET /students/{id}/transfers` | Ready |
| RGY-14 | Equivalence and transfer credit (move from `/staff/applications` to `/staff/equivalence`) | `equivalence_approver` | Decide credit-transfer requests | CMS-ADM-06, HEF-02 | None: design system + 06-01 | `/credit-transfer-requests*` | Done (route move in FE-1) |

### 3.7 Staff office (admissions, finance, website, people)

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| OFF-01 | Applications (staff home) `/staff/applications` | `admissions_officer` | Application queue with filters, open a case | CMS-ADM-02, CMS-ADM-03, CMS-ADM-04 | 06-01 | `GET /tenants/{t}/applications`, `.../{id}` | Ready |
| OFF-02 | Finance office `/staff/finance` | `finance_officer`, `finance_approver` | Today's finance work: refunds, invoices, reconciliation | CMS-FIN-01, CMS-FIN-03 | 06-02 | See HQ-28..31 | Ready |
| OFF-03 | Users and roles | `franchise_admin`, `hq_staff_admin` | Staff, invitations, role grants | SEC-02, OPS-05 | 06-03 | `/tenants/{t}/memberships*`, `/invitations*`, `/role-grants*` | Done (as HQ-19..22 and CEN-05) |
| OFF-04 | Website editor | `cms_editor`, `cms_publisher` | Draft, publish, roll back pages | CMS-AWARD-04, OPS-10 | 06-05 | Payload admin in `apps/cms` (M1-33); `apps/web` only links to it | Wait: M1-33 |
| OFF-05 | People and purchasing | HQ staff, `procurement_approver` (M2-12) | Staff records, workload, procurement requests and approvals | CMS-FIN-05 | 06-06 | M2-54, M2-55 | Wait: M2-54, M2-55 |
| OFF-06 | Financial aid review | `financial_aid_officer` (M2-12) | Assigned cases; a second officer decides | CMS-FIN-04 | None: design system + 06-02 | M2-53 | Wait: M2-53 |

### 3.8 Support, safeguarding, privacy and security

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| SUP-01 | Support desk `/staff/support` | `support_agent`, `hq_support_agent` | Queue, assign, reply, refer, hand over, close | CMS-SVC-02, OPS-09 | 07-12 (nearest) | `/tenants/{t}/support-tickets*` (`/assignment`, `/referral`, `/hand-over`, `/closure`, `/messages`) | Ready (rewire) |
| SUP-02 | Sensitive cases | `support_specialist` | Counselling and sensitive cases, assignment-only access | CMS-SVC-02 | None: design system + 07-12 | `/sensitive-cases*` | Ready |
| SUP-03 | Accessibility request to accommodation | `support_specialist` | Record, end or replace accommodations from a case | CMS-SVC-02, CMS-SIS-01, NFR-06 | None: design system + 06-04 | `/accessibility-cases/{ticketId}/accommodations*` | Ready |
| SUP-04 | Appointments and service-level timers | Centre support | Booking, timers, escalation to HQ | OPS-09 | 07-12 | None (Phase 4) | Hold: Phase 4 |
| SAF-01 | Report a concern (centre staff) `/franchise/quality/safeguarding` | Centre staff | Report form and receipt | REG-04, OPS-09 | None: design system + 07-12 | `POST /tenants/{t}/safeguarding-reports`, `GET .../{reportId}` (no list route) | Done (FE-5a) |
| SAF-02 | Designated officer queue (tab of `/hq/security`) | `safeguarding_officer` | Cases, notes, closure | REG-04, OPS-09 | 07-09 | `/safeguarding-cases*` | Done |
| SAF-03 | Case assignment (tab of `/hq/security`) | `safeguarding_lead` | Grant case access to an eligible officer | REG-04 | 07-09 | `/safeguarding-case-assignments*` | Done |
| SAF-04 | Designated officer and alternate | `safeguarding_lead` | See and set the designation | REG-04 | 07-09 | `GET /safeguarding-designations/current`, `POST /safeguarding-designations` | Ready |
| PRV-01 | Privacy requests (tab of `/hq/security`) | `privacy_officer` | Intake, identity, extend, reject, rectify, export, erasure, with approvals | SEC-08, TEN-06 | 07-09 | `/privacy-requests*` | Done |
| PRV-02 | Legal holds (tab of `/hq/security`) | `privacy_officer` | Place and release with a second person | SEC-08 | 07-09 | `/legal-holds*` | Done |
| PRV-03 | Retention rules | `privacy_officer` | Read retention periods | SEC-08 | 07-09 | `GET /retention-rules` | Ready |
| SCY-01 | Break-glass reviews (tab of `/hq/security`) | `security_auditor` | Review emergency access | TEN-05, SEC-07 | 07-09 | `/break-glass-reviews*` | Done |
| SCY-02 | Bulk export approvals (tab of `/hq/security`) | `security_auditor`, `privacy_officer` | Approve or reject large exports | TEN-05 | 07-09 | `/data-exports*` | Done |
| SCY-03 | Incident: affected tenants | `security_auditor` | Find tenants affected by an incident | TEN-07, SEC-12 | 07-09 | `GET /security/incidents/affected-tenants` | Ready |

### 3.9 Centre (franchise) portal

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| CEN-01 | Dashboard `/franchise` | `franchise_admin`, `centre_manager` | Territory, contract, funnel, learners, compliance, tickets | OPS-01 | 07-01 | `GET /franchises/{t}/dashboard`; fees and royalties widgets M2-49 | Done |
| CEN-02 | Leads and students `/franchise/leads` | `counsellor` | Capture with consent, progress, duplicate check, consent withdrawal | OPS-02 | 07-04 | `/tenants/{t}/leads*` | Done |
| CEN-03 | Daily lead limit (HQ console) | `franchise_director` | Set a franchise's daily lead cap | OPS-02 | None: design system + 07-04 | `GET/PUT /tenants/{t}/lead-daily-cap` | Ready for the HQ console, not the centre portal: HQ sets each franchise's limit (owner decision 2026-12-23), so both routes check `franchise.lifecycle.activate` (HQ `franchise_director`); a centre read would need a new catalog code (owner approval) |
| CEN-04 | Applications `/franchise/applications`, `/[id]` | `admissions_officer`, `counsellor` | Documents, eligibility checks, exception request, decisions, offers, conditions, waiver requests, reassign | OPS-03, CMS-ADM-03, CMS-ADM-04 | 06-01, 02-18 | `/tenants/{t}/applications/{id}/eligibility*`, `/decisions`, `/offers*`, `/documents/{d}/download` (`/reassign` is HQ-only) | Done (FE-5b) |
| CEN-05 | Staff `/franchise/staff` | `franchise_admin` | Invite, end membership, revoke invitation, set-up link | OPS-05 | 07-11 | `/tenants/{t}/memberships*`, `/invitations*` | Done (revoke invitation: FE-5a) |
| CEN-06 | Student transfers `/franchise/transfers` | `franchise_admin` | Accept, decline or comment on a transfer | OPS-06 | None: design system + 07-04 | `GET /tenants/{t}/transfers`, `.../{id}/acceptance`, `/decline`, `/comment` | Done (FE-5a) |
| CEN-07 | Support cases `/franchise/support` | `support_agent` | Tickets for this centre (shares SUP-01) | OPS-09, CMS-SVC-02 | 07-12 | `/tenants/{t}/support-tickets*` | Ready |
| CEN-08 | Compliance and contract `/franchise/quality` | `franchise_admin` | Contract summary, renewal items, audit findings | FMS-06, FMS-10, REG-05 | 07-06 | No franchise-side read of the agreement or renewal (the code `franchise.agreement.read` has no route); audits Phase 4 | Wait: needs a backend task |
| CEN-09 | Staff checks | `franchise_admin` | Record training and lawful background checks; expiry | OPS-05, FMS-07 | 07-11 | `GET/POST /tenants/{t}/staff-checks` | Done (FE-5a; certificate upload FE-5b) |
| CEN-10 | Centre and rooms `/franchise/centres` | `centre_manager` | Rooms, equipment, capacity, hours, bookings | OPS-04 | 07-10 | None (Phase 4) | Hold: Phase 4 |
| CEN-11 | Brand assets `/franchise/centres/brand-assets` | `franchise_admin` | Approved logos and templates | OPS-10 | 07-16 | None (Phase 4) | Hold: Phase 4 |
| CEN-12 | Exam sessions `/franchise/exams` | `invigilator`, `centre_manager` | Open a session, identity checks, incidents | HEF-08, LMS-EXAM-04 | 07-13 | None (Phase 3 and 4) | Hold: Phase 4 |
| CEN-13 | Fees and royalties `/franchise/settlements` | `finance_officer` | Statements, settlements, disputes | FINF-02, FINF-05 | 07-08 | M2-46, M2-49 | Wait: M2-46, M2-49 |
| CEN-14 | Finance reports for own students | `finance_officer`, `finance_approver` | The franchise view of the HQ book | CMS-FIN-06 | 06-02 | M2-8 | Wait: M2-8 |
| CEN-16 | Fees and invoices `/franchise/finance` | `finance_officer`, `finance_approver` | The franchise's own-book invoices (local fees), read only; menu's second section (not in the 07 menu design) | CMS-FIN-01 | None: design system + 06-02 | `GET /tenants/{t}/invoices` | Done (live-test fix 2026-12-26; royalties stay CEN-13, reports CEN-14) |
| CEN-15 | Quality dashboard (centre) | `franchise_admin` | Own metrics with small-cohort suppression | OPS-11 | 07-06 | M2-57, M2-60 | Wait: M2-60 |

### 3.10 HQ console

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| HQ-01 | Network overview `/hq` | `franchise_director`, `hq_network_admin` | Network figures, franchises that need action | OPS-01, FMS-08, OPS-11 | 07-02 | No network summary route; metrics M2-57, M2-60 | Wait: needs a backend task |
| HQ-02 | Territories `/hq/territories` | `hq_network_admin` | Region and country tree; add a node | FMS-01 | 07-14 | `GET /tenants?parentId=`, `GET /tenants/{id}`, `POST /tenants` | Ready (rewire) |
| HQ-03 | Franchise applications `/hq/applications`, `/[id]` | `franchise_director`, `due_diligence_reviewer` | Review, due-diligence checks, approve or reject, evidence | FMS-05 | 07-07 | `/franchise-applications*` | Done |
| HQ-04 | Agreement `/hq/contracts/[id]` | `franchise_director` | Versions, franchise type, territory rights, signed evidence, approve, withdraw | FMS-02, FMS-03, FMS-06 | 07-15 (nearest) | `/tenants/{t}/franchise-agreement*` | Done |
| HQ-05 | Franchises list `/hq/contracts` | `franchise_director` | Every franchise with its state; open its agreement | FMS-06, FMS-08 | 07-15 | `GET /tenants?parentId=` (has `status`) | Ready (rewire) |
| HQ-06 | Onboarding checklist | `hq_network_admin` | Tasks, domains (add, verify, revoke), staff checks | FMS-07, OPS-05 | 07-15 | `GET /tenants/{t}/onboarding`, `POST .../tasks/{code}`, `.../domains*`, `/tenants/{t}/staff-checks` | Ready |
| HQ-07 | Teach-out plan | `hq_network_admin`, approver | Upload the plan, approve it | HEF-12, REG-06 | 07-15 | `/tenants/{t}/onboarding/teach-out-plans*` | Done (upload control in FE-1) |
| HQ-08 | Teach-out funding checks | `hq_finance_officer` | Funding review and check decisions | HEF-12, REG-06 | 07-15 | `GET .../onboarding/funding-review`, `.../funding-checks*` | Ready |
| HQ-09 | Activation and lifecycle actions | `franchise_director` (two people) | Contract, start onboarding, activate, suspend and review, reinstate, terminate, expire, exit | FMS-08, FMS-09 | 07-15 | `/franchises/{t}/activation-readiness`, `/contract`, `/start-onboarding`, `/activate*`, `/suspend*`, `/reinstate*`, `/terminate*`, `/expire*`, `/exit*` | Done |
| HQ-10 | Pending lifecycle changes | Second HQ approver | Changes waiting for a second person, with `mayApprove` | FMS-08 | 07-15 | `GET /franchise-lifecycle-changes?status=pending` (PR #145) | Wait: PR #145 |
| HQ-11 | Renewal, exit and offboarding `/hq/contracts/renewals` | `franchise_director`, offboarding reviewer | Reminders, remediation, exit case, move students, offboarding checklist and export, independent review | FMS-10, TEN-09, REG-06, HEF-12 | None: design system + 07-15 | `/franchises/{t}/renewal*`, `/exit-case*`, `/tenants/{t}/offboarding*`, `/offboarding-exports*` | Done (follow-ups in FE-1) |
| HQ-12 | One franchise's dashboard (HQ view) | `franchise_director` | CEN-01 for any franchise | OPS-01 | 07-01 | `GET /franchises/{t}/dashboard` (confirm HQ access with the lead) | Ready |
| HQ-13 | Country launches `/hq/authorizations` | `franchise_director`, legal | Country and programme authorization matrix and sign-offs | REG-01, REG-02, HEF-01 | 07-05 | Reviewed reference-data files only; no read route | Hold: Phase 3 |
| HQ-14 | Royalty settlements `/hq/settlements` | `settlement_preparer`, `settlement_approver` (M2-12) | Settlements with dual approval | FINF-02, FINF-05 | 07-08 | M2-46 | Wait: M2-46 |
| HQ-15 | Brand and claims `/hq/brand` | HQ marketing | Approve public claims and assets | OPS-10 | 07-16 | None (Phase 4) | Hold: Phase 4 |
| HQ-16 | Quality and audits `/hq/quality` | `quality_reviewer` (M2-12) | Dashboards, corrective actions, review cases; audits | OPS-11, HEF-11, REG-05 | None: design system + 05-05 | M2-59, M2-60, M2-61 (audits Phase 4) | Wait: M2-59..61 |
| HQ-17 | AI agent page | `ai_governance_lead`, `academic_reviewer` | Version, configuration, approval, kill switch, model card, monitoring | AI-TEACH-01, SEC-10, SRS §18 | 07-03 | M2-18, M2-19, M2-44, M2-45 | Wait: M2-18, M2-19 |
| HQ-18 | Security and privacy `/hq/security` | `privacy_officer`, `security_auditor`, safeguarding roles | Container page for SAF, PRV and SCY tabs | SEC-07, SEC-08 | 07-09 | See section 3.8 | Done |
| HQ-19 | Staff `/hq/people/staff` | `hq_staff_admin` | Memberships list, end a membership | OPS-05 | 06-03 | `/tenants/{t}/memberships*` | Done |
| HQ-20 | Staff and grant actions | `hq_staff_admin` | Create staff person, set-up link, offboard, sign out, request and revoke a role grant | OPS-05, SEC-01, SEC-02 | 06-03 | `POST /tenants/{t}/staff`, `.../memberships/{id}/setup-link`, `.../persons/{id}/offboarding`, `.../persons/{id}/sign-out`, `POST .../role-grants`, `.../{id}/revoke` | Ready |
| HQ-21 | Role grants `/hq/people/grants` | `hq_staff_admin`, second approver | Approve or reject grants | SEC-02, TEN-05 | 06-03 | `/tenants/{t}/role-grants*` | Done |
| HQ-22 | Privileged removals `/hq/people/removals` | `hq_staff_admin`, `privacy_officer` or `security_auditor` | Two-person removal | SEC-02 | 06-03 | `/privileged-removals*` | Done |
| HQ-23 | Admissions `/hq/admissions` | `admissions_officer` (HQ) | Decision appeals, condition waivers, identity confirmation | CMS-ADM-02, CMS-ADM-04 | 06-01 | `/decision-appeals*`, `/condition-waivers*`, `POST /applications/{id}/identity-confirmations` | Ready |
| HQ-24 | Eligibility exceptions `/hq/admissions/exceptions` | Exception officer | Decide exceptions | CMS-ADM-03, OPS-03 | 06-01 | `GET /eligibility-exceptions`, `POST /applications/{id}/eligibility/exception-decision` | Done (FE-6a) |
| HQ-24b | Identity checks `/hq/admissions/identity` | `admissions_officer` | Record how an applicant's identity was checked (video call, in person) | CMS-ADM-03, Decisions 51 | None: design system | `GET /applications/{id}/eligibility`, `POST /applications/{id}/identity-confirmations` | Done (live-test batch 3); a queue of applications waiting for a check needs a backend read (5.2) |
| HQ-25 | Duplicate persons `/hq/admissions/duplicates` | Duplicate reviewer | Keep separate, link with a second approver, link releases | CMS-ADM-05, OPS-02 | 06-01 | `/duplicate-persons*` (no tenant in the path) | Partly done (FE-6a: keep separate, propose, approve, reject, withdraw; FE-6b: link releases and reopen) |
| HQ-26 | Lead disputes | `admissions_officer` (HQ) | Decide disputed leads | OPS-02 | 07-04 | `/lead-disputes*` | Ready |
| HQ-27 | Programmes and intakes `/hq/catalog` | Catalog manager | Catalog entries, review, publish, withdraw; intakes | CMS-ADM-01, REG-02, HEF-01 | None: design system + 05-03 | `/tenants/{t}/catalog-entries*`, `/catalog-review`, `/catalog-intakes`, `/intakes*` | Ready (rewire intakes) |
| HQ-28 | Finance `/hq/finance` | `hq_finance_officer`, `hq_finance_approver` | Ledger, invoices, credit notes, scholarships and waivers, reports and exports | CMS-FIN-01, CMS-FIN-03, CMS-FIN-06 | 06-02 | `/tenants/{t}/ledger/*`, `/invoices*`, `/credit-notes*`, `/student-awards*`, `/finance-reports/{code}`, `/finance-report-exports*` | Ready |
| HQ-29 | Fee schedules `/hq/finance/fees` | HQ finance (two people) | Versions; submit, approve, reject | CMS-FIN-01 | 06-02 | `/tenants/{t}/fee-schedules*`, `/fee-schedule-versions*` | Ready (rewire) |
| HQ-30 | Reconciliation `/hq/finance/reconciliation` | HQ finance (two people) | Statement upload, openings, runs, items, adjustments, voids, close | CMS-FIN-03 | 06-02 | `/tenants/{t}/provider-statement-files*`, `/provider-statements*`, `/reconciliation-*`, `/statement-voids/*` | Ready (rewire) |
| HQ-31 | Refunds and refund rules | Finance officer and approver (two people) | Request, decide, send; rule versions | CMS-FIN-03, REG-06 | 06-02 | `/tenants/{t}/payments/{id}/refunds`, `/tenants/{t}/refunds*`, `/refund-rules/{t}/versions`, `/refund-rule-versions/*` | Ready |
| HQ-32 | Franchise fees, invoices, payouts, statements, disputes, arrears | HQ and franchise finance | Franchise money | FINF-01..07 | 07-08 | M2-20..22, M2-46..50 | Wait: M2-20..22, M2-46..50 |
| HQ-33 | Consolidated and statutory reports | HQ finance | Reports and tax exports | FINF-06, CMS-FIN-06 | 06-02 | M2-51, M2-52 | Wait: M2-51, M2-52 |
| HQ-34 | Course authoring and release | Course author, curriculum reviewer (M2-12) | Drafts, peer review, release, rollback, package import and export, licences | LMS-COURSE-02, LMS-COURSE-04, LMS-COURSE-06 | 05-03 | M2-15, M2-23, M2-24, M2-32 | Wait: M2-23, M2-24 |
| HQ-35 | AI lesson review | `academic_reviewer` | Review AI lesson drafts against outcomes | AI-TEACH-02 | 04-02 (nearest) | M2-40 | Wait: M2-40 |
| HQ-36 | AI incidents, evaluation and monitoring | `ai_governance_lead` | Incident reports, red-team results, cost quotas, traces | SRS §18, SEC-09 | 07-03 | M2-43, M2-44, M2-45 | Wait: M2-43..45 |
| HQ-37 | Notification delivery status | HQ support | Delivery status and retries | CMS-AWARD-05 | None | No route | Wait: needs a backend task |
| HQ-38 | Regional and master franchise users | Regional staff | HQ portal filtered by subtree | FMS-01, TEN-01 | 07-02 | None (Phase 3) | Hold: Phase 3 |
| HQ-39 | Partner agreements | HQ academic | Validation, articulation, joint-degree agreements | HEF-03 | None | None (Phase 3) | Hold: Phase 3 |
| HQ-40 | Academic mobility | `registrar` | Visiting and exchange students, credit recognition | HEF-13 | None | None (Phase 3) | Hold: Phase 3 |
| HQ-41 | Examination centres | HQ academic | Authorize centres and invigilators per programme | HEF-08 | 07-13 | None (Phase 4) | Hold: Phase 4 |
| HQ-42 | Regulatory reporting | HQ compliance | Jurisdiction reports with authorized submission | HEF-15 | None | None (Phase 4) | Hold: Phase 4 |

### 3.11 Platform administration

| ID | Screen (route) | Who | What it does | SRS | Design | Backend | Status |
|---|---|---|---|---|---|---|---|
| ADM-01 | Platform operations | `platform_admin` | Health, jobs, environments; never academic records | SRS §1 (platform administrator) | None | Cloud tooling (AWS work) | Hold: AWS |

## 4. Work packages in build order

Screens marked Done need no package. Each package lists its screens and a done-when checklist. Every package also has these items, not repeated below: matches its design pages; real routes and contract types only; the mock server answers the same routes; permission-gated; two-person rules hold; axe checks added; files and functions within the size limits; the five commands of section 1 pass; latest `main` merged; reviewed by the lead agent.

### 4.1 Finish PR #130

**FE-1: PR #130 follow-ups.** Screens: HQ-10, PUB-09, HQ-07, HQ-11, RGY-14.

- [ ] HQ-10: the lifecycle section lists pending changes from `GET /v1/franchise-lifecycle-changes?status=pending` (PR #145) and shows Approve and Reject only when `mayApprove` is true; nothing kept in `sessionStorage`.
- [ ] Upload and pick controls replace typed file IDs: the teach-out plan, the franchise application documents, the remediation evidence (upload through `POST /v1/tenants/{t}/files` or `/v1/me/files`, then `/complete`), and the export recipient (picked from the memberships list).
- [ ] The person chooses the remediation due date and owner and the "do not renew" reason; no fixed values remain.
- [ ] `RemediationItemRow` uses a `<div>` around `CheckRow`, so no `<li>` sits inside an `<li>`.
- [ ] The equivalence queue moves to `/staff/equivalence`; `/staff/applications` is free for OFF-01.

### 4.2 Ready now (backend on `main`)

**FE-2: Public and sign-in additions.** Screens: PUB-04, PUB-11, AUTH-04.

- [ ] "How learning works" follows 02-09 and 02-10, with the AI label and no invented claims.
- [ ] `/verify` checks an enrolment letter code through `POST /v1/enrolment-letter-verifications` and shows only what the response gives; the certificate check stays "coming later".
- [ ] An invited person accepts the invitation after sign-in (`POST /v1/invitations/accept`), with clear expired or used states.

**FE-3: Applicant journey on real routes.** Screens: APP-02, APP-03, APP-05, APP-06, AUTH-06.

- [ ] Known mismatches fixed: `/me/applications/{id}/consent` → `.../privacy-notice`; `.../documents/{d}/complete` → `POST /v1/me/files/{fileId}/complete`; `.../documents/{d}/remove` → `DELETE .../documents/{documentId}`; `/me/applications/{id}/offer` → `.../offers`; `/me/offers/{id}/accept|decline` → `POST /v1/me/applications/{id}/offers/{offerId}/response`.
- [ ] Documents use a real upload control (`POST /v1/me/files`, upload, `/complete`), with type and size errors shown.
- [ ] Applicant tickets, the safeguarding report and the privacy-request page work end to end on the local API.

**FE-4: Student portal on real routes (pilot parts).** Screens: STU-01..08.

- [ ] Every `TODO(M1-44)` placeholder in `src/lib/api.ts` is replaced, except the invoice and payment reads (FE-12): `/students/me/record` and `/program-enrollments` → `GET /v1/students/me`; `/students/me/emergency-contact` → `GET/PUT /v1/me/emergency-contact`; `/students/me/course-enrollments` and `/holds` → `GET /v1/students/me/registration`.
- [ ] Academic history and own accommodations are shown read-only.
- [ ] The enrolment page is read-only; add and drop show "Ask the registry" until a student route exists (section 5.2).
- [ ] Help, tickets and the safeguarding report use `/v1/me/tickets` and `/v1/me/safeguarding-reports` (students after PR #147 merges).
- [ ] The later-phase widgets on the home page stay behind `showLaterPhaseData()`.

**FE-5: Centre portal admissions and operations.** Screens: CEN-03, CEN-04, CEN-05 (revoke invitation), CEN-06, CEN-09, SAF-01. Split (2026-12-25): **FE-5a** CEN-05 revoke, CEN-06, CEN-09, SAF-01; **FE-5b** CEN-04 (the application detail commands) and the staff-check evidence upload; CEN-03 moves to the HQ console (its routes need an HQ code).

- [x] The application detail page uses the real commands: eligibility checks and evaluate, exception request, decisions, offers with conditions, condition decisions, waiver requests, offer withdrawal. The proposal types in `src/features/franchise/model.ts` are replaced by `@ivu/contracts` types. Reassign is an HQ route (`admissions.lead_dispute.decide`), so it is not in the centre portal. (FE-5b)
- [x] Transfers use `/v1/tenants/{t}/transfers` (not the mock `franchise/transfers`). (FE-5a)
- [x] The safeguarding form posts to `/v1/tenants/{t}/safeguarding-reports` and shows the receipt; there is no list (no list route). (FE-5a)
- [ ] The daily lead limit and staff checks are editable only by holders of the right codes. (Staff checks: FE-5a, `core.membership.manage`; the daily lead limit: HQ console, see CEN-03.)

**FE-6: HQ admissions, catalog and academic structure.** Screens: OFF-01, HQ-23..27, RGY-06, RGY-07. Split (2026-12-25): **FE-6a** HQ-24 and HQ-25 on their real routes; **FE-6b** HQ-25 link releases and reopen, HQ-27 intakes (needs a program-version list route for the add-intake form), RGY-06, RGY-07, HQ-23, HQ-26 and OFF-01.

- [ ] Known mismatches fixed (exceptions and duplicates done in FE-6a; intakes in FE-6b): `/tenants/{t}/eligibility-exceptions` → `GET /v1/eligibility-exceptions` and `POST /v1/applications/{id}/eligibility/exception-decision`; `/tenants/{t}/duplicate-persons` → `/v1/duplicate-persons`; `/tenants/{t}/intakes` and `/intakes/form` → `/v1/intakes`.
- [ ] Decision appeals, condition waivers and lead disputes are decided by a person other than the one who raised them.
- [ ] Calendars, sessions, key dates, offerings and sections are managed by the HQ registrar.

**FE-7: Registry student record and transfers.** Screens: RGY-08, RGY-09, RGY-13.

- [x] `/students/{id}/record` (`TODO(M1-67)`) is replaced by academic history, accommodations and registration reads.
- [ ] Add, drop, withdraw, defer, override, waitlist and holds work with the reasons the contracts allow.
- [ ] The record page is opened from places that carry a student id (letters, transfers, applications) until a search route exists (RGY-10).

**FE-8: Finance office.** Screens: OFF-02, HQ-28..31.

- [ ] Known mismatches fixed: the mock `/fee-schedule-versions` list, `/reconciliation/queue`, `/reconciliation/lines/*` and `/finance/refunds/{id}/detail` are replaced by the real fee-schedule, reconciliation and refund routes.
- [ ] Money is shown from minor units with its currency code; never a floating-point sum in the browser.
- [ ] Refunds, credit notes, fee versions, reconciliation openings, adjustments and statement voids each need a second person.
- [ ] Report exports follow the export controls (package, time-limited link).

**FE-9: Support desk, sensitive cases and accommodations.** Screens: SUP-01..03, CEN-07.

- [ ] The mock `support/tickets` resource is replaced by `/v1/tenants/{t}/support-tickets`.
- [ ] Sensitive cases appear only to assigned specialists; no sensitive text in list rows.
- [ ] An accessibility case can record, end and replace an accommodation.

**FE-10: HQ network, people and security completion.** Screens: HQ-02, HQ-05, HQ-06, HQ-08, HQ-12, HQ-20, SAF-04, PRV-03, SCY-03.

- [ ] Territories and the franchises list read `GET /v1/tenants?parentId=` (not the mock `/territories` or `hq/contracts`); adding a region or country uses `POST /v1/tenants`.
- [ ] Onboarding tasks, domains and teach-out funding checks are on the agreement page.
- [ ] HQ staff admins can create a staff person, send a set-up link, offboard, force sign-out, and request or revoke a role grant.
- [ ] The safeguarding designation, retention rules and affected-tenants query are on `/hq/security`, each behind its own code.

### 4.3 Waiting for backend

**FE-11: Public website content.** Waits for M1-33. Screens: PUB-05, PUB-06, PUB-07, PUB-08 content, OFF-04 (link to the Payload admin).

- [ ] News and policies come from Payload, published pages only; the enquiry form posts to `POST /v1/inquiries` with consent and the CAPTCHA the task adds.

**FE-12: Student fees and payments.** Waits for a new backend task (section 5.2, item 1). Screens: STU-09, STU-10.

- [ ] Invoices, balance, plan and history read the new student routes; payment uses the existing checkout routes; the award disclosure is shown before payment (HEF-03).

**FE-13: Classroom and course player** (this is M2-74). Waits for M2-16, M2-25..31, M2-33. Screens: STU-11..17, TCH-01..04.

- [ ] Content, players, progress and notes, calendars, forums and study rooms, the live class with the question queue and low-bandwidth mode, recordings.

**FE-14: AI tutor and adviser** (M2-75). Waits for M2-35..38, M2-41. Screens: STU-18..20.

- [ ] Citations, AI label, uncertainty, escalation to a person, memory view and reset, planner and adviser; a safe text fallback when AI is not available (01-07).

**FE-15: Authoring and AI governance** (M2-76). Waits for M2-18, M2-19, M2-23, M2-24, M2-32, M2-40, M2-43..45. Screens: RGY-03, HQ-17, HQ-34..36.

- [ ] An author never reviews their own version; publication of an unapproved revision is refused; the kill switch needs its own code.

**FE-16: Franchise finance** (M2-77). Waits for M2-8, M2-20..22, M2-46..52. Screens: HQ-14, HQ-32, HQ-33, CEN-13, CEN-14.

- [ ] A settlement preparer never approves; payout account changes need two people; arrears never block existing students' records or learning (FINF-07).

**FE-17: Quality, surveys, library, financial aid and staff records** (M2-78). Waits for M2-42, M2-53..55, M2-57..62. Screens: STU-21..23, OFF-05, OFF-06, HQ-16, CEN-15, and the AI evidence summary inside CEN-04 (M2-42, labelled as AI).

- [ ] Small cohorts are suppressed in shared reports; survey answers never show identity.

**FE-18: Screens that need a backend task not yet planned.** Screens: STU-05 (add: the offerings list), RGY-10, CEN-08, HQ-01, HQ-37. Start each one only after the owner plans its backend task (section 5.2).

### 4.4 On hold

**FE-19: Assessment, exams, records and scale-out** (Phase 3; no milestone yet). Screens: STU-24..27, TCH-05..07, RGY-01, RGY-04, RGY-05, RGY-12, PUB-14, HQ-13, HQ-38..40. Today these stay as sample pages.

**FE-20: Operations and quality assurance** (Phase 4). Screens: PUB-10, SUP-04, CEN-10..12, HQ-15, HQ-41, HQ-42.

**FE-21: Credentials and growth** (Phase 5). Screens: PUB-12, STU-28..31, STU-33, TCH-08, RGY-02.

**FE-22: Platform administration** (AWS on hold). Screen: ADM-01. No SRS screen is required; revisit with the AWS work.

## 5. Coverage check

### 5.1 Every SRS area mapped to packages

"Done" means covered by finished screens. Requirements with no screen (for example SEC-03, SEC-04, SEC-06, SEC-13, TEN-02, TEN-08, the NFR targets other than NFR-06 and NFR-09) are backend or operations work and need no screen.

| SRS section | Covered by |
|---|---|
| §1 Purpose and stakeholders (every role has a portal) | Done (portals and menus), FE-22 |
| §2 Architecture: public website, student portal, AI classroom, staff portal, mobile | Done, FE-13, FE-21 (mobile app) |
| §3 Admissions and recruitment (CMS-ADM-01..06) | Done, FE-3, FE-5, FE-6, FE-17 (CMS-ADM-03 AI summary) |
| §4 Student information (CMS-SIS-01..06) | Done (letters), FE-4, FE-7, FE-6 (SIS-02, SIS-03), FE-18 (search, self add/drop), FE-19 (SIS-04, SIS-06 transcripts), FE-21 (SIS-05) |
| §5 Finance (CMS-FIN-01..06) | FE-8, FE-12, FE-16, FE-17 (FIN-04, FIN-05) |
| §6 Curriculum and content (LMS-COURSE-01..06) | FE-13, FE-15 (QTI in FE-19) |
| §7 Online classroom (LMS-CLASS-01..06) | FE-13 |
| §8 AI professors and tutoring (AI-TEACH-01..08) | FE-13, FE-14, FE-15 |
| §9 AI assessment (AI-ASSESS-01..09) | FE-19 |
| §10 Examinations and integrity (LMS-EXAM-01..06) | FE-19, FE-20 (exam sessions) |
| §11 Virtual labs (LMS-LAB-01..04) | FE-21 |
| §12 Services, library, research (CMS-SVC-01..05) | FE-3, FE-4, FE-9 (SVC-02), FE-14 (SVC-01), FE-17 (SVC-03, surveys), FE-21 (SVC-04, SVC-05) |
| §13 Graduation, credentials, website, notifications (CMS-AWARD-01..05) | Done (notifications), FE-2, FE-11 (AWARD-04), FE-18 (delivery status), FE-21 (AWARD-01..03) |
| §14 Security and privacy (SEC-01..13) | Done (sign-in, security and privacy tabs), FE-3 (own privacy requests), FE-10 |
| §16 Data model | No screen |
| §17 Non-functional (NFR-06, NFR-09) | Section 1 rule 8 for every package; FE-19 (locales) |
| §18 AI governance | FE-14, FE-15 |
| §19 Interfaces (LTI, OneRoster, xAPI, Open Badges) | No screen; see 5.2 |
| §20 Verification | The axe checks in every package |
| §22 Franchise model (FMS-01..10) | Done, FE-1, FE-10, FE-11 (FMS-04), FE-18 (CEN-08), FE-20 (centre directory) |
| §23 Franchise operations (OPS-01..11) | Done, FE-5, FE-6, FE-9, FE-17, FE-18 (HQ-01), FE-20 (OPS-04, OPS-09 timers, OPS-10) |
| §24 Franchise finance (FINF-01..07) | FE-16 |
| §25 Multi-tenant security (TEN-01..09) | Done, FE-1, FE-10 |
| §26 International compliance (REG-01..06) | Done (REG-06 teach-out and exit), FE-5 and FE-9 (REG-04), FE-19 (REG-01/02 more countries, REG-03), FE-20 (REG-05) |
| §29 Higher-education franchise (HEF-01..15) | Done (HEF-01, HEF-03 disclosure, HEF-12), FE-4 (HEF-02), FE-17 (HEF-11), FE-19 (HEF-03 partners, HEF-09, HEF-13), FE-20 (HEF-08, HEF-15), FE-21 (HEF-05..07, HEF-10) |

### 5.2 Needs a backend task (no task exists yet)

The owner can plan these. Items 1 to 7 block screens the pilot or Milestone 2 could otherwise ship.

1. **Student's own invoices, payment history and payment plan** (CMS-FIN-01, CMS-FIN-02): only checkout routes exist; the invoice routes need the finance read code. Blocks STU-09 and STU-10.
2. **The list of offerings open to the student, for a self-service add** (CMS-SIS-03): drop and withdraw have student routes since task 29b; the offerings list still needs `sis.record.manage` on HQ. Design 03-09 shows the student enrolling. Blocks the add part of STU-05.
3. **Staff student search or list** (CMS-SIS-01) in the registrar's and franchise staff's scope. Blocks RGY-10.
4. **HQ network summary** (OPS-01, FMS-08): one read for the network overview. M2-57 and M2-60 may cover the metrics; confirm. Blocks HQ-01.
5. **Franchise-side read of its own agreement and renewal items** (FMS-06, FMS-10): `franchise_admin` holds `franchise.agreement.read`, but no route uses it. Blocks CEN-08.
6. **Notification delivery status for staff** (CMS-AWARD-05 "delivery status"). Blocks HQ-37.
7. **Read route for the country and programme authorization matrix** (REG-01, REG-02, HEF-01): it lives only in reviewed reference-data files. Needed before HQ-13 can show real data.
8. **Phase 3, 4 and 5 scope with no milestone yet:** AI-ASSESS-01..09; LMS-EXAM-01..06; CMS-SIS-04, CMS-SIS-05, CMS-SIS-06 (transcripts and standing reports); CMS-AWARD-01..03; LMS-COURSE-04 (QTI); LMS-LAB-01..04; CMS-SVC-04, CMS-SVC-05; HEF-03 (partner agreements), HEF-05..08, HEF-09, HEF-10, HEF-13, HEF-15; OPS-04, OPS-09 (appointments and timers), OPS-10; REG-03, REG-05; FMS-04 (centre directory); master franchise hierarchy (FMS-01 subtree users); the mobile app.
9. **SRS §19 interfaces with no task:** LTI 1.3, OneRoster, xAPI beyond the cmi5 subset (M2-33), Open Badges. No screens, but a later milestone should place them.
10. **Optional items not planned:** SMS notifications (CMS-AWARD-05, optional) and speech or avatar tutoring (AI-TEACH-05, optional; Milestone 2 is text first).
11. **HQ queue of applications waiting for an identity check** (CMS-ADM-03, Decisions 51): one read listing the applications whose offer is blocked by `identity_not_confirmed`, in the admissions officer's scope. Until then HQ-24b opens an application by the reference the counsellor passes on.

### 5.3 Screen count

| Status | Screens |
|---|---|
| Done | 37 |
| Ready | 50 |
| Wait | 42 (6 of them need a backend task; 1 waits for PR #145) |
| Hold | 33 |
| **Total** | **162** |

Count rules: a screen marked "Done (follow-up in FE-1)" counts as Done; "Ready (read only; ...)" counts as Ready. Update the table when a package merges.
