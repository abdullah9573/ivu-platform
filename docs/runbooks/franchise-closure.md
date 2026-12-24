# Runbook and drill record: franchise closure and teach-out

**Status:** Required before any franchise goes live (go-live gate (e); Milestone 1 task 53).
**Covers:** SRS REG-06 ("closure drill demonstrates uninterrupted learning and record access"), HEF-12 ("closure simulation preserves academic record and access"), FMS-10 ("exit simulation preserves grades, learning access, records and refund obligations") and TEN-09 (offboarding).
**Who:** the drill runs by itself, in CI, with synthetic data. A person reads the result and fills in the drill record below after each run on a new environment.

## What the drill proves

Each spec takes its own synthetic franchise toward closure. The franchise has a centre, a franchise admin, a centre manager, a finance officer, two students (one at the centre, one with a course enrollment) and, where the phase needs it, a franchise book with invoices, a payment and a checkout. At every phase the drill checks that:

- each student reads their own academic history through the product's read (`sis.academic_history()`, the read behind `GET /v1/students/me/academic-history`): their student number, their active program enrollment and their course enrollments; and their sign-in still works;
- before the teach-out HQ alone in scope does not reach the students; after it every student holds a teach-out link to HQ, no link to the franchise or its centre is left, and HQ alone in scope reads their enrollments; separately, the HQ registrar reads their whole academic record (HQ keeps it at every phase, FMS-09);
- the franchise's people reach the franchise before the exit case, and lose all access and every session at it;
- the refund obligation of the franchise book is in flight before the exit, the exit is refused until it is met, and the refund succeeds in full;
- no payment is lost: an open checkout blocks the payment-account step until the provider closes it, and no new checkout opens after the exit.

## Phases and where each is tested

The drill is four integration specs in `apps/api/src/modules/finance/`, with shared helpers in `apps/api/src/modules/finance/testing/` (`drill-world.ts`, `drill-book.ts`, `drill-checks.ts`, `drill-phases.ts`). Each spec builds its own world in its own scratch database.

| Phase | What happens | Spec |
|---|---|---|
| 1. Termination | Live franchise ended by two people (task 15); one person alone is refused; staff keep working and a payment is still taken while the franchise exits | `closure-drill-termination.int.spec.ts` |
| 2. Exit and teach-out | Exit case opened, the teach-out plan becomes active, every franchise person loses access and sessions, every student moves to HQ (task 51); the exit is refused while a refund is in flight; HQ finance approves the refund; two people complete the exit (one alone is refused) | `closure-drill-exit.int.spec.ts` |
| 3. Offboarding | Identities, domains, payment accounts and local copies (task 52); an independent security auditor closes the checklist | `closure-drill-offboarding.int.spec.ts` |
| Payments at exit | An open checkout blocks the payment-account step until the provider closes it; no checkout opens after the exit | `closure-drill-payments.int.spec.ts` |

## How to run it

Locally (needs Docker; Testcontainers starts a throwaway PostgreSQL, see `apps/api/vitest.integration.config.ts`):

```sh
cd apps/api
pnpm exec vitest run --config vitest.integration.config.ts src/modules/finance/closure-drill-
```

In CI it runs with the integration suite (`pnpm --filter @ivu/api test:integration`, `docs/ci.md`).

**Never run these specs against a shared database** (staging or production): they seed through the migration role and the owner roles, turn forced row-level security off for a moment and write fixture rows past the guards. They are safe only on the throwaway databases the test harness creates.

On staging (wave 7, once the cloud account exists) the drill needs its own harness that goes only through the deployed API and the per-service login roles, with real two-person approvals and synthetic tenants (`TODO(M1-10)`). Until then the staging row of the record stays open.

## If the drill fails

1. Stop: no franchise goes live while the drill fails (go-live gate (e)).
2. Read which phase and which check failed. A failed student check means a student lost access to their record, enrollments or sign-in: treat it as a defect against REG-06, never as test noise.
3. Fix the cause, run the drill again, and record the run below.

## Gaps (what the drill cannot check yet)

- **Grades, course results and LMS learning access** do not exist in the product yet (assessment and the LMS come later). The drill follows the records that exist: the student record, program enrollments and course enrollments. Once grades and the LMS land, add their checks here and rerun the drill.
- **Teach-out deposit or guarantee** (milestone Decisions 37, 44): recording a claim on it at exit is a follow-up the task 51 decision gave to this task; it needs a finance design (who claims, how it posts) and stays open with the owner.
- **Pending payments:** the payment model has a `pending` status, but no path creates one today; the drill covers the open checkout, the only in-progress payment state the product creates.

## Drill record

| Date | Environment | Result | Students kept record, enrollments and sign-in | Refund obligation met | Franchise access ended | Run by |
|---|---|---|---|---|---|---|
| 2026-12-24 | Local (throwaway integration database, synthetic data) | Passed for what exists (see Gaps): termination, exit and teach-out, offboarding, payments at exit | Yes, both students, at every phase | Yes, refunded in full before the exit | Yes, access and sessions, from the exit case on | Lead agent (Milestone 1 task 53) |
| Pending | Staging | Not run yet: waits for wave 7 (cloud account) | | | | |
