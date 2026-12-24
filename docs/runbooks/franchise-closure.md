# Runbook and drill record: franchise closure and teach-out

**Status:** Required before any franchise goes live (go-live gate (e); Milestone 1 task 53).
**Covers:** SRS REG-06 ("closure drill demonstrates uninterrupted learning and record access"), HEF-12 ("closure simulation preserves academic record and access"), FMS-10 ("exit simulation preserves grades, learning access, records and refund obligations") and TEN-09 (offboarding).
**Who:** the drill runs by itself, in CI, with synthetic data. A person reads the result and fills in the drill record below after each run on a new environment.

## What the drill proves

One synthetic franchise is taken from live to offboarded. It has a centre, a franchise admin, a centre manager, a finance officer, two students (one at the centre) and a franchise book with a paid invoice and an open checkout. At every phase the drill checks that:

- each student still reads their own student record and enrollment (self scope), the enrollment stays active, and their sign-in still works;
- from the teach-out on, HQ (a registrar in HQ scope) serves both students;
- the franchise's people lose all access at the exit case and never get it back;
- the refund obligation of the franchise book is met before the exit;
- no payment is lost: an open checkout blocks the payment-account step until the provider closes it, and no checkout opens after the exit.

## Phases and where each is tested

The drill is four integration specs in `apps/api/src/modules/finance/`, with shared helpers in `apps/api/src/modules/finance/testing/` (`drill-world.ts`, `drill-book.ts`, `drill-checks.ts`, `drill-phases.ts`). Each spec builds its own world in its own scratch database.

| Phase | What happens | Spec |
|---|---|---|
| 1. Termination | Live franchise ended by two people (task 15); one person alone is refused; a checkout still opens while the franchise exits | `closure-drill-termination.int.spec.ts` |
| 2. Exit and teach-out | Exit case opened, the teach-out plan becomes active, every franchise person loses access, every student moves to HQ (task 51); the exit is refused while a refund is in flight; HQ finance approves the refund; two people complete the exit | `closure-drill-exit.int.spec.ts` |
| 3. Offboarding | Identities, domains, payment accounts and local copies (task 52); an independent security auditor closes the checklist | `closure-drill-offboarding.int.spec.ts` |
| Payments at exit | An open checkout blocks the payment-account step until the provider closes it; no checkout opens after the exit | `closure-drill-payments.int.spec.ts` |

## How to run it

Locally, with the dev stack's database (see `apps/api/AGENTS.md`):

```sh
cd apps/api
pnpm exec vitest run --config vitest.integration.config.ts src/modules/finance/closure-drill-
```

In CI it runs with the integration suite on every pull request (`docs/ci.md`).

On staging (wave 7, once the cloud account exists): run the same specs against the staging database from the CI runner, then fill in a new row of the drill record. Until then the staging row stays open.

## If the drill fails

1. Stop: no franchise goes live while the drill fails (go-live gate (e)).
2. Read which phase and which check failed. A failed student check means a student lost access to their record, study or sign-in: treat it as a defect against REG-06, never as test noise.
3. Fix the cause, run the drill again, and record the run below.

## Drill record

| Date | Environment | Result | Students kept record, study and sign-in | Refund obligation met | Franchise access ended | Run by |
|---|---|---|---|---|---|---|
| 2026-12-24 | Local stack (integration database, synthetic data) | Passed: termination, exit and teach-out, offboarding, payments at exit | Yes, both students, at every phase | Yes, refunded in full before the exit | Yes, from the exit case on | Lead agent (Milestone 1 task 53) |
| Pending | Staging | Not run yet: waits for wave 7 (cloud account) | | | | |
