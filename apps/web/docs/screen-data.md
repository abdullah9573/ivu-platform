# Screen data needed by the web app

What each screen needs from the API, in priority order. Field names and paths are **proposals**
taken from the current mock data. The backend owns the Zod schemas in `packages/contracts`.

## Conventions assumed (please confirm)

| Topic   | Assumption                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------- |
| Money   | `amountMinor`, `feeMinor` and similar are decimal strings of whole minor units, with `currency` (ISO 4217).   |
| Time    | ISO 8601 in UTC. The browser converts to the user's time zone.                                                |
| Lists   | Keyset pagination: `{ items, nextCursor }`. Which filters can the server apply?                               |
| Writes  | An `Idempotency-Key` header on every POST and PATCH.                                                          |
| Scope   | A record outside the caller's access answers 404.                                                             |
| Actions | Each row carries `allowedActions`. The UI shows only those. Each action is its own `POST` command.            |
| Creates | The body holds only what the person typed. The server sets status, times and who acted.                       |
| Links   | Every `href` is a path of the web app that starts with one `/`. The web app ignores anything else.            |
| CORS    | The browser calls the API directly: exact origins, `Authorization` and `Idempotency-Key` headers, no cookies. |

## Priority 0: needed by every signed-in screen

| Endpoint (proposed)     | Fields                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /v1/me` (built)    | `personId, displayName, memberships[], access[] { tenantId, appliesTo, object, permissions[] }` |
| `GET /v1/notifications` | `id, title, text, at, unread, href`                                                             |

A permission counts only in the tenant that granted it. The web app keeps each tenant's data in its
own cache and offers a switcher when a person has more than one tenant in a portal. It builds the
menus from `access` (`meFromResponse` in `src/features/auth/identity.ts`): the codes of every place
of one tenant count for that tenant, and unknown codes are dropped. `GET /v1/me` has no tenant name
or type, so the web app reads `GET /v1/tenants/{id}` where the person may (`core.tenant.read`) and
otherwise shows "Your organisation" and places the tenant by its codes alone (see Open points).

## Priority 1: public site and applicant

| Screen             | Endpoint (proposed)                                | Fields                                                                                                                        |
| ------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Programmes         | `GET /v1/public/catalog?limit&cursor&country&level&subject&mode&q` (tasks 22 and 22b, no sign-in); `GET /v1/public/catalog/filters` | `PublicCatalogPage` of `@ivu/contracts`: keyset pages of at most 20, `nextCursor`; filters applied by the API before paging (comma lists, any value matches; every `q` word starts a word of the name); `PublicCatalogFilters`: the markets and subjects with a shown programme |
| Programme detail   | `GET /v1/public/catalog/{entryId}` (task 22, no sign-in) | `PublicCatalogEntryDetail`: the entry plus `entryCriteria[], outcomes[], courses[], deadlines[]`; `recognition` word for word or null |
| Enquiry            | `POST /v1/inquiries` (task 33, public; proposed shape in `src/features/public/inquiry.ts`) | sends `catalogEntryId, givenName, familyName, email, phone?, message, consentGiven`; answers `reference` |
| Register           | `POST /v1/registrations` (task 2 contract)          | sends `givenName, familyName` only; the email comes from the verified token; no Idempotency-Key                               |
| Your applications  | `GET /v1/me/applications` (applicant)              | `Application[]` (`features/applicant/contracts.ts`): `catalogEntryId`, status, history, decision reason, appeal with outcome reason, `allowedActions`; another person's: 404          |
| Apply: draft       | `POST /v1/me/applications`, `PATCH /v1/me/applications/{id}` | sends `catalogEntryId` (proposal for task 24, `TODO(M1-24)`), then `formAnswers, rowVersion` (self-scope fields only; 409 on an old version)                  |
| Apply: documents   | `POST /v1/me/applications/{id}/documents`, `.../{docId}/complete`, `.../{docId}/remove` | task 6 shape: `kind, fileName, contentType, sizeBytes, sha256` → document and presigned POST; scan state on the document |
| Apply: consent     | `GET` and `POST /v1/me/applications/{id}/consent`  | the notice version; sends `noticeVersionId`                                                                                   |
| Apply: submit      | `POST /v1/me/applications/{id}/submit`             | 422 `admissions.application_incomplete` with `errors[]`, or a refusal code (country, programme, franchise, under 18)          |
| Offer              | `GET /v1/me/applications/{id}/offer`               | `kind, status, expiresAt, conditions[], allowedActions` (accept, decline)                                                     |
| Offer reply        | `POST /v1/me/offers/{id}/accept` or `/decline`     | idempotent; no waitlist reply (only staff waitlist)                                                                           |
| Appeal             | `POST /v1/me/applications/{id}/appeals`            | sends `grounds` (20 to 4000 characters)                                                                                       |
| Certificate check  | `GET /v1/credentials/verify?code=` (public)        | `state: valid, revoked or unknown`, `holder, award, issued`                                                                   |
| Learning centres   | `GET /v1/centres` (public, approved only)          | `id, name, city, country, note`                                                                                               |

## Priority 2: student

| Screen          | Endpoint (proposed)                                                           | Fields                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Home            | `GET /v1/students/me`                                                         | `name, programme, cohort, cgpaX100, cgpaChangeX100`                                                                                                                 |
| Home, next step | `GET /v1/students/me/up-next`                                                 | `title, meta, actionLabel, href`                                                                                                                                    |
| Courses         | `GET /v1/students/me/courses`                                                 | `id, code, title, professor, progress, credits, nextClass`                                                                                                          |
| Course detail   | `GET /v1/students/me/courses/{id}`                                            | `summary, resumeAt, lessons[] { id, week, title, kind, minutes, status }, assignments[] { id, title, dueAt, status, weight }, materials[] { id, name, type, size }` |
| Lesson          | `GET /v1/lessons/{id}`                                                        | `durationSec, resumeSec, transcript[] { t, text }`, video playback token                                                                                            |
| Lesson notes    | `PUT /v1/lessons/{id}/progress`                                               | `positionSec, bookmarked, note, done`                                                                                                                               |
| Submit work     | `POST /v1/assignments/{id}/submissions`                                       | sends uploaded file ids; returns `receipt`                                                                                                                          |
| Timetable, home | `GET /v1/students/me/calendar`                                                | `id, at, title, kind: class, due or exam, href`                                                                                                                     |
| Grades          | `GET /v1/students/me/grades` (released only)                                  | `courseId, course, assessment, score, outOf, releasedAt, checkedBy, aiMarked`                                                                                       |
| Requests        | `GET` and `POST` under `/v1/me/documents`, `/v1/me/tickets`, `/v1/me/appeals` | `id, subject, filed or opened, status`; an appeal also sends `reason`                                                                                               |

### Student self-service (Milestone 1 task 44)

Stand-in shapes are in `src/lib/contracts/student.ts`; each call there is marked with the task whose
contract replaces it (18 invoices, 28 record and programmes, 29 enrolment and holds, 31 checkout).
Every path is under `/v1/students/me`: the student comes from the token, and anything outside the
caller's own record answers 404.

| Screen         | Endpoint (proposed)                                                                                         | Fields                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Profile        | `GET /v1/students/me/record`, `POST /v1/students/me/emergency-contact`                                      | `studentNumber, displayName, email (read-only, IDN-12), emergencyContact { name, relationship, phone }, rowVersion`; a stale `rowVersion` answers 409                                                                                                                                                                                                           |
| Programme      | `GET /v1/students/me/program-enrollments`                                                                   | `programName, curriculumVersion, cohort, status, startedOn, enrolledVia, award { awardingBody, qualificationLevel, recognitionNotes } or null`                                                                                                                                                                                                                  |
| Add or drop    | `GET /v1/students/me/course-enrollments`, `POST` it with `offeringId`, `POST .../{id}/drop`, `.../withdraw` | `sessions[] { addUntil, dropUntil, withdrawUntil, addOpen, creditsMin, creditsMax }`, `programCredits { earned, required }` (whole credits, rounded down by the server), `enrolled[] { status, allowedActions, offeringId, kind (required or elective), schedule, delivery, liveClassesPerWeek }`, `offerings[] { seatsLeft, prerequisites, allowedActions, notOpenReason, kind, schedule, delivery, liveClassesPerWeek, adviserNote }` (task 29; `adviserNote` is later-phase, from the AI adviser)                                                                                                                                                                                         |
| Holds          | `GET /v1/students/me/holds`                                                                                 | `typeLabel, placedAt, source (finance, admissions or registrar), howToClear, href, blocks { registration, examEntry, award, officialTranscript }`; no hold blocks earned records, an unofficial transcript or results release, and only a manual registrar hold with a recorded reason may set `officialTranscript`                                                                                                                                                                                                                                                                              |
| Fees           | `GET /v1/students/me/invoices`, `GET .../invoices/{id}`                                                     | `invoiceNumber, description, currency, issuedOn, dueOn, lines[], totalMinor, paidMinor, balanceMinor, state, payable` (all computed by the server)                                                                                                                                                                                                              |
| Before you pay | `GET /v1/students/me/invoices/{id}/checkout-disclosure`                                                     | `amountMinor, currency, programName, award { disclosureId, awardingBody, qualificationLevel, recognitionNotes }`: the text recorded on the invoice at issue, word for word (HEF-03); an issued invoice is payable whatever today's authorization                                                                                                                                                                                                                                      |
| Pay            | `POST /v1/students/me/invoices/{id}/checkout-sessions`                                                      | `sessionId, checkoutUrl` (an `https:` page on the provider's host, or a path of this site); an `open` or `processing` session for the same invoice and amount is returned again, whatever the key; the body carries the `amountMinor` the student was shown and the `disclosureId` they confirmed (kept as evidence), a mismatch answers 409, and the server charges its own balance, never the amount the browser sends |
| Payment return | `GET /v1/students/me/checkout-sessions/{id}`                                                                | `status: open, processing, posted, failed or expired`, `receiptNumber, postedAt, balanceMinor` once posted after the signed webhook                                                                                                                                                                                                                             |
| Payment plan    | `GET /v1/students/me/payment-plan` (task 18)                                                | `title, currency, instalments[] { dueOn, amountMinor, state: paid, due, overdue or later }, totalLabel, totalMinor, awards[] { title, note }`, or null |
| Payment history | `GET /v1/students/me/payments` (task 31)                                                    | `id, receivedOn, description, amountMinor` (negative for a refund), `currency, state: paid, pending or refunded`; receipt files come later             |

## Priority 3: live class, exams, AI tutor

| Screen     | Endpoint (proposed)                                                           | Fields                                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Live class | `GET /v1/live-classes/{id}` and a LiveKit room token                          | `title, professor, topic, captions, queue[] { id, who, text, state }`                                                                        |
| Exam       | `POST /v1/assessments/{id}/attempts`, `POST /v1/assessments/{id}/submissions` | `title, questions[] { id, text, options[] }`; starting returns `endsAt, secondsLeft` and resumes an open attempt. The server owns the clock. |
| AI tutor   | to be designed with the AI module                                             | answer text, sources, a "checked by" person if any                                                                                           |

## Priority 4: staff

| Screen                      | Endpoint (proposed)                                                                            | Fields                                                                                                                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Home                        | `GET /v1/staff/summary`                                                                        | counts for moderation, appeals, support tickets                                                                                                                                                                              |
| Moderation queue and detail | `GET /v1/moderation/items`, `GET /v1/moderation/items/{id}`                                    | `ref, course, assessment, highStakes, confidence, flag, status, markedAt, modelVersion, rubricVersion, excerpt, criteria[] { id, name, max, aiScore, evidence, feedback }, decision { byPersonId, totalX100, maxX100, ... }` |
| Decide, release             | `POST /v1/moderation/items/{id}/decision` and `/release`                                       | sends `kind, reason, scores`. The server computes the mark. The person who decided cannot release.                                                                                                                           |
| Appeals                     | `GET /v1/appeals`, `GET /v1/appeals/{id}`, `POST /v1/appeals/{id}/decision`                    | `student, course, reason, filed, due, status`; detail adds `original, studentSays, evidence[], markedByPersonId`. The marker cannot decide.                                                                                  |
| Finance                     | `GET /v1/finance/refunds`, `POST /v1/finance/refunds/{id}/approve`, `/decline` (with `reason`) | `student, kind, amountMinor, currency, requestedBy, requestedById, status, allowedActions`. The requester cannot approve.                                                                                                    |
| Support desk                | `GET /v1/support/tickets`, `POST /v1/support/tickets/{id}/resolve`                             | `subject, from, opened, owner, status, allowedActions`                                                                                                                                                                       |
| Student records             | `GET /v1/records`                                                                              | `student, programme, year, centre, standing`                                                                                                                                                                                 |

## Priority 5: franchise

Every franchise call is on the tenant chosen from the session, in the path (task 41). Shapes not yet
in `packages/contracts` are in `src/features/franchise/model.ts`.

| Screen             | Endpoint                                                                                                                  | Fields                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Dashboard          | `GET /v1/franchises/{tenantId}/dashboard` (task 34)                                                                       | `territory, contractStatus, contractRenewsAt, funnel{newLeads, leads, applications, offers, accepted, enrolled}, activeStudents, currency, invoicedMinor, collectedMinor`                                                |
| Leads              | `GET` and `POST /v1/tenants/{tenantId}/leads`, `POST .../leads/{id}/{contacted,qualified,lost,check-duplicate}` (task 23) | `id, displayName, programme, campaignSource, assignedTo, status, consent, duplicateCheck, disputeId, updatedAt, allowedActions`; create sends `givenName, familyName, email, programme, campaignSource, consent`         |
| Applications       | `GET /v1/tenants/{tenantId}/applications`, `GET .../applications/{id}` (tasks 24, 26, 27)                                 | summary: `applicationNumber, applicantName, programme, intake, submittedAt, status, eligibility, documentsVerified, documentsTotal`; detail adds `documents[], eligibilityHistory[], equivalence, offer, allowedActions` |
| Application action | `POST .../applications/{id}/{verify-document,request-exception,make-offer,withdraw-offer,waitlist}`                       | `documentId, method, result`; `reason`; `kind, conditions[], replyBy`                                                                                                                                                    |
| Staff              | `GET /v1/tenants/{tenantId}/memberships`, `POST .../invitations`, `POST .../memberships/{id}/end`, `POST .../invitations/{id}/revoke`, `GET`/`POST .../staff-checks`       | contract shapes; no names or emails                                                                                                                                                                                      |
| Learning centres   | `GET /v1/franchise/centres` (later phase, read-only)                                                                      | `name, city, rooms, capacity, status`                                                                                                                                                                                    |
| Fees and royalties | `GET /v1/franchise/settlements` (later phase, read-only)                                                                  | `period, collectedMinor, royaltyMinor, currency, status`                                                                                                                                                                 |
| Transfers          | `GET /v1/tenants/{tenantId}/transfers`, `POST .../{id}/acceptance`, `/decline`, `/comment` (FE-5a)                    | contract `TenantTransfer`; decline sends `reasonCode`, comment sends `commentCode`                                                                                                                                       |
| Quality and audits | `GET /v1/franchise/audit-findings` (later phase, read-only; `send-fix` locked)                                            | `finding, centre, raised, due, status`                                                                                                                                                                                   |

**Gap in the task 3 contract:** there is no `GET /v1/tenants/{tenantId}/invitations`, so the staff
page cannot list pending invitations; it offers the revoke right after an invitation is created (FE-5a).

A transfer needs the receiving franchise to accept and then headquarters to approve. The sending
franchise may comment within a time limit, after which the request goes to headquarters. The student
keeps access to their records throughout. The sending franchise's comment is built (FE-5a); the
headquarters approval screen is not built yet.

## Priority 6: headquarters

| Screen                 | Endpoint (proposed)                                                   | Fields                                                                                              |
| ---------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Overview               | `GET /v1/franchise-applications?status=` (summary waits for M2-57)    | waiting count of `submitted` and `due_diligence`                                                    |
| Franchise applications | `GET /v1/franchise-applications`, `POST .../{id}/approve`, `/decline` | `applicant, country, model, checks, status`; decline sends `reason`                                 |
| Territories            | `GET /v1/tenants/{id}`, `GET /v1/tenants?parentId=`                   | tree of `{ id, type, name, kind, status, children[] }` (`core.tenant.read`)                         |
| Contracts              | the tenant tree; each row opens `/hq/contracts/{tenantId}`            | franchises and master franchises: `name, kind, status`                                              |
| Settlements            | `GET /v1/hq/settlements`, `POST .../{id}/approve`                     | `franchise, period, royaltyMinor, currency, status`                                                 |
| Country approvals      | `GET /v1/hq/authorizations`                                           | `country, programmes, status, note`                                                                 |
| Quality and audits     | `GET /v1/hq/audit-findings`, `POST .../{id}/close`                    | same as franchise, across the network                                                               |

### Headquarters operations (Milestone 1 task 43)

Lists are under `/v1/tenants/{tenantId}/` (the HQ tenant from the session); a decision on a row
a franchise owns (exceptions, catalog entries, local fees) goes under the row's own `tenantId`;
the removal routes carry no tenant, as the server fixes it. Answers carry IDs, codes and times only; money is minor units in a
string with its currency; lists are keyset pages `{ items, nextCursor }`. Shapes in
`src/features/hq/model.ts`; each switches to its contract when its task lands (`TODO(M1-43)`).

| Screen                  | Endpoint                                                                                     | Task, code                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Staff                   | `GET memberships` (contract)                                                                 | 3, `core.membership.manage`                                    |
| Role requests           | `GET role-grants?status=requested`, `POST role-grants/{id}/approve` (step-up), `/reject`     | 3, `core.role_grant.manage`                                    |
| Remove privileged holder| `GET /v1/privileged-removals`, `POST /v1/privileged-removals`, `POST .../{id}/approve`, `/reject` | 4, `core.person.offboard`, `core.privileged_removal.read`, `.approve` |
| Eligibility exceptions  | `GET eligibility-exceptions`, `POST .../{id}/approve`, `/refuse` with `{ reason }`           | 26, `admissions.eligibility_exception.decide`                  |
| Duplicate persons       | `GET duplicate-persons`, `POST .../{id}/keep-separate`, `/link`                              | 25, `admissions.duplicate_person.review`                       |
| Intakes                 | `GET intakes`, `GET intakes/form`, `POST intakes`                                            | 22, proposed `sis.intake.manage`                               |
| Catalog entries         | `GET catalog-entries`, `POST .../{id}/publish`, `/refuse`, `/withdraw`                       | 22, proposed `admissions.catalog_entry.manage`                 |
| Fee approval            | `GET fee-schedule-versions`, `POST .../{id}/approve`, `/reject`                              | 18, proposed `finance.fee_schedule.approve`                    |
| Reconciliation          | `GET reconciliation/queue`, `POST reconciliation/lines/{id}/match`, `/investigate`           | 32, proposed `finance.reconciliation.manage`                   |

Every approval may answer 401 with an RFC 9470 step-up challenge; the client signs in again.

## Later screens

| Screen                       | Endpoint (proposed)                                       | Fields                                           |
| ---------------------------- | --------------------------------------------------------- | ------------------------------------------------ |
| Discussions                  | `GET` and `POST /v1/discussions`                          | `id, topic, course, replies, updated, status`    |
| Virtual labs                 | `GET /v1/labs`                                            | `id, lab, course, due, status`                   |
| Library                      | `GET /v1/library`                                         | `id, title, type, access`                        |
| Search                       | `GET /v1/search?q=` (limited to what the caller may open) | `label, href, kind`                              |
| News, policies (public)      | `GET /v1/news`, `GET /v1/policies`                        | `id, title, publishedAt, body`                   |
| Safeguarding (centre staff)  | `POST /v1/tenants/{tenantId}/safeguarding-reports`, `GET .../{reportId}` (FE-5a) | receipt only: `id, priority, status, createdAt` |
| Brand assets                 | `GET /v1/franchise/brand-assets`                          | `id, name, kind, updated, status`, download link |
| Franchise application detail | `GET /v1/franchise-applications/{id}`                     | `heading, facts[], checks or terms[]`            |
| Ask a question in class      | `POST /v1/live-classes/{id}/questions`                    | sends `text`                                     |

## Pages whose feature is not built yet

`src/features/later-phase/laterPhase.ts` lists them (owner decision 9 of 2026-12-20 and the
lead's safety conditions):

- Outside mock mode the staff and headquarters later-phase pages show static sample content
  (`src/features/later-phase/samples.ts`, clearly fake) under the banner, with every action
  locked, and call no API (task 43). Every other later-phase page shows an empty state and loads
  nothing (the franchise ones until task 41).
- In mock mode, staff, franchise and headquarters pages (moderation, release, appeals, refunds,
  settlements, help desk, quality audits) and pages in a person's own space (courses, timetable,
  grades, requests, AI tutor, exams, live classes) show the banner "Sample data — this feature is
  coming" over the mock records.
- Public pages (certificate check) show the empty state in every mode.
- The later-phase widgets on the student home (courses, next step, grade average, coming up) and
  the staff home load and show only in mock mode. Pilot dashboards show only figures pilot
  services produce: the franchise home's royalty tile and the headquarters home's audit-findings
  tile show only in mock mode; the rest of their summaries are pilot figures.
- The registry is opt-in: a page whose feature is not built must be listed in it.
- The safeguarding screens never show sample data and stay permission-gated (task 47).
- This is a convenience for the screens; the API is the real check.

## Permission codes used by the web app

Format `<module>.<object>.<action>`, in `src/features/auth/permissions.ts`. Every code the web app
checks is either in the backend role catalog (`apps/api/refdata/role-catalog.json`, mirrored as
`CATALOG_CODES`) or waits for the role-catalog task that adds it (`PENDING_CODES`); a test compares
both lists with the catalog. Deny by default: any other code opens nothing.

**Added by task 65** (now in the catalog): `services.ticket.create`, `services.ticket.manage`,
`sis.letter.request`, `finance.refund.request`.

**Later-phase codes of task 64** (now in the catalog; Decisions 22 and 25). A read code opens its
page with sample data only; an action code is held by no role, so the action stays locked. Each
is confirmed again when its feature is built, and no API route uses one before then.

| Area         | Read codes (page)                                                                                                                    | Action codes (locked)                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Staff        | `assessment.appeal.read`, `assessment.item_bank.read` (Question bank), `assessment.exam_schedule.read` (Exam timetable), `ai.agent.read` (AI professors), `quality.report.read` (Academic quality), `people.staff_record.read` and `finance.procurement.read` (People and purchasing) | `assessment.appeal.decide`, `assessment.item_bank.manage`, `assessment.exam_schedule.manage`, `ai.agent.approve`, `finance.procurement.submit`, `finance.procurement.approve` |
| Franchise    | `finance.settlement.read`, `franchise.audit.read`, `services.ticket.read` (Support cases), `franchise.agreement.read`, `franchise.centre_request.read` | `franchise.audit.respond`, `franchise.centre_request.submit`, `sis.transfer.accept` (task 30 grants it) |
| Student      | (pages use `sis.record.read_own`)                                                                                                    | `sis.enrolment.change_own` (task 29 grants it), `assessment.appeal.submit_own`, `classroom.discussion.post_own` |
| Headquarters | `franchise.network.read`, `compliance.authorization.read` (Country launches), `finance.settlement.read`, `quality.report.read`, `ai.agent.read` (AI agents) | `finance.settlement.approve`, `franchise.audit.close`, `franchise.centre_request.decide`             |

Renamed or rejected by task 64: `support.case.read` became `services.ticket.read`;
`franchise.territory.read` and `franchise.contract.read` became `franchise.agreement.approve`, the
code the agreement and territory-right routes of task 20 check; `curriculum.authorization.manage`
was rejected, since authorizations change only through owner-approved reference data (task 16), and
the read-only page uses `compliance.authorization.read`.

The portal homes (`/staff`, `/hq`) open for any code of their portal, so a person whose codes are
all pending still lands somewhere they may be.

Reading your own record (`sis.record.read_own`) never allows a write: every student write has its
own code.

An appeal decision does not change the released grade by itself. An upheld or adjusted result is
a grade revision: it goes through moderation and authorised release again, and revisions are append-only.

## Open points for the API

- **Chosen tenant:** sent as the path segment `/v1/tenants/{tenantId}/...` (`tenantPath` in
  `src/lib/api.ts`, milestone 1 Decisions 17), never a header.
- **Tenant name and type in `GET /v1/me`:** needed for the menus and the "Working for" switcher of
  people without `core.tenant.read`. Proposed: add `tenantName` and `tenantType` to each `access`
  entry.
- **Step-up challenge:** the API's CORS settings must expose `WWW-Authenticate`, or the browser
  cannot read the RFC 9470 challenge on a 401 and signs the person out instead of asking for a
  step-up.
- A transfer offers `accept` and `decline` only to the receiving franchise, never to the person who asked for it or commented on it.
- Students and applicants: settled. `GET /v1/me` returns their own codes in `selfPermissions`
  (no tenant); the web app turns them into one place without a tenant for the student portal and
  the applicant pages (`ownPlaceOf` in `src/features/auth/identity.ts`).
- Held grade decisions: a different person must be able to decide the same item.
