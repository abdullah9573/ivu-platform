# Academic RLS policy prototype: recorded plans

> **Superseded (Milestone 1 task 8, 2026-12-21).** These are the plans of the first D4 policy form,
> kept as history. The Q-10 load test confirmed the full scan at 2 million attempts, so the policy
> is now the D4 fallback (`student_id = ANY (array of in-scope students)`); see
> `academic-rls-load.md` and the decision log. The prototype test now asserts the new plan shape.

**Milestone 0 task 8** (database design D4, DB-9; threat model PG-11). Recorded on 2026-12-18 by
`src/platform/db/tenancy/academic-policy.int.spec.ts` on PostgreSQL 18.7 (the pinned local image),
`EXPLAIN (COSTS OFF)`, run as `app_api` (franchise and student) or `app_api_hq` (HQ).

**Fixture:** 200 tenants, 20,000 students with one open link each (plus 1,000 closed links from last
year), 60,000 attempts (3 per student). `sis.student_tenant_links` has the D4 index
`(tenant_id, student_id) INCLUDE (valid_from, valid_to)`; `assessment.attempts` has
`UNIQUE (student_id, id)`. The policy is the D4 form:
`student_id IN (SELECT student_id FROM app.scope_students)`.

## What the plans show

- **The context is read once per statement:** every `app.*` call is an `InitPlan`, never a per-row call.
- **In-scope students come from the link index** (`student_tenant_links_scope_idx`), as D4 expects.
- **Finding:** PostgreSQL keeps the policy's `IN (subquery)` as a **hashed SubPlan** (row-level security
  quals are not pulled up into a join). The set is built once per statement, but `attempts` is read with
  a **full scan**, with or without the explicit D3 filter in the query. The planner cannot see how many
  tenants `app.tenant_ids()` holds, so it assumes many in-scope students. With a filter on one student
  (`WHERE student_id = $me`), the `student_id` index is used.
- **Open (Q-10):** whether this holds at 2 million attempts (p95 under 50 ms) is the Phase 0 load test.
  If the full scan stays, the D4 fallback applies (a per-tenant projection of the links), or the API
  passes the in-scope student ids it already knows as an explicit filter.

## Plans

### One franchise, policy only (`SELECT * FROM assessment.attempts`)

```text
Seq Scan on attempts
  Filter: (ANY (student_id = (hashed SubPlan 6).col1))
  SubPlan 6
    ->  Append
          ->  Result
                One-Time Filter: ((InitPlan 2).col1 IS NOT NULL)
                InitPlan 1
                  ->  Result
                InitPlan 2
                  ->  Result
          ->  Bitmap Heap Scan on student_tenant_links l
                Recheck Cond: (tenant_id = ANY ((InitPlan 3).col1))
                Filter: ((valid_from <= now()) AND ((valid_to IS NULL) OR (valid_to > now())) AND ((tenant_id = ANY ((InitPlan 4).col1)) OR (student_id = (InitPlan 5).col1)))
                InitPlan 3
                  ->  Result
                InitPlan 4
                  ->  Result
                InitPlan 5
                  ->  Result
                ->  Bitmap Index Scan on student_tenant_links_scope_idx
                      Index Cond: (tenant_id = ANY ((InitPlan 3).col1))
```

### One franchise, explicit D3 filter (`... WHERE student_id IN (SELECT student_id FROM app.scope_students)`)

```text
Hash Semi Join
  Hash Cond: (attempts.student_id = ((InitPlan 7).col1))
  ->  Seq Scan on attempts
        Filter: (ANY (student_id = (hashed SubPlan 6).col1))
        SubPlan 6
          ->  Append
                ->  Result
                      One-Time Filter: ((InitPlan 2).col1 IS NOT NULL)
                      InitPlan 1
                        ->  Result
                      InitPlan 2
                        ->  Result
                ->  Bitmap Heap Scan on student_tenant_links l_1
                      Recheck Cond: (tenant_id = ANY ((InitPlan 3).col1))
                      Filter: ((valid_from <= now()) AND ((valid_to IS NULL) OR (valid_to > now())) AND ((tenant_id = ANY ((InitPlan 4).col1)) OR (student_id = (InitPlan 5).col1)))
                      InitPlan 3
                        ->  Result
                      InitPlan 4
                        ->  Result
                      InitPlan 5
                        ->  Result
                      ->  Bitmap Index Scan on student_tenant_links_scope_idx
                            Index Cond: (tenant_id = ANY ((InitPlan 3).col1))
  ->  Hash
        ->  Append
              ->  Result
                    One-Time Filter: ((InitPlan 8).col1 IS NOT NULL)
                    InitPlan 7
                      ->  Result
                    InitPlan 8
                      ->  Result
              ->  Bitmap Heap Scan on student_tenant_links l
                    Recheck Cond: (tenant_id = ANY ((InitPlan 9).col1))
                    Filter: ((valid_from <= now()) AND ((valid_to IS NULL) OR (valid_to > now())) AND ((tenant_id = ANY ((InitPlan 10).col1)) OR (student_id = (InitPlan 11).col1)))
                    InitPlan 9
                      ->  Result
                    InitPlan 10
                      ->  Result
                    InitPlan 11
                      ->  Result
                    ->  Bitmap Index Scan on student_tenant_links_scope_idx
                          Index Cond: (tenant_id = ANY ((InitPlan 9).col1))
```

### A student, self scope, filtering on their own id

```text
Index Scan using attempts_student_id_id_key on attempts
  Index Cond: (student_id = '01910000-0000-7000-8000-000000000007'::uuid)
  Filter: (ANY (student_id = (hashed SubPlan 6).col1))
  SubPlan 6
    ->  Append
          ->  Result
                One-Time Filter: ((InitPlan 2).col1 IS NOT NULL)
                InitPlan 1
                  ->  Result
                InitPlan 2
                  ->  Result
          ->  Bitmap Heap Scan on student_tenant_links l
                Recheck Cond: (tenant_id = ANY ((InitPlan 3).col1))
                Filter: ((valid_from <= now()) AND ((valid_to IS NULL) OR (valid_to > now())) AND ((tenant_id = ANY ((InitPlan 4).col1)) OR (student_id = (InitPlan 5).col1)))
                InitPlan 3
                  ->  Result
                InitPlan 4
                  ->  Result
                InitPlan 5
                  ->  Result
                ->  Bitmap Index Scan on student_tenant_links_scope_idx
                      Index Cond: (tenant_id = ANY ((InitPlan 3).col1))
```

### HQ, all-tenant scope (`SELECT count(*) FROM assessment.attempts`)

```text
Aggregate
  InitPlan 1
    ->  Result
  ->  Seq Scan on attempts
        Filter: (InitPlan 1).col1
```
