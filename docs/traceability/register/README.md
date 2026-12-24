# Requirement-to-test evidence register

**Status:** format, check and first fill: Milestone 1 task 61 (SRS §20 "requirement ID → test case → owner → evidence → status → defect"; go-live gate (f)). The register is filled again at milestone close for every requirement the milestone ships.
**Kept true by:** `apps/api/src/traceability-register.spec.ts`, a unit test that runs with the API's unit tests in CI. It fails when a listed test file or test name no longer exists, when an in-scope requirement has no row, or when a row breaks the rules below.

## Files

The register is split by area so that no file grows large:

| File | Area |
|---|---|
| [campus.md](campus.md) | Admissions, student records, finance, student services, communications (CMS) |
| [franchise-operations.md](franchise-operations.md) | Franchise management and operations (FMS, OPS) |
| [hef-regulatory.md](hef-regulatory.md) | Higher-education franchise rules and regulatory (HEF, REG) |
| [security-privacy-nfr.md](security-privacy-nfr.md) | Security, privacy, tenancy and non-functional (SEC, TEN, NFR) |

The audit files in the parent folder (`docs/traceability/*.md`) explain the plan behind each requirement; this register says what proves it.

## Row format

| Column | What goes in it |
|---|---|
| ID | One SRS requirement ID (such as `CMS-FIN-03`), once in the whole register. |
| Requirement | One line in plain English. |
| Tests | One or more tests, separated by `<br>`, each written `` `path/from/repo/root.spec.ts` :: test name ``. The test name is the exact title of a `describe`, `it` or `test` in that file; a skipped, todo or commented-out test does not count. A suite title stands for all its tests. `none` when no test exists. |
| Owner | The role accountable for the evidence (for example "Security lead", as SRS §20's example "security lead approval"). |
| Evidence | Where the evidence comes from (the CI suites) and what the tests show. |
| Status | One of the statuses below. |
| Defect or follow-up | `none`, or the open defect, follow-up task or later phase that covers what is missing. |

## Statuses

| Status | Meaning | Rule the check enforces |
|---|---|---|
| proven | The tests prove the requirement's SRS acceptance check for what this milestone ships. | At least one test. |
| partly | Tests prove part; the rest is a named follow-up or a later phase. | At least one test and a defect or follow-up. |
| not yet | In scope, but no test proves it yet. | A defect or follow-up. |
| later phase | Placed in a later phase or in the go-live milestone by the plan (architecture section 10, `docs/milestones/m1-pilot.md` Left for later). | A follow-up that names the phase (`Phase N`) or the `go-live milestone`. |

## Scope

In scope are the requirement IDs the Phase 1 pilot must prove before real students, read from architecture section 10 (`docs/architecture/01-tech-stack-and-architecture.md`):

- the Phase 0 row (the foundation controls the pilot relies on, such as SEC-02);
- the Phase 1 row;
- the SRS column of the go-live gates (section 10.1);
- the "Also before go-live" paragraph of section 10.1 (release acceptance, such as SEC-13 and HEF-04).

Ranges such as `FMS-01..09` and `REG-01/02` are expanded. A requirement added to any of these places fails the check until it has a row here.

IDs that section 10 mentions without placing them in scope are listed here and skipped by the check:

| ID | Why it is not in scope |
|---|---|
| OPS-10 | Named only as the condition for local publishing ("only HQ publishes until OPS-10"); brand management is Phase 4. |
| Q-14, Q-30, Q-34 (any `Q-NN`) | Milestone question references, not requirements; the check skips every `Q-NN`. |
| HEF-15 | Needed only if Pakistan requires it (owner decision 2026-12-21, M1 Q-30); it gets a row once the legal review says so. |

## How to update it

1. When a task ships tests for a requirement, add or update its row: the test file and the exact test name, the status, and what is still missing.
2. When a test is renamed or moved, update the row in the same pull request (the check fails otherwise).
3. Run `pnpm --filter @ivu/api test -- traceability-register` before pushing.
