# IVU Logical Data Model (ERD, tables and columns)

**Status:** Approved v2 (2026-12-17) · **Date:** 2026-12-17 · **Milestone:** M0, task 5
**Follows the rules in:** `docs/architecture/02-database-design.md` (D1–D24). Review trail: `docs/architecture/04-database-review.md`. Requirement IDs refer to SRS v2.0.

This is the **logical** model: every table, its key and its important columns, and how tables relate. Each module task adds the last details (lengths, extra indexes) when it builds its tables. Nothing may be duplicated without a row in section 3.

---

## 0. Conventions (stated once, not repeated per table)

| Rule | Meaning |
|---|---|
| **Kind** | The RLS manifest kinds of 02 D2: `R` global reference (read-only for app roles, written only by `app_refdata_sync`) · `G` global HQ-operational, no personal data or exam content (table grants) · `Gr` global registry with RLS, written only by functions · `Gx` restricted exam content (no grant to `app_api`) · `C` section-scoped shared data · `T` tenant-owned · `S` student-keyed academic · `H` HQ-owned with a handling tenant · `M` mixed tenant and student · `Pn` person-keyed. **SD** marks a scope-defining table (writes only through its function owner, 02 D3) |
| **Primary key** | `R`/`G`/`Gr`/`Gx`/`C`/`H`/`Pn`: `id` (or a natural code). `T`: `PRIMARY KEY (tenant_id, id)`. `S`: `PRIMARY KEY (id)` plus `UNIQUE (student_id, id)` on parents that children reference. `M`: as stated per table. Narrow tables use the natural key shown. All `id` columns are `uuid DEFAULT app.uuidv7()` (D1) |
| **Foreign keys** | In the same schema only. Between `T` tables: `(tenant_id, x_id)`. Between `S` tables: `(student_id, x_id)`. **Never into a partitioned table, never across schemas** (D9, D10) |
| **Loose reference** | A plain `uuid` to another schema, marked **(loose)**. Checked by the owning module's API on insert and by the nightly consistency job (D9) |
| `tenant_id` | `NOT NULL` everywhere it exists; HQ is a tenant row; first column of every index on `T` tables (D3) |
| `student_id` | Equals the student's `person_id` (`sis.students` is keyed by `person_id`). Every `S` table carries it and has an index leading with it (D4) |
| `delivering_tenant_id` | **Immutable fact**: the tenant delivering at that time. Set at insert, never updated (D4) |
| Timestamps | Every table has `created_at timestamptz NOT NULL DEFAULT now()`. Mutable tables add `updated_at` and `row_version int` (D8) |
| **AO** | Append-only: `INSERT`/`SELECT` grants only, plus triggers that refuse `UPDATE`, `DELETE` and `TRUNCATE` (D8) |
| **Part** | Partitioned; the partitioning is stated (D10) |
| Money | `*_minor bigint` plus `currency char(3)` (D5) |
| Numbers | Rates in basis points `*_bp` (1,000 bp = 10%). Scores and credits in hundredths `*_x100`. No floating point |
| Status | `text` with a `CHECK` list, shown as `a / b / c`. Growing vocabularies are lookup tables in the owning module (D18) |
| Dates | `timestamptz` for instants and enforced deadlines; `date` for civil dates read in the tenant or session time zone (D7) |
| Validity | `valid_from timestamptz NOT NULL`, `valid_to timestamptz NULL` (open-ended), `CHECK (valid_to IS NULL OR valid_to > valid_from)`; exclusion constraint where overlaps are banned (D7) |
| Encrypted | `*_enc bytea` encrypted under the key named by `dek_id` (key store, D14). `*_hmac bytea` = keyed HMAC blind index |
| Files | Human documents: `file_id` → `core.files` (loose outside `core`). AI payloads: S3 key and hash on the row (D11) |
| Per-module tables | Every module also has `outbox`, `outbox_relay_state`, `idempotency_keys` and `status_history` (section 2.18) |
| Policies | Per command (`FOR SELECT` / `INSERT` / `UPDATE` / `DELETE`), never `FOR ALL`; each names its role with `TO`. A "Policy" or "RLS" note in a table row is a summary; the DDL for every non-standard policy and write path is in section 2.19 |

---

## 1. ERD diagrams

Ten diagrams, one per area. **A solid line is a foreign key in the same schema. A dotted line is a loose reference across schemas (no foreign key).** Entities from another area appear with only their key. Columns shown are the key ones; section 2 lists all of them.

### 1.1 Tenancy, identity and access (`core`)

```mermaid
erDiagram
    TENANTS ||--o{ TENANT_PARENTS : "child in"
    TENANTS ||--o{ TENANT_CLOSURE : "ancestor of"
    TENANTS ||--o{ MEMBERSHIPS : employs
    PERSONS ||--|| PERSON_PII : "personal data"
    PERSONS ||--o{ PERSON_IDENTIFIERS : "known as"
    PERSONS ||--o{ ACCOUNTS : "logs in via"
    PERSONS ||--o{ MEMBERSHIPS : holds
    PERSONS ||--o{ PERSON_TENANT_LINKS : "visible to"
    PERSONS ||--o{ GUARDIANSHIPS : "guardian or ward"
    MEMBERSHIPS ||--o{ ROLE_GRANTS : "is granted"
    ROLES ||--o{ ROLE_GRANTS : "granted as"
    ROLES ||--o{ ROLE_PERMISSIONS : has
    PERMISSIONS ||--o{ ROLE_PERMISSIONS : "included in"
    ROLES ||--o{ ROLE_GRANTABILITY : "may grant"
    ROLES ||--o{ ROLE_CONFLICTS : "conflicts with"
    TENANTS ||--o{ INVITATIONS : issues
    INVITATIONS ||--o| MEMBERSHIPS : "accepted as"
    ACCESS_REVIEW_CAMPAIGNS ||--o{ ACCESS_REVIEW_ITEMS : contains
    ROLE_GRANTS ||--o{ ACCESS_REVIEW_ITEMS : "reviewed in"

    TENANTS {
        uuid id PK
        text type "hq region country master_franchise franchise centre"
        text home_cell
        text timezone
        text status
    }
    TENANT_PARENTS {
        uuid tenant_id PK, FK
        timestamptz valid_from PK
        uuid parent_id FK
        timestamptz valid_to
    }
    TENANT_CLOSURE {
        uuid ancestor_id PK, FK
        uuid descendant_id PK, FK
        int depth
    }
    PERSONS {
        uuid id PK
        bytea identity_hmac "keyed HMAC"
        text status
    }
    PERSON_PII {
        uuid person_id PK, FK
        uuid dek_id "key store"
        bytea email_enc
        bytea email_hmac "blind index"
        bytea phone_hmac
    }
    PERSON_IDENTIFIERS {
        uuid id PK
        uuid person_id FK
        text scheme
        bytea value_hmac
    }
    PERSON_TENANT_LINKS {
        uuid tenant_id PK
        uuid person_id PK, FK
        text reason PK
        timestamptz valid_from PK
        timestamptz valid_to
    }
    GUARDIANSHIPS {
        uuid id PK
        uuid guardian_person_id FK
        uuid ward_person_id FK
        timestamptz valid_from
    }
    ACCOUNTS {
        uuid id PK
        uuid person_id FK
        text idp_issuer UK
        text idp_subject UK
    }
    INVITATIONS {
        uuid tenant_id PK, FK
        uuid id PK
        bytea email_hmac
        bytea token_sha256 UK
        text status "pending accepted revoked expired"
        uuid accepted_person_id
    }
    MEMBERSHIPS {
        uuid tenant_id PK, FK
        uuid id PK
        uuid person_id FK
        text kind "staff contractor owner"
        text origin "invitation new_person seed"
        uuid invitation_id FK
        timestamptz valid_from
        timestamptz valid_to
    }
    ROLES {
        uuid id PK
        text code UK
        text scope_level
        text object_scope_type "null or section etc"
        bool inherits_down
        bool is_privileged
    }
    PERMISSIONS {
        text code PK "module.resource.action"
        bool is_sensitive
    }
    ROLE_PERMISSIONS {
        uuid role_id PK, FK
        text permission_code PK, FK
    }
    ROLE_GRANTABILITY {
        uuid grantor_role_id PK, FK
        uuid grantable_role_id PK, FK
    }
    ROLE_CONFLICTS {
        uuid role_a_id PK, FK
        uuid role_b_id PK, FK
    }
    ROLE_GRANTS {
        uuid tenant_id PK, FK
        uuid id PK
        uuid membership_id FK
        uuid role_id FK
        text scope_object_type
        uuid scope_object_id "loose"
        text status "requested approved rejected revoked"
        timestamptz valid_to
        uuid approved_by
        timestamptz revoked_at
    }
    ACCESS_REVIEW_CAMPAIGNS {
        uuid tenant_id PK
        uuid id PK
        timestamptz due_at
    }
    ACCESS_REVIEW_ITEMS {
        uuid tenant_id PK
        uuid id PK
        uuid campaign_id FK
        uuid role_grant_id FK
        text decision "keep revoke modify"
    }
```

### 1.2 Privacy and audit (`privacy`, `audit`)

```mermaid
erDiagram
    PURPOSES ||--o{ NOTICE_VERSION_PURPOSES : "covered by"
    NOTICES ||--o{ NOTICE_VERSIONS : versions
    NOTICE_VERSIONS ||--o{ NOTICE_VERSION_PURPOSES : lists
    PURPOSES ||--o{ CONSENT_EVENTS : "consent for"
    NOTICE_VERSIONS ||--o{ CONSENT_EVENTS : "shown as"
    PERSONS ||..o{ CONSENT_EVENTS : "subject, loose"
    PERSONS ||..o{ DSR_REQUESTS : "requested by, loose"
    DSR_REQUESTS ||--o{ DSR_TASKS : "one per module"
    AUDIT_EVENTS ||--|| CHAIN_ENTRIES : "sealed as"
    SEALS ||--o{ CHAIN_ENTRIES : covers
    SEALS ||--o| SEALS : "previous seal"
    ANCHORS ||--o{ SEALS : "anchors heads"

    PURPOSES {
        text code PK
        text legal_basis
        bool requires_consent
    }
    NOTICES {
        uuid id PK
        text code UK
    }
    NOTICE_VERSIONS {
        uuid id PK
        uuid notice_id FK
        int version_no
        text locale
        date effective_from
    }
    NOTICE_VERSION_PURPOSES {
        uuid notice_version_id PK, FK
        text purpose_code PK, FK
    }
    CONSENT_EVENTS {
        uuid tenant_id PK
        uuid id PK
        text subject_type "person or lead"
        uuid subject_id "loose"
        text purpose_code FK
        uuid notice_version_id FK
        text action "given withdrawn renewed refused expired"
        uuid given_by_person_id "guardian, loose"
        timestamptz occurred_at
    }
    DSR_REQUESTS {
        uuid tenant_id PK
        uuid id PK
        uuid person_id "loose"
        text kind
        timestamptz due_at
        text status
    }
    DSR_TASKS {
        uuid tenant_id PK
        uuid id PK
        uuid request_id FK
        text target "module or outside system"
        text status
    }
    RETENTION_RULES {
        uuid id PK
        text data_category
        text trigger_event
        text action "delete anonymise shred archive"
    }
    LEGAL_HOLDS {
        uuid tenant_id PK
        uuid id PK
        text scope_type
        uuid scope_id
        timestamptz released_at
    }
    PERSONS {
        uuid id PK
    }
    AUDIT_EVENTS {
        uuid tenant_id PK "stream"
        uuid id PK "partition key"
        xid8 writer_xid
        text action
        text outcome "success failure denied"
        uuid actor_id
        uuid target_id
        bytea details "canonical JSON or ciphertext"
    }
    CHAIN_ENTRIES {
        uuid tenant_id PK
        uuid event_id PK, FK "partition key"
        bigint seq "gap-free per stream"
        bytea event_hash
        bigint seal_no
    }
    SEALS {
        uuid tenant_id PK
        bigint seal_no PK
        bigint first_seq
        bigint last_seq
        int event_count
        bytea merkle_root
        bytea prev_seal_hash
        bytea seal_hash
        bytea signature "KMS asymmetric"
    }
    ANCHORS {
        bigint anchor_no PK
        text cluster_code
        timestamptz covers_until
        text s3_key "Object Lock"
        bytea signature
    }
```

Note: `CHAIN_ENTRIES → AUDIT_EVENTS` is drawn for meaning only. Both tables are partitioned on the same id range, so there is no foreign key between them (D10).

### 1.3 Franchise network (`franchise`)

```mermaid
erDiagram
    FRANCHISE_APPLICATIONS ||--o{ APPLICATION_OWNERS : "beneficial owners"
    FRANCHISE_APPLICATIONS ||--o{ FRANCHISE_APP_DOCUMENTS : attaches
    FRANCHISE_APPLICATIONS ||--o{ DUE_DILIGENCE_CHECKS : "checked by"
    AGREEMENTS ||--o{ AGREEMENT_VERSIONS : versions
    AGREEMENT_VERSIONS ||--o{ AGREEMENT_PROGRAMS : permits
    AGREEMENT_VERSIONS ||--o{ AGREEMENT_SERVICES : permits
    AGREEMENT_VERSIONS ||--o{ TERRITORY_RIGHTS : grants
    TERRITORIES ||--o{ TERRITORIES : "parent area"
    TERRITORIES ||--o{ TERRITORY_CLOSURE : "ancestor of"
    TERRITORIES ||--o{ TERRITORY_RIGHTS : "granted as"
    TERRITORY_RIGHTS ||--o{ TERRITORY_EXCEPTIONS : "has exceptions"
    ROOMS ||--o{ BOOKINGS : "booked as"
    TENANTS ||..o{ AGREEMENTS : "franchise tenant, loose"
    TENANTS ||..o| CENTRE_DETAILS : "centre tenant, loose"
    TENANTS ||..o{ ROOMS : "loose"

    FRANCHISE_APPLICATIONS {
        uuid tenant_id PK "reviewing tenant"
        uuid id PK
        uuid applicant_person_id "loose"
        text legal_entity_name
        text status
        uuid created_tenant_id "loose"
    }
    APPLICATION_OWNERS {
        uuid tenant_id PK
        uuid application_id PK, FK
        uuid person_id PK "loose"
        int ownership_bp
    }
    FRANCHISE_APP_DOCUMENTS {
        uuid tenant_id PK
        uuid id PK
        uuid application_id FK
        text kind
        uuid file_id "loose"
    }
    DUE_DILIGENCE_CHECKS {
        uuid tenant_id PK
        uuid id PK
        uuid application_id FK
        text check_type
        text status
    }
    AGREEMENTS {
        uuid tenant_id PK
        uuid id PK
        uuid application_id "plain reference"
        text status
    }
    AGREEMENT_VERSIONS {
        uuid tenant_id PK
        uuid id PK
        uuid agreement_id FK
        int version_no
        date effective_from
        date expires_on
    }
    AGREEMENT_PROGRAMS {
        uuid tenant_id PK
        uuid agreement_version_id PK, FK
        uuid program_id PK "loose"
        int capacity
    }
    AGREEMENT_SERVICES {
        uuid tenant_id PK
        uuid agreement_version_id PK, FK
        text service_code PK
    }
    TERRITORIES {
        uuid id PK
        uuid parent_id FK
        char country_code
        text area_code "ISO 3166-2 and below"
        text level
    }
    TERRITORY_CLOSURE {
        uuid ancestor_id PK, FK
        uuid descendant_id PK, FK
        int depth
    }
    TERRITORY_RIGHTS {
        uuid tenant_id PK
        uuid id PK
        uuid agreement_version_id FK
        uuid territory_id FK
        text exclusivity
        timestamptz valid_from
        timestamptz valid_to
    }
    TERRITORY_EXCEPTIONS {
        uuid tenant_id PK
        uuid id PK
        uuid territory_right_id FK
        text kind
    }
    CENTRE_DETAILS {
        uuid tenant_id PK
        int capacity
        uuid emergency_contact_person_id "loose"
    }
    ROOMS {
        uuid tenant_id PK
        uuid id PK
        int capacity
        bool step_free_access
    }
    BOOKINGS {
        uuid tenant_id PK
        uuid id PK
        uuid room_id FK
        timestamptz starts_at
        timestamptz ends_at
    }
    TENANTS {
        uuid id PK
    }
```

### 1.4 Curriculum (`curriculum`, global reference)

```mermaid
erDiagram
    PROGRAMS ||--o{ PROGRAM_VERSIONS : versions
    PROGRAM_VERSIONS ||--o{ PROGRAM_VERSION_COURSES : includes
    PROGRAM_VERSIONS ||--o{ PROGRAM_REQUIREMENTS : "degree audit rules"
    PROGRAM_REQUIREMENTS ||--o{ PROGRAM_REQUIREMENTS : "child rule"
    PROGRAM_REQUIREMENTS ||--o{ REQUIREMENT_COURSES : lists
    COURSES ||--o{ COURSE_VERSIONS : versions
    COURSE_VERSIONS ||--o{ PROGRAM_VERSION_COURSES : "included in"
    COURSE_VERSIONS ||--o{ PREREQUISITE_GROUPS : "requires, AND of groups"
    PREREQUISITE_GROUPS ||--o{ PREREQUISITE_COURSES : "OR within group"
    COURSES ||--o{ PREREQUISITE_COURSES : "required course"
    COURSES ||--o{ REQUIREMENT_COURSES : "counts for"
    COURSES ||--o{ COURSE_EQUIVALENCIES : "equivalent or cross-listed"
    GRADE_SCHEMES ||--o{ GRADE_SCHEME_VERSIONS : versions
    GRADE_SCHEME_VERSIONS ||--o{ GRADE_SCHEME_BANDS : bands
    GRADE_SCHEME_VERSIONS ||--o{ PROGRAM_VERSIONS : "default scheme"
    ACADEMIC_RULES_VERSIONS ||--o{ PROGRAM_VERSIONS : "GPA and progression"
    CREDIT_TYPES ||--o{ COURSE_VERSIONS : "credit type"
    COURSE_VERSIONS ||--o{ OUTCOMES : "course outcomes"
    PROGRAM_VERSIONS ||--o{ OUTCOMES : "program outcomes"
    COURSE_VERSIONS ||--o{ UNITS : "weekly units"
    UNITS ||--o{ CONTENT_ASSETS : contains

    PROGRAMS {
        uuid id PK
        text code UK
        text level
    }
    PROGRAM_VERSIONS {
        uuid id PK
        uuid program_id FK
        int version_no
        int total_credits_x100
        uuid grade_scheme_version_id FK
        uuid academic_rules_version_id FK
        text status
    }
    PROGRAM_VERSION_COURSES {
        uuid program_version_id PK, FK
        uuid course_version_id PK, FK
        text kind "core elective"
    }
    PROGRAM_REQUIREMENTS {
        uuid id PK
        uuid program_version_id FK
        uuid parent_id FK
        text kind "all_of n_of min_credits"
        int min_count
        int min_credits_x100
    }
    REQUIREMENT_COURSES {
        uuid requirement_id PK, FK
        uuid course_id PK, FK
    }
    COURSES {
        uuid id PK
        text code UK
    }
    COURSE_VERSIONS {
        uuid id PK
        uuid course_id FK
        int version_no
        int credits_x100
        text credit_type FK
        text status
    }
    PREREQUISITE_GROUPS {
        uuid id PK
        uuid course_version_id FK
        int group_no
        text kind "pre co anti"
    }
    PREREQUISITE_COURSES {
        uuid group_id PK, FK
        uuid course_id PK, FK
        text min_grade_code
    }
    COURSE_EQUIVALENCIES {
        uuid id PK
        uuid course_id FK
        uuid equivalent_course_id FK
        text kind "equivalent cross_listed replaces"
    }
    GRADE_SCHEMES {
        uuid id PK
        text code UK
    }
    GRADE_SCHEME_VERSIONS {
        uuid id PK
        uuid grade_scheme_id FK
        int version_no
        text status
    }
    GRADE_SCHEME_BANDS {
        uuid grade_scheme_version_id PK, FK
        text code PK "A B+ P F I W"
        int min_percent_bp
        int grade_points_x100
        bool is_passing
        bool counts_in_gpa
    }
    ACADEMIC_RULES_VERSIONS {
        uuid id PK
        text gpa_method
        text repeat_policy "best latest average"
    }
    CREDIT_TYPES {
        text code PK "ects us_semester_hour uk_cats local"
    }
    OUTCOMES {
        uuid id PK
        uuid course_version_id FK
        uuid program_version_id FK
        text code
    }
    UNITS {
        uuid id PK
        uuid course_version_id FK
        int week_no
    }
    CONTENT_ASSETS {
        uuid id PK
        uuid unit_id FK
        text kind
        text classification "learning or assessment"
    }
```

### 1.5 Academic structure, students and enrollment (`sis`)

```mermaid
erDiagram
    ACADEMIC_CALENDARS ||--o{ ACADEMIC_SESSIONS : contains
    ACADEMIC_SESSIONS ||--o{ ACADEMIC_SESSIONS : "parent session"
    ACADEMIC_SESSIONS ||--o{ SESSION_DATES : "key dates"
    ACADEMIC_SESSIONS ||--o{ INTAKES : "starts in"
    ACADEMIC_SESSIONS ||--o{ COURSE_OFFERINGS : "runs in"
    COURSE_OFFERINGS ||--o{ SECTIONS : "delivered as"
    SECTIONS ||--o{ SECTION_STAFF : "taught by"
    STUDENTS ||--o{ STUDENT_TENANT_LINKS : "accessible by"
    STUDENTS ||--o{ PROGRAM_ENROLLMENTS : studies
    PROGRAM_ENROLLMENTS ||--o{ PROGRAM_ENROLLMENT_PERIODS : "active or leave"
    PROGRAM_ENROLLMENTS ||--o{ COURSE_ENROLLMENTS : takes
    COURSE_OFFERINGS ||--o{ COURSE_ENROLLMENTS : has
    COURSE_ENROLLMENTS ||--o{ SECTION_MEMBERSHIPS : "placed in"
    SECTIONS ||--o{ SECTION_MEMBERSHIPS : has
    COURSE_OFFERINGS ||--o{ WAITLIST_ENTRIES : queues
    STUDENTS ||--o{ HOLDS : "blocked by"
    HOLD_TYPES ||--o{ HOLDS : "typed as"
    STUDENTS ||--o{ TRANSFERS : moves
    PERSONS ||..o| STUDENTS : "same id, loose"
    COURSE_VERSIONS ||..o{ COURSE_OFFERINGS : "loose"
    TENANTS ||..o{ STUDENT_TENANT_LINKS : "loose"

    ACADEMIC_CALENDARS {
        uuid id PK
        text code UK
    }
    ACADEMIC_SESSIONS {
        uuid id PK
        uuid calendar_id FK
        uuid parent_id FK
        text session_type "year semester term module grading_period"
        date starts_on
        date ends_on
        text timezone
    }
    SESSION_DATES {
        uuid session_id PK, FK
        text kind PK "add drop census withdraw grades_due release conferral"
        timestamptz at
    }
    INTAKES {
        uuid id PK
        uuid session_id FK
        uuid program_version_id "loose"
    }
    COURSE_OFFERINGS {
        uuid id PK
        uuid course_version_id "loose"
        uuid session_id FK
        text cell_code
        int capacity
    }
    SECTIONS {
        uuid id PK
        uuid course_offering_id FK
        text code
        text language
        uuid hosting_tenant_id "loose, optional"
    }
    SECTION_STAFF {
        uuid id PK
        uuid section_id FK
        uuid person_id "loose"
        text roster_role "teacher marker proctor administrator"
        bool is_instructor_of_record
    }
    STUDENTS {
        uuid person_id PK "student_id"
        text student_number UK
    }
    STUDENT_TENANT_LINKS {
        uuid student_id PK, FK
        uuid tenant_id PK "loose"
        timestamptz valid_from PK
        timestamptz valid_to
        text reason "delivering successor teach_out exam_centre"
    }
    PROGRAM_ENROLLMENTS {
        uuid id PK
        uuid student_id FK
        uuid program_version_id "loose"
        uuid intake_id FK
        uuid enrolled_via_tenant_id "immutable"
        text status
    }
    PROGRAM_ENROLLMENT_PERIODS {
        uuid id PK
        uuid student_id FK
        uuid program_enrollment_id FK
        text state "active leave suspended"
        timestamptz valid_from
        timestamptz valid_to
    }
    COURSE_ENROLLMENTS {
        uuid id PK
        uuid student_id FK
        uuid program_enrollment_id FK
        uuid course_offering_id FK
        uuid delivering_tenant_id "immutable"
        int attempt_no
        text grading_basis
        text repeat_code
        text status
    }
    SECTION_MEMBERSHIPS {
        uuid id PK
        uuid student_id FK
        uuid course_enrollment_id FK
        uuid section_id FK
        timestamptz valid_from
        timestamptz valid_to
    }
    WAITLIST_ENTRIES {
        uuid id PK
        uuid student_id FK
        uuid course_offering_id FK
        timestamptz requested_at
        text status
    }
    HOLD_TYPES {
        text code PK
        bool blocks_registration
        bool blocks_transcript
        bool blocks_award
    }
    HOLDS {
        uuid id PK
        uuid student_id FK
        text hold_type FK
        text source_module
        timestamptz released_at
    }
    TRANSFERS {
        uuid id PK
        uuid student_id FK
        uuid from_tenant_id "loose"
        uuid to_tenant_id "loose"
        timestamptz effective_at
        text status
    }
    PERSONS {
        uuid id PK
    }
    COURSE_VERSIONS {
        uuid id PK
    }
    TENANTS {
        uuid id PK
    }
```

### 1.6 Admissions, course results and credentials (`admissions`, `sis`, `credentials`)

```mermaid
erDiagram
    LEADS ||--o{ LEAD_DISPUTES : "may raise"
    APPLICATIONS ||--o{ APPLICATION_DOCUMENTS : attaches
    APPLICATIONS ||--o{ ELIGIBILITY_DECISIONS : "evaluated by"
    APPLICATIONS ||--o{ OFFERS : receives
    OFFERS ||--o{ OFFER_CONDITIONS : "conditional on"
    APPLICATIONS ||--o{ CREDIT_TRANSFER_REQUESTS : requests
    LEADS ||..o| APPLICATIONS : "converts to, plain ref"
    PERSONS ||..o{ APPLICATIONS : "applicant, loose"
    COURSE_ENROLLMENTS ||--o{ COURSE_RESULT_REVISIONS : "result, AO"
    COURSE_RESULT_REVISIONS ||--o| COURSE_RESULT_RELEASES : "released, AO"
    COURSE_RESULT_REVISIONS ||--o{ COURSE_RESULT_INPUTS : "computed from"
    PROGRAM_ENROLLMENTS ||--o{ ACADEMIC_STANDINGS : "per session, AO"
    PROGRAM_ENROLLMENTS ||--o{ EXTERNAL_CREDITS : "transfer credit"
    PROGRAM_ENROLLMENTS ||--o{ DEGREE_AUDITS : "audited, AO"
    PROGRAM_ENROLLMENTS ||..o{ AWARDS : "loose"
    ACHIEVEMENTS ||--o{ AWARDS : "conferred as"
    AWARDS ||--o{ AWARD_APPROVALS : "registrar and board, AO"
    ACHIEVEMENTS ||--o{ ISSUED_CREDENTIALS : defines
    AWARDS ||--o{ ISSUED_CREDENTIALS : "evidenced by"
    ISSUED_CREDENTIALS ||--o{ CREDENTIAL_STATUS_EVENTS : "revoked or reinstated, AO"

    LEADS {
        uuid tenant_id PK
        uuid id PK
        bytea email_enc
        bytea email_hmac "dedupe blind index"
        uuid dek_id
        text status
    }
    LEAD_DISPUTES {
        uuid tenant_id PK "HQ"
        uuid id PK
        uuid lead_id
        text status
    }
    APPLICATIONS {
        uuid id PK
        uuid person_id "loose"
        uuid handling_tenant_id "loose, current"
        uuid lead_id "plain ref"
        text application_number UK
        text status
    }
    APPLICATION_DOCUMENTS {
        uuid id PK
        uuid application_id FK
        uuid file_id "loose"
    }
    ELIGIBILITY_DECISIONS {
        uuid id PK
        uuid application_id FK
        text outcome
        text decided_by_kind "rule or person"
    }
    OFFERS {
        uuid id PK
        uuid application_id FK
        text kind
        text status
    }
    OFFER_CONDITIONS {
        uuid id PK
        uuid offer_id FK
        text code
        text status
        uuid verified_by
    }
    CREDIT_TRANSFER_REQUESTS {
        uuid id PK
        uuid application_id FK
        text status
    }
    PERSONS {
        uuid id PK
    }
    COURSE_ENROLLMENTS {
        uuid id PK
        uuid student_id
    }
    PROGRAM_ENROLLMENTS {
        uuid id PK
        uuid student_id
    }
    COURSE_RESULT_REVISIONS {
        uuid id PK
        uuid student_id FK
        uuid course_enrollment_id FK
        int revision_no
        uuid grade_scheme_version_id "loose"
        text grade_code
        int grade_points_x100
        int credits_attempted_x100
        int credits_earned_x100
        text attempt_result
        text credit_basis
    }
    COURSE_RESULT_RELEASES {
        uuid id PK
        uuid result_revision_id FK, UK
        uuid released_by
    }
    COURSE_RESULT_INPUTS {
        uuid result_revision_id PK, FK
        uuid grade_revision_id PK "loose"
    }
    ACADEMIC_STANDINGS {
        uuid id PK
        uuid student_id FK
        uuid program_enrollment_id FK
        uuid session_id FK
        int gpa_x100
        int cgpa_x100
        text standing
    }
    EXTERNAL_CREDITS {
        uuid id PK
        uuid student_id FK
        text source_institution
        int credits_x100
        text credit_basis
    }
    DEGREE_AUDITS {
        uuid id PK
        uuid student_id FK
        text status "met not_met"
    }
    ACHIEVEMENTS {
        uuid id PK
        text achievement_type "Course BachelorDegree Certificate"
        int credits_available_x100
    }
    AWARDS {
        uuid id PK
        uuid student_id
        uuid achievement_id FK
        text classification
        uuid delivering_tenant_id "immutable"
        date conferred_on
        text status
    }
    AWARD_APPROVALS {
        uuid id PK
        uuid award_id FK
        text step "registrar academic_board"
        uuid decided_by
    }
    ISSUED_CREDENTIALS {
        uuid id PK
        uuid student_id
        uuid award_id FK
        uuid achievement_id FK
        text verification_code UK
        int status_list_index
    }
    CREDENTIAL_STATUS_EVENTS {
        uuid id PK
        uuid issued_credential_id FK
        text action
    }
```

### 1.7 Assessment, grading and LTI (`assessment`, `assessment_secure`, `integrations`)

```mermaid
erDiagram
    ASSESSMENT_GROUPS ||--o{ ASSESSMENTS : groups
    ASSESSMENTS ||--o{ BLUEPRINT_ROWS : "coverage plan"
    ASSESSMENTS ||--o{ ASSESSMENT_DELIVERIES : "delivered as"
    RUBRIC_VERSIONS ||--o{ RUBRIC_CRITERIA : has
    RUBRIC_VERSIONS ||--o{ ASSESSMENT_DELIVERIES : "frozen rubric"
    ITEMS ||--o{ ITEM_VERSIONS : versions
    ITEM_VERSIONS ||--o{ ITEM_RELEASE_STATES : "state, AO"
    ITEM_VERSIONS ||--o| ITEM_KEYS : "answer key, secure schema"
    ASSESSMENT_DELIVERIES ||--o{ DELIVERY_ITEMS : "approved pool"
    ASSESSMENT_DELIVERIES ||--o{ EXAM_SITTINGS : "sat at centres"
    ASSESSMENT_DELIVERIES ||--o{ ATTEMPTS : "taken as"
    ATTEMPTS ||--o{ ATTEMPT_ITEMS : "paper as served, AO"
    ATTEMPT_ITEMS ||--o| ATTEMPT_RESPONSES : "latest answer, Part"
    ATTEMPTS ||--o{ SUBMISSIONS : "final work, AO"
    ATTEMPTS ||--o{ DEADLINE_OVERRIDES : "extra time, AO"
    ATTEMPTS ||--o{ GRADE_REVISIONS : "graded, AO"
    GRADE_REVISIONS ||--o{ GRADE_CRITERION_SCORES : "per criterion, AO"
    GRADE_REVISIONS ||--o| GRADE_RELEASES : "released, AO"
    GRADING_EVIDENCE ||--o{ GRADE_REVISIONS : "AI proposal evidence"
    GRADER_CALIBRATIONS ||..o{ GRADE_RELEASES : "release gate"
    ATTEMPTS ||--o{ MODERATION_CASES : "reviewed in"
    ATTEMPTS ||--o{ APPEALS : "appealed in"
    COURSE_ENROLLMENTS ||..o{ ATTEMPTS : "counts for, loose"
    LTI_LINE_ITEMS ||..o| ASSESSMENT_DELIVERIES : "external tool, loose"
    LTI_LINE_ITEMS ||--o{ LTI_SCORE_RECEIPTS : "scores in, AO"

    ASSESSMENT_GROUPS {
        uuid id PK
        uuid course_version_id "loose"
        int weight_bp
        int drop_lowest
    }
    ASSESSMENTS {
        uuid id PK
        uuid assessment_group_id FK
        text kind
        int weight_bp
        bool high_stakes
        text delivery_kind "internal external_tool"
    }
    BLUEPRINT_ROWS {
        uuid id PK
        uuid assessment_id FK
        uuid outcome_id "loose"
        int item_count
    }
    RUBRIC_VERSIONS {
        uuid id PK
        uuid rubric_id
        int version_no
    }
    RUBRIC_CRITERIA {
        uuid id PK
        uuid rubric_version_id FK
        int max_points_x100
    }
    ITEMS {
        uuid id PK
        uuid course_version_id "loose"
    }
    ITEM_VERSIONS {
        uuid id PK
        uuid item_id FK
        int version_no
        uuid body_file_id "loose"
    }
    ITEM_RELEASE_STATES {
        uuid id PK
        uuid item_version_id FK
        text state
        timestamptz embargo_until
    }
    ITEM_KEYS {
        uuid item_version_id PK, FK
        bytea key_enc
        uuid dek_id
    }
    ASSESSMENT_DELIVERIES {
        uuid id PK
        uuid assessment_id FK
        uuid section_id "loose"
        uuid rubric_version_id FK
        uuid grader_agent_config_version_id "loose"
        timestamptz frozen_at
    }
    DELIVERY_ITEMS {
        uuid delivery_id PK, FK
        uuid item_version_id PK, FK
        text variant_group
    }
    EXAM_SITTINGS {
        uuid id PK
        uuid delivery_id FK
        uuid centre_tenant_id "loose"
        timestamptz starts_at
    }
    ATTEMPTS {
        uuid id PK
        uuid student_id
        uuid delivery_id FK
        uuid course_enrollment_id "loose"
        uuid delivering_tenant_id "immutable"
        uuid accommodation_id "loose, sensitive"
        int attempt_no
        timestamptz deadline_at
        text status
    }
    ATTEMPT_ITEMS {
        uuid attempt_id PK, FK
        smallint position PK
        uuid student_id FK
        uuid item_version_id FK
    }
    ATTEMPT_RESPONSES {
        uuid attempt_id PK, FK "partition key"
        uuid item_version_id PK, FK
        uuid student_id
        bytea content_sha256
        timestamptz saved_at
    }
    SUBMISSIONS {
        uuid id PK
        uuid student_id FK
        uuid attempt_id FK
        uuid file_id "loose"
        bytea package_sha256
    }
    DEADLINE_OVERRIDES {
        uuid id PK
        uuid student_id FK
        uuid attempt_id FK
        timestamptz new_deadline_at
        text reason_code
    }
    GRADE_REVISIONS {
        uuid id PK
        uuid student_id FK
        uuid attempt_id FK
        int revision_no
        text source "deterministic ai human moderation appeal lti"
        int score_x100
        uuid grading_evidence_id FK
    }
    GRADE_CRITERION_SCORES {
        uuid grade_revision_id PK, FK
        uuid rubric_criterion_id PK, FK
        uuid student_id
        int points_x100
    }
    GRADE_RELEASES {
        uuid id PK
        uuid grade_revision_id FK, UK
        uuid released_by
    }
    GRADING_EVIDENCE {
        uuid id PK
        uuid student_id
        uuid agent_run_id "plain ref"
        text model_id
        text inference_geo
        text input_s3_key "Object Lock"
        bytea input_sha256
        bytea output_sha256
    }
    GRADER_CALIBRATIONS {
        uuid id PK
        uuid agent_config_version_id "loose"
        uuid course_version_id "loose"
        text language
        bool passed
    }
    MODERATION_CASES {
        uuid id PK
        uuid student_id FK
        uuid attempt_id FK
        text status
    }
    APPEALS {
        uuid id PK
        uuid student_id FK
        uuid attempt_id FK
        text status
    }
    COURSE_ENROLLMENTS {
        uuid id PK
    }
    LTI_LINE_ITEMS {
        uuid id PK
        uuid assessment_delivery_id "loose"
        text resource_id
        int score_maximum_x100
    }
    LTI_SCORE_RECEIPTS {
        uuid id PK
        uuid student_id
        uuid line_item_id FK
        int score_given_x100
        text grading_progress
    }
```

### 1.8 AI (`ai`)

```mermaid
erDiagram
    AGENT_CONFIGS ||--o{ AGENT_CONFIG_VERSIONS : versions
    AGENT_CONFIG_VERSIONS ||--o{ AGENT_CONFIG_TOOLS : "may call"
    AGENT_CONFIG_VERSIONS ||--o{ AGENT_CONFIG_SOURCES : "may retrieve"
    AGENT_CONFIG_VERSIONS ||--o{ EVALUATIONS : "evaluated by"
    AGENT_CONFIGS ||--o{ KILL_SWITCHES : "stopped by"
    AGENT_CONFIG_VERSIONS ||--o{ CONVERSATIONS : "runs in"
    AGENT_CONFIG_VERSIONS ||--o{ AGENT_RUNS : "executed as, Part"
    CONVERSATIONS ||--o{ AGENT_RUNS : "turns"
    AGENT_RUNS ||..o{ AGENT_RUN_CITATIONS : "same partitions, no FK"
    AGENT_RUNS ||..o{ TOOL_CALLS : "same partitions, no FK"
    AGENT_RUNS ||..o| ESCALATIONS : "plain ref"
    CONTENT_CHUNKS ||..o{ AGENT_RUN_CITATIONS : "cited, plain ref"
    CONVERSATIONS ||--o| LEARNER_MEMORY : "summarised in"

    AGENT_CONFIGS {
        uuid id PK
        text kind "tutor grader adviser lab summary"
    }
    AGENT_CONFIG_VERSIONS {
        uuid id PK
        uuid agent_config_id FK
        int version_no
        text model_id
        bytea prompt_template_sha256
        text status
    }
    AGENT_CONFIG_TOOLS {
        uuid agent_config_version_id PK, FK
        text tool_code PK
        bool requires_approval
    }
    AGENT_CONFIG_SOURCES {
        uuid agent_config_version_id PK, FK
        uuid content_asset_id PK "loose"
        uuid approved_by
    }
    EVALUATIONS {
        uuid id PK
        uuid agent_config_version_id FK
        text dataset_version
        bool passed
    }
    KILL_SWITCHES {
        uuid id PK
        text scope_type "global agent course tenant"
        uuid scope_id
        uuid agent_config_id FK
        bool active
    }
    CONVERSATIONS {
        uuid id PK
        uuid student_id
        uuid tenant_id "delivering, immutable"
        uuid agent_config_version_id FK
        timestamptz reset_at
    }
    AGENT_RUNS {
        uuid id PK "partition key"
        uuid tenant_id
        uuid student_id
        uuid conversation_id FK
        uuid agent_config_version_id FK
        text model_id
        text inference_geo
        text input_s3_key
        bytea input_sha256
        text output_s3_key
        bytea output_sha256
    }
    AGENT_RUN_CITATIONS {
        uuid agent_run_id PK "partition key"
        smallint rank PK
        uuid content_chunk_id
        uuid student_id "copied from run"
    }
    TOOL_CALLS {
        uuid agent_run_id PK "partition key"
        smallint call_no PK
        uuid student_id "copied from run"
        text tool_code
        text decision
    }
    ESCALATIONS {
        uuid id PK
        uuid agent_run_id
        uuid student_id
        text reason
        text status
    }
    CONTENT_CHUNKS {
        uuid tenant_id PK
        uuid id PK
        text visibility "all_tenants only if HQ"
        uuid content_asset_id "loose"
        text embedding_model
        vector embedding
    }
    LEARNER_MEMORY {
        uuid id PK
        uuid student_id UK
        uuid course_offering_id UK "loose"
        bytea summary_enc
    }
```

### 1.9 Finance: billing, payments and reconciliation (`finance`)

```mermaid
erDiagram
    FEE_SCHEDULES ||--o{ FEE_SCHEDULE_VERSIONS : versions
    FEE_SCHEDULE_VERSIONS ||--o{ FEE_ITEMS : contains
    TAX_CODES ||--o{ TAX_RATE_VERSIONS : versions
    INVOICES ||--|| INVOICE_BILL_TO : "as issued"
    INVOICES ||--o{ INVOICE_LINES : has
    FEE_ITEMS ||--o{ INVOICE_LINES : "priced from"
    INVOICE_LINES ||--o{ INVOICE_LINE_TAXES : taxed
    TAX_RATE_VERSIONS ||--o{ INVOICE_LINE_TAXES : "rate used"
    INVOICES ||--o{ CREDIT_NOTES : "corrected by"
    CREDIT_NOTES ||--o{ CREDIT_NOTE_LINES : has
    PROVIDER_ACCOUNTS ||--o{ PAYMENTS : receives
    PROVIDER_ACCOUNTS ||--o{ PROVIDER_EVENTS : "webhooks"
    PAYMENTS ||--o{ PAYMENT_ALLOCATIONS : "allocated, AO"
    INVOICES ||--o{ PAYMENT_ALLOCATIONS : "paid by"
    PAYMENTS ||--o{ REFUNDS : "refunded by"
    PAYMENTS ||--o{ DISPUTES : "disputed in"
    PROVIDER_ACCOUNTS ||--o{ PROVIDER_STATEMENTS : statements
    PROVIDER_STATEMENTS ||--o{ STATEMENT_LINES : lines
    STATEMENT_LINES ||--o{ RECONCILIATION_MATCHES : "matched by"

    FEE_SCHEDULES {
        uuid tenant_id PK "HQ default or franchise"
        uuid id PK
        uuid program_id "loose"
    }
    FEE_SCHEDULE_VERSIONS {
        uuid tenant_id PK
        uuid id PK
        uuid fee_schedule_id FK
        int version_no
        date effective_from
    }
    FEE_ITEMS {
        uuid tenant_id PK
        uuid id PK
        uuid fee_schedule_version_id FK
        text kind
        bigint amount_minor
        char currency
    }
    TAX_CODES {
        uuid id PK
        text jurisdiction
        text code
    }
    TAX_RATE_VERSIONS {
        uuid id PK
        uuid tax_code_id FK
        int rate_bp
        date valid_from
    }
    INVOICES {
        uuid tenant_id PK "issuer"
        uuid id PK
        text series_code
        text invoice_number "set at issue"
        uuid bill_to_person_id "loose"
        char currency
        text status "draft issued"
        date due_on
    }
    INVOICE_BILL_TO {
        uuid tenant_id PK
        uuid invoice_id PK, FK
        bytea legal_name_enc "legal retention copy"
        bytea address_enc
    }
    INVOICE_LINES {
        uuid tenant_id PK
        uuid invoice_id PK, FK
        int line_no PK
        uuid fee_item_id FK
        bigint amount_minor "price snapshot"
    }
    INVOICE_LINE_TAXES {
        uuid tenant_id PK
        uuid invoice_id PK, FK
        int line_no PK, FK
        uuid tax_rate_version_id PK, FK
        bigint tax_minor
    }
    CREDIT_NOTES {
        uuid tenant_id PK
        uuid id PK
        uuid invoice_id FK
        text credit_note_number
    }
    CREDIT_NOTE_LINES {
        uuid tenant_id PK
        uuid credit_note_id PK, FK
        int line_no PK
        bigint amount_minor
    }
    PROVIDER_ACCOUNTS {
        uuid tenant_id PK
        uuid id PK
        text provider
    }
    PROVIDER_EVENTS {
        uuid tenant_id PK
        uuid id PK
        uuid provider_account_id FK
        text provider_event_id UK
        bytea payload_sha256
    }
    PAYMENTS {
        uuid tenant_id PK
        uuid id PK
        uuid provider_account_id FK
        text provider_payment_ref UK
        bigint amount_minor
        char currency
        text status "pending succeeded failed"
    }
    PAYMENT_ALLOCATIONS {
        uuid tenant_id PK
        uuid id PK
        uuid payment_id FK
        uuid invoice_id FK
        bigint amount_minor
    }
    REFUNDS {
        uuid tenant_id PK
        uuid id PK
        uuid payment_id FK
        bigint amount_minor
        uuid requested_by
        uuid approved_by
    }
    DISPUTES {
        uuid tenant_id PK
        uuid id PK
        uuid payment_id FK
        text status
    }
    PROVIDER_STATEMENTS {
        uuid tenant_id PK
        uuid id PK
        uuid provider_account_id FK
        date period_end
    }
    STATEMENT_LINES {
        uuid tenant_id PK
        uuid statement_id PK, FK
        int line_no PK
        text kind
        bigint amount_minor
    }
    RECONCILIATION_MATCHES {
        uuid tenant_id PK
        uuid id PK
        uuid statement_id FK
        int line_no FK
        text matched_type
        uuid matched_id
    }
```

### 1.10 Finance: ledger and settlements (`finance`)

```mermaid
erDiagram
    LEDGER_ACCOUNTS ||--o| ACCOUNT_BALANCES : "enforced balance"
    LEDGER_ACCOUNTS ||--o{ JOURNAL_LINES : "posted to, AO"
    JOURNAL_ENTRIES ||--|{ JOURNAL_LINES : "balanced per currency, AO"
    JOURNAL_ENTRIES ||--o| JOURNAL_ENTRIES : reverses
    JOURNAL_ENTRIES ||--o{ FX_CONVERSIONS : "FX legs, AO"
    EXCHANGE_RATES ||--o{ FX_CONVERSIONS : "rate used"
    ACCOUNTING_PERIODS ||--o{ JOURNAL_ENTRIES : contains
    ACCOUNTING_PERIODS ||--o{ ACCOUNT_BALANCE_SNAPSHOTS : "closing balances"
    REVENUE_SCHEDULES ||--o{ REVENUE_SCHEDULE_LINES : "recognised by"
    REVENUE_SCHEDULE_LINES ||--o| JOURNAL_ENTRIES : "posted as"
    ROYALTY_RULES ||--o{ SETTLEMENTS : "applied in"
    SETTLEMENTS ||--o{ SETTLEMENT_LINES : "itemised"
    SETTLEMENTS ||--o{ JOURNAL_ENTRIES : "two books"
    PAYOUT_ACCOUNTS ||--o{ PAYOUT_ACCOUNT_VERSIONS : "dual approved, AO"
    PAYOUT_ACCOUNT_VERSIONS ||--o{ PAYOUTS : "paid to"
    SETTLEMENTS ||--o{ PAYOUTS : "paid by"

    LEDGER_ACCOUNTS {
        uuid tenant_id PK "book owner"
        uuid id PK
        char currency UK
        text code
        text type
        text holder_type "none student tenant provider"
        uuid holder_id
        bool enforce_balance
    }
    ACCOUNT_BALANCES {
        uuid tenant_id PK, FK
        uuid account_id PK, FK
        bigint posted_minor
        bigint version
    }
    ACCOUNTING_PERIODS {
        uuid tenant_id PK
        uuid id PK
        date period_start
        date period_end
        text status "open closing closed"
    }
    JOURNAL_ENTRIES {
        uuid tenant_id PK
        uuid id PK
        date effective_on
        timestamptz recorded_at
        uuid period_id FK
        text kind
        text idempotency_key UK
        bytea request_hash
        uuid reverses_entry_id FK
        uuid settlement_id FK
        xid8 created_xid "seal"
    }
    JOURNAL_LINES {
        uuid tenant_id PK
        uuid entry_id PK, FK
        int line_no PK
        uuid account_id FK
        char currency FK
        bigint amount_minor "+ debit, - credit"
        bigint account_version
    }
    FX_CONVERSIONS {
        uuid tenant_id PK
        uuid id PK
        uuid entry_id FK
        uuid exchange_rate_id FK
        bigint from_amount_minor
        bigint to_amount_minor
        bigint residual_minor
    }
    EXCHANGE_RATES {
        uuid id PK
        char base_currency
        char quote_currency
        numeric rate "20,10"
        text source
        timestamptz as_of
    }
    ACCOUNT_BALANCE_SNAPSHOTS {
        uuid tenant_id PK
        uuid account_id PK
        uuid period_id PK, FK
        bigint closing_minor
    }
    REVENUE_SCHEDULES {
        uuid tenant_id PK
        uuid id PK
        uuid invoice_id
        int line_no
        date starts_on
        date ends_on
    }
    REVENUE_SCHEDULE_LINES {
        uuid tenant_id PK
        uuid schedule_id PK, FK
        date period_start PK
        bigint amount_minor
        uuid journal_entry_id FK
    }
    ROYALTY_RULES {
        uuid tenant_id PK "HQ"
        uuid id PK
        uuid franchise_tenant_id "loose"
        uuid agreement_version_id "loose"
        text basis "default net_receipts"
        int rate_bp
        bigint amount_minor
        text collection_party
        text status
    }
    SETTLEMENTS {
        uuid tenant_id PK
        uuid id PK
        uuid royalty_rule_id FK
        date period_start
        date period_end
        jsonb formula_snapshot
        bytea calc_sha256
        text status
    }
    SETTLEMENT_LINES {
        uuid tenant_id PK
        uuid settlement_id PK, FK
        int line_no PK
        text source_type
        uuid source_id
        bigint gross_minor
        bigint tax_minor "excluded"
        bigint refund_minor
        bigint chargeback_minor "lost only"
        bigint eligible_base_minor
        bigint converted_minor
    }
    PAYOUT_ACCOUNTS {
        uuid tenant_id PK
        uuid id PK
        text status
    }
    PAYOUT_ACCOUNT_VERSIONS {
        uuid tenant_id PK
        uuid id PK
        uuid payout_account_id FK
        bytea details_enc
        uuid requested_by
        uuid approved_by
        uuid second_approver_id
    }
    PAYOUTS {
        uuid tenant_id PK
        uuid id PK
        uuid payout_account_version_id FK
        uuid settlement_id FK
        bigint amount_minor
    }
```

Note: `EXCHANGE_RATES` is global reference data in `finance`; `FX_CONVERSIONS` references it inside the same schema.

---

## 2. Tables and columns by module

The conventions in section 0 apply to every table and are not repeated. "Kind" uses the codes in section 0.

### 2.1 `ref`: global reference data

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `countries` | R | `code text` PK with `CHECK (code ~ '^[A-Z]{2}$')`, `name`, `default_currency`, `default_timezone` | The only copy. Pushed from the control plane (D23) |
| `currencies` | R | `code text` PK with `CHECK (code ~ '^[A-Z]{3}$')`, `name`, `minor_unit_exponent smallint` | The only copy (D5). Other schemas hold `currency text` with `CHECK (currency ~ '^[A-Z]{3}$')` (not `char(3)`, which pads with blanks; built in M0 task 8) and validate through the API |
| `languages` | R | `code text` PK (BCP 47), `name`, `direction` (ltr / rtl) | REG-03 right-to-left support |
| `accommodation_types` | R | `code` PK, `label`, `extra_time_bp` (basis points, nullable), `status` (active / retired) | Milestone 1 task 67 (Decisions 46): configurable accommodation types from `refdata/ref.json` (`accommodationTypes`; the production file holds none until the owner's accommodations policy); instructions, never reasons |

### 2.2 `core`: tenancy, identity and authorization

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `tenants` | Gr | `id` PK, `type` (hq / region / country / master_franchise / franchise / centre), `name`, `legal_name`, `country_code` (loose), `home_cell`, `timezone`, `status` (prospect / applicant / due_diligence / approved / contracted / onboarding / active / suspended / expired / terminated / exited), `source_type` (franchise_application / centre_request; NULL for hq, region, country), `source_id`, `valid_from`, `valid_to`, `row_version`; `UNIQUE (source_type, source_id)` | FMS-01, FMS-08. Exactly one `hq` row per cell (partial unique index); its id is also compiled into `app.hq_tenant_id()`. RLS: `SELECT` only, `id = ANY(app.tenant_ids())` for `app_api`, `app.scope_all()` for `app_api_hq`. **No app role writes it:** rows are created by `core.create_tenant()` and changed by `core.reparent_tenant()` and `core.set_tenant_status()` (2.19) |
| `tenant_parents` | G, SD | `tenant_id` → tenants, `valid_from`, `parent_id` → tenants, `valid_to`; PK `(tenant_id, valid_from)`; `EXCLUDE USING gist (tenant_id WITH =, tstzrange(valid_from, valid_to) WITH &&)` | Effective-dated parent history: a settlement for last quarter can see who the master franchise was then. Written only by `core.create_tenant()` and `core.reparent_tenant()` (owner `fn_core_tenancy`) under the tree advisory lock, which also check cycles and allowed parent types (D13). App roles: `SELECT` only |
| `tenant_closure` | G, SD | `ancestor_id`, `descendant_id`, `depth`; PK `(ancestor_id, descendant_id)`; index `(descendant_id)` | Current tree, maintained in the same transaction by `core.create_tenant()` and `core.reparent_tenant()`. App roles: `SELECT` only. Feeds the scope array and the OpenFGA sync |
| `tenant_status_changes` | T | `tenant_id` → tenants (the franchise), `from_status`, `to_status`, `approval` (single / single_reviewed / two_person), `permission_code`, `reason_code`, `reason` (confidential), `requested_by` → persons, `requested_at`, `expires_at` (two-person only, 7 days), `state` (pending / applied / rejected / expired / superseded), `decided_by`, `decided_at`, `decision_reason_code`, `applied_at`, `applied_xid`, `review_state` (pending / upheld / overturned; suspensions only), `reviewed_by`, `reviewed_at`, `review_reason_code`; PK `(tenant_id, id)`; unique pending per tenant | The franchise lifecycle's approval evidence (FMS-08; Milestone 1 task 15; Decisions 9 and 12). Read on `app_api` only with the HQ tenant in scope (franchise staff see none) and never the `reason` column (column grants); `app_api_hq` reads the whole row; `status_history` gets codes only, never the reason text. Written only by `core.set_tenant_status()`, `core.approve_tenant_status_change()`, `core.reject_tenant_status_change()` and `core.review_tenant_suspension()` (owner `fn_core_tenancy`); app roles `SELECT` in scope. A trigger on `tenants` refuses any status change without an applied row of the same transaction; another lets a franchise or master franchise be inserted only as `approved` (the earlier steps live on `franchise.applications`, task 19) |
| `tenant_domains` | T | Moved to 2.4 `franchise.tenant_domains` (Milestone 1 task 21, decision log 2026-12-22) | FMS-07; also held in the control plane for routing |
| `tenant_integrations` | T | `kind`, `secret_ref` (Secrets Manager ARN, never the secret), `status`, `revoked_at` | TEN-09 offboarding revokes them |
| `persons` | Pn | `id` PK, `identity_hmac bytea`, `identity_hmac_key_version smallint`, `status` (active / deceased / erased), `erased_at` | One row per human being. No names. Index on `identity_hmac` for duplicate detection (not unique: duplicates are flagged, not refused). Erasure sets `identity_hmac` to NULL; the copy in the control-plane student index is cleared by the `control_plane_index` DSR task (D14). Milestone 1 task 25: set at application submission (keyed HMAC of the normalised given and family name and the birth date, input format `v1`; no national ID in the pilot) through `core.index_applicant_identity()`, cleared by `core.unindex_applicant_identity()` once every application of the person is withdrawn; staff persons get none; in the single cell this column stands in for the control-plane index (D23) |
| `person_pii` | Pn | `person_id` PK → persons, `dek_id`, `given_name_enc`, `family_name_enc`, `preferred_name_enc`, `date_of_birth_enc`, `email_enc`, `email_hmac`, `phone_enc`, `phone_hmac`, `address_enc`, `emergency_contact_enc`, `nationality_code`, `hmac_key_version`, `row_version` | **The one record of a person's personal data** (D14). Indexes on `email_hmac`, `phone_hmac`. RLS: self, `app_api_hq` scope, or a current link in `core.person_tenant_links` (`valid_from <= now() AND (valid_to IS NULL OR valid_to > now())`); DDL in 2.19. Erasure sets `email_hmac` and `phone_hmac` to NULL (D14). `GET /v1/me` `displayName` (owner decision 2026-12-19, Q-11): the caller's own `preferred_name_enc`, else `given_name_enc`, decrypted for that person only and metered per person; privacy class `pii`; never stored anywhere else and no plain column |
| `person_identifiers` | Pn | `person_id` → persons, `scheme` (national_id / passport / lti_sub / oneroster_master / orcid / esi), `issuer`, `value_enc`, `value_hmac`, `valid_from`, `valid_to`; `UNIQUE (scheme, issuer, value_hmac)` | OneRoster `userIds`, LTI `sub` per platform, European Student Identifier. Erasure sets `value_hmac` to NULL (D14) |
| `person_tenant_links` | Pn, SD | `tenant_id`, `person_id` → persons, `reason` (staff / student / applicant / guardian), `source_ref_id`, `source_event_id`, `valid_from`, `valid_to`; PK `(tenant_id, person_id, reason, valid_from)`; `UNIQUE (source_event_id)`; index `(person_id)` | **Personal-data scope**, a projection (3.2): staff rows from `memberships` in the same transaction; student rows from `sis.student_tenant_links` events; applicant rows from `admissions.applications` events. Written only by `core.apply_person_link()` (owner `fn_core_person_links`, 2.19); `source_event_id` makes it idempotent. App roles: `SELECT` only |
| `guardianships` | Pn | `guardian_person_id` → persons, `ward_person_id` → persons, `relationship`, `valid_from`, `valid_to`, `verified_by`, `verified_at`, `evidence_file_id` | REG-04. Guardian consent refers to it |
| `accounts` | Pn | `person_id` → persons, `idp_issuer`, `idp_subject`, `status` (active / locked / closed); `UNIQUE (idp_issuer, idp_subject)` | Login data lives only in Keycloak. `sub` is unique only per issuer or realm |
| `service_principals` | G | `code UNIQUE`, `kind` (service / agent_runtime / job), `db_role`, `owner_team`, `status` | The audit `actor_id` of services and agents; included in access reviews |
| `memberships` | T | `person_id` → persons, `kind` (staff / contractor / owner), `title`, `origin` (invitation / new_person / seed), `invitation_id` (composite FK; required when `origin = 'invitation'`), `valid_from`, `valid_to`, `status` (active / suspended / ended), `ended_reason`; `EXCLUDE USING gist (tenant_id WITH =, person_id WITH =, kind WITH =, tstzrange(valid_from, valid_to) WITH &&)` | **Staff only** (D4). Students and applicants act through self scope. **No `INSERT` for app roles:** created only by `core.accept_invitation()` or `core.create_staff_person()` (owner `fn_core_memberships`, 2.19); `app_api` may update only `title`, `status`, `valid_to` and `ended_reason` in its tenants |
| `invitations` | T | `kind`, `title`, `email_hmac` (blind index of the invitee's email), `token_sha256 bytea` (the token itself is only in the invitation email), `invited_by`, `expires_at`, `status` (pending / accepted / revoked / expired), `accepted_at`, `accepted_person_id`, `token_attempt` (the delivery attempt that issued the current token hash), `email_enc bytea` and `email_dek_id uuid` (the invitee's address encrypted under the invitation's own key until it ends, then cleared and the key destroyed; an erasure clears the ciphertext at once); `UNIQUE (token_sha256)` | Proof that a person agreed to join a tenant. Created by `core.invite_member_v2()` (Milestone 2 task 3; a row trigger refuses one without an address); emailed once by the notification job, which makes the token; accepted only in the invitee's own session (2.19). Tokens expire after 7 days. The API roles read every column but the address, its key and the token hash |
| `roles` | R | `code UNIQUE`, `name`, `description`, `scope_level` (hq / region / country / franchise / centre / self), `object_scope_type` (NULL / course_offering / section / assessment_delivery / exam_sitting), `inherits_down`, `allows_global_scope` (default false; 02 D3), `requires_mfa`, `is_privileged`, `requires_approval`, `grant_needs_second_approver` (privileged roles only: a grant needs a second approver who is neither the requester nor the first approver, holds an active HQ membership with a current, approved, unrevoked grant of an active HQ privileged role, and holds no role in conflict with the role being granted; added 2026-12-20, Milestone 1 task 1), `max_grant_days`, `status` (active / retired) | **The role catalog**, HQ-defined: authored, second-approved and audited in the control plane, synced to cells by `app_refdata_sync` (decided 2026-12-17; 02 D16, D23) (FMS-09) |
| `permissions` | R | `code text` PK (`module.resource.action`), `module`, `description`, `is_sensitive` | Defined in code next to the endpoints; registered in the control plane and synced to cells by `app_refdata_sync` |
| `role_permissions` | R | `role_id` → roles, `permission_code` → permissions; PK both | Junction |
| `role_grantability` | R | `grantor_role_id` → roles, `grantable_role_id` → roles; PK both | Junction; replaces the v1 `uuid[]` array |
| `role_removability` | R | `remover_role_id` → roles, `removable_role_id` → roles; PK both | Who may end the membership of, offboard or sign out a holder of a role, and revoke its grants (target protection; added 2026-12-19). Separate from grantability: appointing and removing are different duties |
| `role_conflicts` | R | `role_a_id`, `role_b_id`, `reason`; PK both; `CHECK (role_a_id < role_b_id)` | Static separation of duties, checked across overlapping scopes (D16) |
| `sod_rules` | R | `action_a`, `action_b` (permission codes), `same_object bool`, `reason` | Object-level separation (approver ≠ requester) as data |
| `role_grants` | T | `membership_id` (composite FK), `role_id` → roles, `scope_object_type`, `scope_object_id` (loose), `scope_key uuid GENERATED ALWAYS AS (coalesce(scope_object_id, '00000000-0000-0000-0000-000000000000')) STORED`, `kind` (standard / delegation / break_glass), `status` (requested / approved / rejected / revoked), `purpose`, `reason`, `valid_from`, `valid_to`, `requested_by`, `requested_at`, `approved_by`, `approved_at`, `second_approver_id`, `revoked_at`, `revoked_by`, `revoke_reason`, `row_version` | One table for normal, delegated and break-glass grants (FMS-09, TEN-05). Only `status = 'approved'` and `revoked_at IS NULL` gives access. Approval `CHECK`s that fail on NULL, the approver ≠ grantee trigger and the break-glass rules are in 2.19; approval and revocation columns are write-once (trigger); `EXCLUDE USING gist (tenant_id WITH =, membership_id WITH =, role_id WITH =, scope_key WITH =, tstzrange(valid_from, valid_to) WITH &&) WHERE (revoked_at IS NULL)`. Never deleted |
| `access_review_campaigns` | T | `name`, `period_start`, `period_end`, `owner_person_id`, `due_at`, `status` (open / closed) | Quarterly recertification |
| `access_review_items` | T | `campaign_id` (composite FK), `role_grant_id` (composite FK), `reviewer_person_id`, `decision` (keep / revoke / modify), `decided_at`, `comment`, `auto_revoked_at` | Privileged grants without a decision are revoked at `due_at` |
| `authz_sync_runs` | G | `started_at`, `finished_at`, `expected_tuples`, `missing`, `extra`, `repaired`, `status` | Hourly OpenFGA drift check (D16) |
| `files` | T | `purpose` (code registry), `owner_person_id`, `module`, `s3_key` (generated: `tenants/<tenant>/files/<id>`, or `sensitive/<tenant>/files/<id>`), `s3_version_id` (the checked version), `sha256 bytea`, `size_bytes`, `content_type` (PDF / PNG / JPEG), `classification` (public / internal / confidential / sensitive), `status` (awaiting_upload / uploaded / available / rejected), `scan_status` (pending / clean / infected / error), `rejection_reason`, `retention_category`, `uploaded_by`, `upload_expires_at`, `uploaded_at`, `scanned_at` | Human-managed documents only. **Not** for AI payloads (D11). Downloadable only when `available` (clean scan, pinned version); status steps in a trigger (Milestone 1 task 6, decision log 2026-12-21) |
| `data_exports` | G | `tenant_id` → tenants (whose data; HQ for an export across tenants), `kind` (finance_report / tenant_offboarding; decides the requester's permission), `purpose_code`, `requested_by`, `requested_at`, `subject_count` (≤ 50 000), `tenant_count` (≤ 500), `row_count` (≤ 500 000), `contains_personal_data`, `is_bulk` (generated: more than 500 people or more than one tenant, Q-6), `status` (requested / approved / rejected / expired / ready), `expires_at` (72-hour decision window, then 24 hours to produce), `decided_by`, `decided_at`, `released_at` and the released counts (never above the approved ones) | Restricted exports (TEN-05, CMS-FIN-06), built in Milestone 1 task 57: every export needs a second person (`core.data_export.approve` on HQ, standard grant, never the requester): `CHECK (decided_by IS NULL OR decided_by <> requested_by)`; per requester at most 10 requests and 3 bulk requests per rolling 24 hours and one open bulk export; written only by `fn_core_identity` definers. Kind G (HQ-operational: IDs, codes and counts; requesters and approvers are HQ), not T as first drafted. The package storage and `file_id` come with tasks 52 and 66 |
| `break_glass_reviews` | G | `grant_tenant_id`, `grant_id` (composite FK → role_grants, UNIQUE: one review per grant), `grantee_person_id`, `requested_by`, `approved_by`, `second_approver_id` (copied when the review opens), `ended_at`, `end_reason` (expired / revoked), `status` (pending / reviewed), `outcome` (justified / not_justified), `finding_code` (required when not justified), `reviewed_by`, `reviewed_at` | Independent review of each ended break-glass grant (TEN-05, Milestone 1 task 57). `CHECK` the reviewer is never the grantee, the requester or an approver; opened by the worker sweep, which alerts every independent security auditor once |
| `hq_access_alerts` | G | `kind` (break_glass_review / bulk_export), `review_id` or `export_id`, `recipient_person_id`; UNIQUE per subject and recipient | One email and in-app notice per security auditor (Milestone 1 task 57) |

### 2.3 `privacy`: consent, requests, retention and holds

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `purposes` | R | `code` PK, `description`, `legal_basis` (consent / contract / legal_obligation / legitimate_interest / vital_interest / public_task), `requires_consent` | Recording, proctoring, marketing, alumni directory, record exchange… |
| `notices` / `notice_versions` | R | notice: `code UNIQUE`, `title`; version: `notice_id`, `version_no`, `locale`, `country_code` (NULL = all countries), `file_id`, `effective_from date`, `status` (published / retired); `UNIQUE (notice_id, version_no, locale)`; `CHECK (status <> 'published' OR file_id IS NOT NULL)` | The text shown is a separate artefact from the consent record (ISO/IEC TS 27560) |
| `notice_version_purposes` | R | `notice_version_id`, `purpose_code`; PK both | Junction |
| `consent_events` (AO) | T | `subject_type` (person / lead), `subject_id` (loose), `purpose_code` → purposes, `notice_version_id` → notice_versions, `action` (given / withdrawn / renewed / refused / expired), `method` (web / paper / api / recorded_verbal), `given_by_person_id` (guardian, loose), `guardianship_id` (loose), `captured_by`, `evidence_file_id`, `subject_ref_type`, `subject_ref_id` (for example one recording), `receipt_file_id`, `occurred_at`; index `(subject_id, purpose_code, occurred_at DESC)` | CMS-ADM-02, LMS-CLASS-02, LMS-EXAM-04, CMS-SVC-05, REG-04, HEF-13. Current state is the view `current_consents` (latest event per subject, purpose and subject ref) |
| `dsr_requests` | T | `tenant_id` = HQ, `subject_person_id` (loose), `requested_by`, `kind` (access / rectify / erase; restrict, port, object later), `rectify_fields` (codes), `received_via` (self_service / email / post / phone / in_person), `received_at`, `due_at` (30 days, once extended to at most 90: `extended_at`, `extension_reason_code`), `intake_approved_by` (second officer for a request recorded for someone else), `identity_verified_at`, `verified_by`, `verification_method`, `status` (received / in_progress / awaiting_approval / approved / completed / rejected), `handled_by`, `approved_by`, `outcome` (exported / rectified / erased / erased_with_exceptions), `refusal_basis`, `completed_at`; one open request per subject and kind | SEC-08 (Milestone 1 task 46). Steps and four eyes held by `privacy.guard_dsr_request_change_v2()` (task 67c follow-ups: an approved erasure is closed as `rejected` only with the basis `legal_hold`, only while a person hold another officer placed is active, on its own step-up route); timeline in `privacy.status_history` |
| `dsr_tasks` | T | `request_id` (composite FK), `target` (core_identity / key_store / keycloak / franchise_application / files / finance / audit / academic_record in the pilot; later modules and outside systems), `action` (erase / shred / keep), `retention_rule_id` and `exemption_code` (for keep), `status` (pending / done / kept), `manual`, `completed_by`, `completed_at` | The erasure plan and its evidence (task 46). Kept targets name their retention rule. `s3_ai_payloads` and the other D14 targets join when their data exists |
| `retention_rules` | R | `id`, `data_category`, `country_code` (NULL = default), `version_no`, `legal_basis`, `keep_for_months` (NULL = permanent, action keep), `trigger_event` (created / course_end / graduation / withdrawal / last_activity / contract_end / conversion / closed), `action` (delete / anonymise / shred / archive / keep), `legal_review` (pending / confirmed), `valid_from`, `status` (published / retired); `UNIQUE NULLS NOT DISTINCT (data_category, country_code, version_no)` | Partition drops and erasure jobs read this. Pilot defaults of Decisions 38, all pending legal review (task 46). Credential-verification data is kept under legal obligation |
| `legal_holds` | T | `tenant_id` = HQ, `scope_type` (person / tenant in the pilot; audit_stream / partition / case later), `scope_id`, `reason_code`, `case_reference` (a code), `placed_by`, `placed_at`, `release_requested_by`, `release_requested_at`, `release_reason_code`, `released_by` (never the requester or the held person), `released_at` | Checked before any erasure or purge (task 46) |
| `dsr_exports` | T | `request_id` (one per request), `subject_person_id`, `dek_id`, `package_enc` (the JSON package under the subject's key, NULL once purged), `package_sha256`, `size_bytes`, `sections` (counts), `redactions` (category, field, exemption, count; never a value), `prepared_by`, `released_at` (with the second approval), `purged_at` | Access exports (task 46); purged by retention (`dsr_export_package`) |
| `dsr_export_links` | T | `export_id`, `person_id` (the subject's own account), `token_sha256`, `expires_at` (5 minutes), `used_at` (single use) | Download links (task 46) |
| `status_history`, `idempotency_keys` | T | As in 2.18 | The module's own timeline (requests, holds) and keys (task 46, D9) |
| `pseudonym_keys` | G | `purpose_code`, `key_version`, `kms_key_ref`, `created_at`, `retired_at`, `destroyed_at` | Keys for per-purpose analytics pseudonyms (D14); the keys themselves stay in KMS |
| `refdata_new_parents` | G | `txid xid8`, `parent_table`, `parent_id`; PK all three | Transaction-local registry of the reference parents inserted in the current transaction, for the child-row wall: written by `privacy.refdata_register_parent()` and read by `privacy.refdata_parent_is_new()`, both definers owned by `fn_core_refdata`; no grant to any login role; rows of ended transactions are removed (Milestone 1 task 1, P-xmin, D9) |

### 2.4 `franchise`: franchise network

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `applications` | T | `tenant_id` = the reviewing tenant (HQ in Phase 1), `applicant_person_id` (loose), `proposed_parent_tenant_id` (loose), `proposed_type`, `franchise_model` (online / support_centre / hybrid / master), `legal_entity_name`, `registration_number`, `country_code`, `city`, `dek_id` (data key of the owners' names), `status` (draft / submitted / due_diligence / approved / rejected / withdrawn), `submitted_at`, `decided_by`, `decided_at`, `decision_reason_code`, `created_tenant_id` (loose) | FMS-05, FMS-08 (draft = prospect, submitted = applicant). Status steps and who takes them held by a trigger; one open application per applicant; drafts invisible to HQ (Milestone 1 task 19, decision log 2026-12-22) |
| `application_owners` | T | `application_id`, `full_name_enc` (envelope under the application's `dek_id`), `ownership_bp`, `is_applicant`; PK `(tenant_id, id)` | Beneficial ownership; owners are not global persons (task 19) |
| `application_documents` | T | `application_id`, `kind` (legal_entity / business_plan / reference / funding / jurisdictional / ownership / other), `file_id` (a checked `core.files` row of purpose `franchise.application`), `attached_by` | FMS-05; the business plan is a document kind, not a column |
| `due_diligence_checks` | T | `application_id`, `check_type` (risk / finance / legal / academic), `status` (pending / passed / failed), `opened_by`, `reviewer_person_id`, `outcome_reason_code`, `evidence_file_id`, `decided_at`; one per type | Approval needs all four `passed`; the decider recorded none of them (approver ≠ reviewer) |
| `idempotency_keys`, `status_history` | T | as data model 2.18 | The module's own keys and timeline (D9; task 19) |
| `agreements` | T | `tenant_id` = the franchise, `application_id` (plain reference: the application belongs to the reviewing tenant), `status` (draft / signed / active / expired / terminated), `created_by`; `UNIQUE (tenant_id)` | One per franchise relationship; only HQ-scoped callers write (Milestone 1 task 20, decision log 2026-12-22) |
| `agreement_versions` | T | `agreement_id`, `version_no`, `franchise_type` (online / support_centre / hybrid / master), `effective_from date`, `expires_on date`, `renewal_notice_days`, `renewal_notice_on` (generated), `sub_franchising_allowed`, `status` (draft / signed / withdrawn), `prepared_by`, `signed_file_id`, `signature_provider`, `signature_reference`, `evidence_recorded_by`, `evidence_recorded_at`, `signed_at`; `UNIQUE (tenant_id, agreement_id, version_no)`; one draft per agreement | Immutable once signed (FMS-06); signed with evidence and two approvals by different people, neither the preparer nor the evidence recorder (task 20, Q-19) |
| `agreement_programs` | T | `agreement_version_id`, `program_id` (loose), `capacity` | **Commercial permission** to sell a program (3.4) |
| `agreement_services` | T | `agreement_version_id`, `service_code` (recruitment / admissions_support / learner_support / centre_operations / exam_invigilation) | FMS-02 permitted services; never `centre_operations` for an online-only franchise |
| `agreement_contributors` | T | `agreement_version_id`, `person_id`, `created_at`; PK all three keys | Everyone who changed a version's content (task 20); written only by a definer trigger, append-only; no contributor approves (four eyes) |
| `agreement_approvals` | T | `agreement_version_id`, `approver_person_id`, `signed_file_id` (the document reviewed), `reason_code`, `approved_at`; `UNIQUE (tenant_id, agreement_version_id, approver_person_id)` | FMS-06 approval history; append-only (task 20) |
| `territories` | R | `country_code`, `parent_id` → territories, `area_code` (ISO 3166-2 or national code), `level` (country / region / district / city), `name`; `UNIQUE (country_code, area_code)` | An admin-area tree (DB-19); a country's root area has the country code as its area code (the enrollment gate finds it so, task 20). PostGIS only when "which territory holds this address" is needed. Authored in the control plane; written in the cell only by `app_refdata_sync` (02 D2) |
| `territory_closure` | R | `ancestor_id`, `descendant_id`, `depth`; PK both | For overlap by ancestry |
| `territory_rights` | T | `agreement_version_id` (composite FK), `territory_id` → territories, `exclusivity` (exclusive / non_exclusive), `online_recruitment_rule` (allowed / not_allowed), `valid_from`, `valid_to`, `created_by` | FMS-03. The definer trigger `franchise.check_territory_overlap()` (task 20), for every writer, refuses an exclusive right if another tenant holds a reserving right on the same area, an ancestor or a descendant, and any right against another tenant's exclusive one, under the keyed advisory lock class of key 15 (`pg_advisory_xact_lock(73868515, hashtext(root territory id))`). A right reserves while its version is a draft, or is signed until a later signed version starts; withdrawn drafts reserve nothing. No EXCLUDE constraint, since reservation depends on the version (decision log 2026-12-22) |
| `territory_exceptions` | T | `territory_right_id`, `kind`, `description`, `approved_by`, `valid_from`, `valid_to` | FMS-03 exceptions |
| `centre_details` | T | `tenant_id` PK (a centre tenant), `capacity`, `opening_hours jsonb`, `emergency_contact_person_id` (loose), `accessibility_notes` | 1:1 extension of a centre tenant (OPS-04). The emergency contact is a person, not copied text |
| `rooms` | T | `name`, `capacity`, `step_free_access`, `equipment jsonb` | |
| `bookings` | T | `room_id`, `purpose` (class / exam / appointment), `starts_at`, `ends_at`, `booked_by`; `EXCLUDE USING gist (tenant_id WITH =, room_id WITH =, tstzrange(starts_at, ends_at) WITH &&)` | No double booking; capacity checked (OPS-04) |
| `staff_checks` | T | `membership_id` (loose), `kind` (training / background_check / certification), `outcome` (passed / failed / not_applicable), `checked_on`, `expires_on`, `evidence_file_id` (never for a background check), `reason_code`, `recorded_by`, `recorded_at`; append-only | OPS-05. Milestone 1 task 21: the latest unexpired check of a membership and kind counts (`franchise.current_staff_checks()`); `not_applicable` only for a background check where the law forbids it; background check documents are never uploaded (special-category data). Franchise staff admins (`core.membership.manage`) and HQ record them in the tenant's scope |
| `onboarding_tasks` | T | `code` (FMS-07 items and the HEF items that gate the pilot), `status` (done / not_applicable / reopened), `evidence_file_id`, `reason_code`, `recorded_by`, `recorded_at`; append-only, the latest entry of a code is its state | FMS-07 checklist (Milestone 1 task 21; Decisions 30). HQ writes only; `authorized_domains` needs a verified domain and `staff_training` a current passed training check first; not applicable only for `payment_configuration` (HQ collects, Q-8) and `hef_15_regulatory_reporting` (Q-14) |
| `tenant_domains` | T | `domain` (lower-case; unique while not revoked), `verification_token` (the DNS TXT value), `status` (pending / verified / revoked), `added_by`, `verified_by`, `verified_at`, `revoked_by`, `revoked_at` | FMS-07 authorized domains (Milestone 1 task 21; moved here from 2.2 `core.tenant_domains`, decision log 2026-12-22): verified by the `_ivu-verification.<domain>` TXT record; HQ writes only |
| `teach_out_plans` | T | `version_no`, `successor_tenant_id` (loose; HQ in the pilot), `plan_file_id`, `status` (draft / approved / active / closed), `prepared_by`, `approved_by` (never the preparer), `approved_at`; one draft and one approved or active plan at a time | REG-06, HEF-12 (Milestone 1 task 21; moved here from 2.13 `compliance`, decision log 2026-12-22); `funded` is not a column: it is true when the latest decided funding check is `sufficient` (`franchise.teach_out_funded()`); creates `teach_out` student links (task 51) |
| `teach_out_funding_checks` | T | `plan_id`, `reason` (activation / term_start / enrolment_rise / renewal / top_up), `recheck_id`, `instrument` (deposit / bank_guarantee), `currency`, `amount_minor`, `term_cost_minor`, `delivery_cost_6m_minor`, `required_minor` (generated: the larger of the two costs), `evidence_file_id`, `enrolled_count`, `submitted_by`, `status` (submitted / sufficient / shortfall / evidence_rejected), `checked_by` (never the submitter), `checked_at`, `checked_on` | Decisions 37 and 44 (Milestone 1 task 21): the outcome of a confirmed check follows from the amounts; amounts are HQ-only (franchise staff do not read them) |
| `teach_out_rechecks` | T | `trigger` (term_start / enrolment_rise), `trigger_ref`, `enrolled_count`, `opened_at`; `UNIQUE (tenant_id, trigger, trigger_ref)`; append-only | Decisions 44 (Milestone 1 task 21): opened only by `franchise.open_teach_out_recheck()` (owner `fn_franchise_onboarding`) from the worker's daily job |
| `renewal_cases` | T | `agreement_version_id` (the version up for renewal), `status` (open / renewed / not_renewed), `opened_by` (NULL: the reminder job), `opened_at`, `decided_by`, `decided_at`, `decision_reason_code` (renewal_approved / franchise_withdrew / remediation_failed / commercial_terms / hq_decision), `funding_check_id` (the fresh check), `renewal_version_id` (the draft the renewal created); `UNIQUE (tenant_id, agreement_version_id)`; one open case per franchise | FMS-10 (Milestone 1 task 50): opened at the first reminder or by HQ (`franchise.renewal.manage`), decided once; a renewal needs every remediation item closed and a fresh funding check (the latest decided check of the current plan, `sufficient`, reason `renewal`, checked after the case opened; Decisions 37, 44) and creates the next draft version with the current version's programs, services and rights; its term is then fixed. After go-live a version that extends the term is signed only with this decision and a funded teach-out |
| `remediation_items` | T | `case_id`, `category` (compliance / finance / academic_quality / student_support / safeguarding / staffing / teach_out / other), `description` (confidential staff text, never in a notice or audit event), `owner_person_id` (current franchise or HQ staff when recorded), `due_on`, `status` (open / evidence_submitted / closed), `closed_by`, `closed_at`, `close_evidence_id`, `escalated_at` (once, by the job), `created_by` | FMS-10 (task 50): recorded only on an open case, due today or later; closed only by another person than the evidence's submitter (four eyes); overdue items escalate to HQ and the owner once |
| `remediation_evidence` | T | `item_id`, `file_id` (a checked upload of purpose `franchise.remediation_evidence` by the submitter), `submitted_by`, `submitted_at`; append-only | FMS-10 (task 50) |
| `renewal_reminders` | T | `agreement_version_id`, `milestone` (notice / days_90 / days_30 / days_7 / lapsed), `due_on`; `UNIQUE (tenant_id, agreement_version_id, milestone)`; append-only | FMS-10 (task 50): written only by `franchise.run_renewal_reminders()` (owner `fn_franchise_renewal`), the latest due milestone once, never an earlier one after a later one |
| `renewal_notices` | T | `tenant_id` = the tenant the message goes out on (the franchise for its owners, HQ for HQ staff), `franchise_tenant_id`, `kind` (renewal_reminder / agreement_lapsed / remediation_overdue), `subject_id` (the reminder or item), `person_id`, `published_at`; `UNIQUE (tenant_id, kind, subject_id, person_id)` | FMS-10 (task 50): only `fn_franchise_renewal` reads and writes it; the worker publishes each as a core outbox event (D9) for task 7's triggers (ids and a day count only) |
| `centre_requests` | T | `tenant_id` = the requesting franchise, `proposed_name`, `country_code`, `address_ref`, `status` (submitted / approved / rejected / withdrawn), `requested_by`, `approved_by`, `approved_at`, `created_tenant_id` (loose); `CHECK (status IN ('submitted','rejected','withdrawn') OR (approved_by IS NOT NULL AND approved_by IS DISTINCT FROM requested_by))` | The only source that lets `core.create_tenant()` create a `centre` under that franchise (02 D3, D13). Approved by HQ or the master franchise |
| `refdata_new_parents` | G | `txid xid8`, `parent_table`, `parent_id`; PK all three | Transaction-local registry of the reference parents inserted in the current transaction, for the child-row wall: written by `franchise.refdata_register_parent()` and read by `franchise.refdata_parent_is_new()`, both definers owned by `fn_core_refdata`; no grant to any login role; rows of ended transactions are removed (Milestone 1 task 1, P-xmin, D9) |

### 2.5 `curriculum`: programs, courses, rules and content (global, HQ-owned)

All tables are kind R. Versions are immutable once approved; each `*_versions` table has `UNIQUE (parent_id, version_no)`. In a cell a version's `status` is `approved` or `retired` only (draft and review stay in the authoring step), and `approved_by` / `approval_ref` name the approver and the reviewed change (a pull request) instead of a person id, because persons are cell-local (Milestone 1 task 1, 2026-12-20). Until the control plane exists, the reviewed files in `apps/api/refdata/` stand in. **Who writes them:** HQ authors and approves curriculum in the control plane's authoring service; the cell receives only approved versions, written by `app_refdata_sync` (02 D2, D23). No cell app role has a write grant on `curriculum`.

| Table | Columns | Notes |
|---|---|---|
| `programs` | `code UNIQUE`, `name`, `level` (ug / pg / ce / micro), `subject_code` → subjects (nullable, set once; task 22b), `awarding_body`; indexes on `level`, `subject_code` and a GIN index on `to_tsvector('simple', name)` for catalog search | |
| `subjects` | `code` PK (lower-case), `name` | Groups programs for catalog search (task 22b); HQ curriculum, renamed but never deleted |
| `program_versions` | `program_id`, `version_no`, `status` (draft / in_review / approved / retired), `total_credits_x100`, `credit_type` → credit_types, `duration_months`, `grade_scheme_version_id` → grade_scheme_versions, `academic_rules_version_id` → academic_rules_versions, `effective_from date`, `approved_by`, `approved_at` | CMS-SIS-02: a cohort keeps its version and its grading regulations |
| `program_options` | `program_version_id`, `kind` (major / minor / specialisation), `code`, `name` | |
| `courses` | `code UNIQUE`, `title` | |
| `course_versions` | `course_id`, `version_no`, `credits_x100`, `credit_type`, `status`, `syllabus_file_id` (loose), `grade_scheme_version_id` (optional override), `approved_by`, `approved_at` | 7.5 ECTS = `750` |
| `course_version_grading_bases` | `course_version_id`, `grading_basis` → grading_bases; PK both | Allowed bases |
| `grading_bases` | `code` PK (graded / pass_fail / audit / non_credit), `label` | Lookup |
| `credit_types` | `code` PK (ects / us_semester_hour / uk_cats / local / `ext:…`), `label`, `source_standard` | Lookup (Ed-Fi CreditType) |
| `credit_conversions` | `from_type`, `to_type`, `factor_bp`, `valid_from`, `approved_by` | For transfer credit |
| `program_version_courses` | `program_version_id`, `course_version_id`, `kind` (core / elective), `recommended_session_no`; PK both | |
| `program_requirements` | `program_version_id`, `parent_id` → program_requirements, `kind` (all_of / n_of / min_credits / course_list), `min_count`, `min_credits_x100`, `min_grade_code`, `program_option_id`, `position` | Degree-audit rule tree |
| `requirement_courses` | `requirement_id`, `course_id`; PK both | Points to the course, so rules survive new versions |
| `prerequisite_groups` | `course_version_id`, `group_no`, `kind` (prerequisite / corequisite / antirequisite) | Groups are AND-ed |
| `prerequisite_courses` | `group_id`, `course_id`, `min_grade_code`; PK `(group_id, course_id)` | Courses in a group are OR-ed. Threshold is a scheme code, not a raw score |
| `course_equivalencies` | `course_id`, `equivalent_course_id`, `kind` (equivalent / cross_listed / replaces), `valid_from`, `valid_to`, `approved_by` | Prerequisites and audits resolve through it |
| `credit_framework_versions` | `credit_type` → credit_types, `version_no` (unique per type), `status` (approved / retired), `effective_from`, `learning_hours_per_credit_x100` (the workload), `full_time_year_credits_x100`, `approved_by`, `approval_ref` | Versioned credit frameworks (HEF-02; Milestone 1 task 56, `creditFrameworks` in `refdata/curriculum.json`) |
| `equivalence_mappings` | `source_institution`, `source_course_code`, `source_framework_version_id` → credit_framework_versions, `min_source_credits_x100`, `target_course_id` → courses, `status` (approved / retired), `valid_from`, `valid_to` (set once), `approved_by`, `approval_ref` | Reusable approved mappings (CMS-ADM-06, HEF-02; Milestone 1 task 56, `equivalenceMappings`): a transfer between two credit frameworks is approved only through one in force; a human approver still decides every request (no automatic equivalence). The production file holds none until the academic board supplies them |
| `grade_schemes` / `grade_scheme_versions` | scheme: `code UNIQUE`, `name`; version: `grade_scheme_id`, `version_no`, `status`, `approved_by`, `approved_at` | |
| `grade_scheme_bands` | `grade_scheme_version_id`, `code` (A / B+ / P / F / I / W …), `min_percent_bp`, `grade_points_x100`, `is_passing`, `counts_in_gpa`, `counts_as_attempted`, `position`; PK `(grade_scheme_version_id, code)` | Percent → code → grade points |
| `academic_rules_versions` | `code`, `version_no`, `gpa_method`, `repeat_policy` (best / latest / average), `probation_below_gpa_x100`, `max_course_attempts`, `progression_rules jsonb` (read whole), `status`, `approved_by` | CMS-SIS-04/05 |
| `outcomes` | Replaced: program outcomes are `program_outcomes` (task 22) and course outcomes `course_outcomes` (Milestone 2 task 14), so each mapping has plain foreign keys | |
| `program_entry_criteria` | `program_version_id`, `position`, `kind` (academic / language / age / experience / other), `description`; PK `(program_version_id, position)` | CMS-ADM-01, published in the catalog (Milestone 1 task 22). Program outcomes are stored in `program_outcomes` (`program_version_id`, `code`, `description`, `position`); course outcomes are in `course_outcomes` (task M2-14) |
| `eligibility_rule_versions` | `program_version_id`, `version_no` (unique per program version), `status` (approved / retired), `effective_from`, `checks` (jsonb: 1–20 `{code, kind, evidence}`), `approved_by`, `approval_ref` | Milestone 1 task 26 (CMS-ADM-03, OPS-03): versioned on their own, not a child of the program version; the rule in force is the approved version with the latest `effective_from` on or before today (UTC), then the highest number |
| `course_outcomes` | `course_version_id` → course_versions, `code`, `description`, `cognitive_level` (remember / understand / apply / analyze / evaluate / create), `assessed`, `position`; PK `(course_version_id, code)` | LMS-COURSE-01 (Milestone 2 task 14): course outcomes in their own table beside `program_outcomes`, not a shared `outcomes` table. An assessed outcome must map to at least one outcome of an approved program version that lists the course, checked at commit by the deferred constraint trigger `outcome_traced` |
| `outcome_mappings` | `course_version_id`, `course_outcome_code` → course_outcomes, `program_version_id`, `program_outcome_code` → program_outcomes; PK all four | LMS-COURSE-01 (task M2-14) |
| `units` / `activities` | unit: `course_version_id`, `week_no` (1–104), `position`, `title`; activity: `course_version_id`, `unit_id` (same version, composite FK), `kind` (reading / video / discussion / practice / assignment / quiz / live_session), `title`, `position` | LMS-COURSE-01 (task M2-14) |
| `licenses` | `code UNIQUE`, `holder`, `terms`, `expires_on`, `restriction` (open / restricted), `approved_by`, `approval_ref` | LMS-COURSE-06 (task M2-14): approved on its own; only `expires_on` may change (a renewal) |
| `content_assets` | `course_version_id`, `unit_id` (same version), `kind` (text / video / audio / slides / ebook / simulation), `classification` (learning / assessment / restricted, NOT NULL), `license_id` (NOT NULL), `language` (a ref.languages code, loose), `title`, `file_id` (loose), `mux_asset_id`, `has_captions`, `has_transcript`, `variant_of` → another original asset of the same unit, other language, same classification (a language variant) | Only `learning` assets may be embedded for retrieval (D17); a `learning` asset needs an `open` license and a `restricted` asset a `restricted` one (trigger `content_asset_fits`). Course outcomes, mappings, units, activities and assets are children of the course version: they arrive only with a new version (task M2-14) |
| `refdata_new_parents` (kind G) | `txid xid8`, `parent_table`, `parent_id`; PK all three | Transaction-local registry of the reference parents inserted in the current transaction, for the child-row wall: written by `curriculum.refdata_register_parent()` and read by `curriculum.refdata_parent_is_new()`, both definers owned by `fn_core_refdata`; no grant to any login role; rows of ended transactions are removed (Milestone 1 task 1, P-xmin, D9) |

### 2.6 `admissions`: recruitment and applications

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `leads` | T | `campaign_source`, `assigned_membership_id` (loose), `status` (new / contacted / qualified / converted / lost; task 23 dropped `disputed`: disputes are symmetric and change no lead), `dek_id` (a per-lead key in the key store), `given_name_enc`, `family_name_enc`, `email_enc`, `email_hmac`, `phone_enc`, `phone_hmac`, `hmac_key_version`, `first_contact_at`, `first_contact_method`, `first_contact_by` (first-contact evidence entered with new → contacted, task 23), `converted_application_id`, `converted_at`, `pii_shredded_at` (also sets `email_hmac` and `phone_hmac` to NULL), `created_by`; indexes `(tenant_id, email_hmac)`, `(tenant_id, phone_hmac)`, unique open lead per `(tenant_id, email_hmac)`; blind indexes use the purposes `lead_email` / `lead_phone` (Milestone 1 task 23) | **Tenant-owned contact data** (OPS-02, deliberate copy 3.2). Consent is a `privacy.consent_events` row with `subject_type = 'lead'` |
| `lead_daily_caps` (AO) | T | `version` (1, 2, ... per tenant; unique), `daily_cap` (1 to 10000), `previous_cap`, `set_by` | Milestone 1 task 23b: every daily lead limit HQ set for a tenant; the latest version is in force, else 500. Written only by `set_lead_daily_cap()`; read by the lead guard after the tenant's lead lock (advisory key 11). Changes and refusals are audit events (`admissions.lead_daily_cap.changed`, `admissions.lead.create_refused`: counts only) |
| `lead_disputes` | T (HQ) | `lead_tenant_id`, `lead_id`, `other_tenant_id`, `other_lead_id`, `status` (queued / open / decided), `decision` (lead_tenant_keeps / other_tenant_keeps / both_keep), `decided_by`, `decided_at` | IDs only; one dispute per pair of leads, linked to both through `lead_dispute_links` (tenant-owned, append-only); no lead changes until HQ decides (task 23); `opened_at` and `opened_by_tenant_id` (NULL while `queued`; the daily cap counts the latter); caps: one dispute per other franchise, 3 opened per check, 50 per franchise per day, one open per lead and other franchise; a match over a cap is `queued` for HQ. Raised by `admissions.check_duplicate_lead(p_lead_id)`, a `SECURITY DEFINER` function that takes only the caller's own lead, compares blind indexes across tenants and returns only `{duplicate, dispute_id}` (2.19) |
| `duplicate_checks` (AO) | T | `lead_id`, `checked_by`, `checked_at`, `result` (none / duplicate; refused checks are audit events, task 23), `dispute_id` (may be NULL for a duplicate over the dispute caps); index `(tenant_id, checked_at)`, `(tenant_id, lead_id, checked_at)` | Written only by `check_duplicate_lead()`; used for its rate limits (20 per tenant per minute, 3 per lead per day, 100 per tenant per day) and as its audit trail |
| `duplicate_person_flags` | T (HQ) | `person_id`, `other_person_id` (loose), `application_id` (the submission that found it), `status` (open / link_proposed / kept_separate / linked), `proposed_by`, `proposed_at`, `decided_by`, `decided_at`, `row_version`; one flag per pair of persons | Milestone 1 task 25: IDs only; matches of `persons.identity_hmac` under one key version, flagged and never refused; a link needs a second officer (`decided_by <> proposed_by`); a decision is reversed only by `reopen`, and reopening a `linked` flag, or keeping apart a link released before, needs a two-officer release (task 28c, trigger `require_link_release`); written only by `fn_admissions_dedupe`'s definers |
| `duplicate_link_releases` | T (HQ) | `flag_id`, `flag_row_version`, `action` (reopen / keep_separate, the latter for a link released before), `status` (requested / completed / withdrawn), `requested_by`/`_at`, `completed_by`/`_at`, `withdrawn_at`, `row_version`; one requested per flag | Milestone 1 task 28c (owner decision 2026-12-24): releasing a `linked` flag takes two HQ admissions officers, requester ≠ completer, each with step-up; the completion reopens the flag in the same transaction; guarded, never deleted; written only by `fn_admissions_release` |
| `duplicate_person_events` (AO) | T (HQ) | `flag_id`, `from_status`, `to_status`, `actor_type` (system / person), `actor_id` | Milestone 1 task 25: the flag's timeline, written only by its status trigger |
| `duplicate_person_sweep` | G | `id` (boolean, always true: one row), `last_application_id`, `updated_at` | Milestone 1 task 25: the worker sweep's cursor between runs; written only by `admissions.flag_open_duplicate_persons()` |
| `catalog_entries` | T | `program_version_id` (loose, copied from the intake), `intake_id` (loose), `country_code`, `delivery_mode` (online / support_centre / hybrid), `published_from`, `published_to`, `status` (draft / published / withdrawn), `program_authorization_id` (loose; the authorization the gate allowed at publication), `created_by`, `published_by`, `published_at`, `withdrawn_by`, `withdrawn_at`, `withdrawal_reason_code`, `row_version`; partial `UNIQUE (tenant_id, intake_id, country_code, delivery_mode) WHERE status IN ('draft', 'published')` | CMS-ADM-01: what a franchise markets, with effective dates. Maker-checker: the drafter never publishes the entry (OPS-10). A published entry never changes; it carries no text of its own (the title is the program name, Decisions 18). Only published rows are read outside the tenant: since task 22c the public catalog reads the read model `public_catalog_listings` (next row), kept in step by `fn_admissions_listing` (a published-only read policy); the applications path still uses the `fn_admissions_catalog` definer `published_catalog_entry()`; status changes join `admissions.status_history` (Milestone 1 task 22). At a franchise's exit its draft and published entries are withdrawn (`no_longer_offered`, Milestone 2 task 10) |
| `public_catalog_listings` | G | `entry_id` (PK, the catalog entry), `tenant_id` (plain column, not a scope key), `program_version_id`, `intake_id`, `country_code`, `delivery_mode`, `program_authorization_id`, `published_from`, `published_to`, `synced_at`; indexes `(program_version_id, entry_id)`, `(country_code, entry_id)`, `(delivery_mode, entry_id)` | The public catalog read model (Milestone 1 task 22c, option A of PR #87): published entries only, no personal data. Written only by `fn_admissions_listing` (a trigger on `catalog_entries` in the same transaction, and the worker's idempotent repair); app_api reads it for the public catalog search |
| `applications` | H | `id` PK, `person_id` (loose), `catalog_entry_id` (the published entry it was started from), `intake_id` and `program_version_id` (loose; copied from the entry by the guard), `handling_tenant_id` (loose; the entry's tenant at submission, then HQ's reassignments), `lead_tenant_id`, `lead_id` (plain reference; the lead the submission converted), `application_number UNIQUE` (server-made at submission), `policy_version_id`, `policy_accepted_at` (the privacy notice read), `answers_dek_id`, `form_answers_enc` (the answers encrypted under the person's key, D14; Milestone 1 task 24 replaced `form_answers jsonb`), `status` (draft / submitted / under_review / waitlisted / offer_made / accepted / declined / rejected / withdrawn; `declined` is final, set when the applicant declines the offer, owner decision 2026-12-22), `submitted_at`, `row_version`; one live application per person and intake | Task 24: RLS self, `handling_tenant_id = ANY(...)` (never a draft), or HQ scope. Self scope inserts a bare draft and changes only the answers, the notice and a withdrawal (guard `admissions.guard_application_change()`); submission only through `admissions.submit_application()` (owner `fn_admissions_submit`), reassignment only through `admissions.reassign_application()` (owner `fn_admissions_dedupe`, HQ's `admissions.lead_dispute.decide`), written to the timeline as an `admissions.application_handler` row. Applicant person links through `core.link_applicant()`. No submission under an ended franchise (row trigger); at its exit the live applications it handles (accepted ones only while waiting for their enrollment) move to HQ with a `franchise_closed` timeline row (Milestone 2 task 10) |
| `application_documents` | H | `application_id` → applications, `file_id`, `file_purpose` (`admissions.evidence`, or `admissions.identity_document` for kind `id` only, CHECK; Decisions 51), `kind` (transcript / id / english_test / other), `attached_by`, `verified_by`, `verified_at` | Child policy: `application_id IN (SELECT id FROM admissions.applications)`, so the parent's RLS decides |
| `eligibility_checks` (AO) | H | `application_id`, `rule_version_id` (loose), `check_code`, `finding` (met / not_met / borderline / foreign_credential), `method` (document / video_call / post), `document_id` → application_documents (exactly for `document`), `recorded_by`, `recorded_for_tenant_id`, `created_at` (statement clock), `credit_transfer_request_id` (loose; task 56) | Milestone 1 task 26: the counsellor's findings per check of the rule in force; the latest per check counts until the rule decides, then none may be added (CMS-ADM-02 accessible alternative, CMS-ADM-03). Written only by `admissions.record_eligibility_check()` (owner `fn_admissions_eligibility`), and the result finding of a decided foreign credential by `admissions.decide_credit_transfer()` (task 56; the only writer of `credit_transfer_request_id`); a later finding of a check with a result may only repeat it |
| `eligibility_decisions` (AO) | H | `application_id`, `sequence_no` (unique per application), `follows_decision_id`, `rule_version_id` (loose), `outcome` (eligible / not_eligible / exception_requested / exception_first_approval / exception_approved / appeal_upheld), `decided_by_kind` (rule / person), `decided_by`, `acting_tenant_id`, `reason_code` (a code, never free text), `program_authorization_id` (exactly for eligible / exception_approved: the gate's authorization), `check_ids` (rule decisions) | AI may summarise but never decides (CMS-ADM-03, OPS-03). Milestone 1 task 26: the rule decides first, computed in the database from the findings; then only person: exception_requested (counsellor) → exception_first_approval (an HQ `admissions_officer`) → exception_approved (a second, different officer), or a person's not_eligible from either officer; never the requester (owner decision 2026-12-24); nothing follows eligible, exception_approved or a person's not_eligible, except an HQ officer's `appeal_upheld` after a not_eligible (task 27, through the appeal definer; nothing follows it). `ai_summary_run_id` comes with the AI gateway (Phase 2); `reason` became `reason_code` |
| `identity_confirmations` (AO) | H | `application_id`, `method` (document_check / video_call / in_person), `result` (confirmed / not_confirmed), `reason_code` (exactly for not_confirmed), `document_id` → application_documents (kind `id`, exactly for document_check), `confirmed_by` | Milestone 1 task 26 (Decisions 51): the HQ admissions officer's identity checks; the latest counts; an offer needs `confirmed` (`admissions.offer_blockers()`) |
| `application_decisions` (AO) | H | `application_id`, `from_status`, `to_status` (under_review / waitlisted / rejected), `reason_code` (a code per target, never free text; `conditions_not_met` only by the server, when an accepted offer is withdrawn for a failed condition), `decided_by`, `acting_tenant_id` | Milestone 1 task 27: the counsellor's review, waitlist and rejection steps (only staff waitlist, Decisions 17) and HQ's upheld appeal (`appeal_upheld`); written only by `fn_admissions_offers` definers with the application's status |
| `offers` | H | `application_id`, `kind` (conditional / unconditional), `status` (issued / accepted / declined / expired / withdrawn), `response_days` (7–60), `expires_at`, `issued_by`, `issued_for_tenant_id`, `program_authorization_id` (the gate at the offer), `accepted_authorization_id` (the gate at the acceptance), `issued_at`, `decided_at`, `decided_by` (none for an expiry), `withdrawal_reason_code`, `row_version`; partial `UNIQUE (application_id) WHERE status IN ('issued', 'accepted')` | CMS-ADM-04. Milestone 1 task 27: issued only while `admissions.offer_blockers()` is empty (Decisions 51); answered only by the applicant before `expires_at` (a decline sets the application to the final `declined`, Decisions 50); expired by the worker; withdrawn by the counsellor with a reason (an accepted one only for a failed condition, which rejects the application). `accepted_at` became `decided_at` with `status`. Status rows join `status_history` (`admissions.offer`) |
| `offer_conditions` | H | `offer_id`, `code` (final_transcript / english_test_result / qualification_completion / original_documents / deposit; `deposit` only from the intake's HQ deposit fee, Milestone 2 task 5), `status` (pending / met / failed), `method` (document / video_call / post / waiver / payment / unpaid), `document_id` → application_documents (exactly for `document`), `decided_by`, `decided_at` | CMS-ADM-04; replaces v1 `conditions jsonb`. Milestone 1 task 27: codes, never free text (`description` dropped); `evidence_file_id` became `document_id` (an application document). Task 27b: an approved waiver sets the condition `met` with the method `waiver` (it counts as met for the student record). Milestone 2 task 5: a `deposit` is met only by its payment (method `payment`, `decided_by` NULL; `admissions.meet_deposit_condition()`, app_worker) or an approved HQ waiver, and fails only unpaid 30 days after the offer was accepted (method `unpaid`, `decided_by` NULL; `admissions.fail_unpaid_deposit()`), never by a counsellor |
| `condition_waiver_decisions` | H | `condition_id` → offer_conditions, `application_id` → applications, `sequence_no` (1–3, `UNIQUE (condition_id, sequence_no)`: one waiver per condition), `follows_step_id`, `step` (requested / first_approval / approved / refused), `reason_code`, `decided_by`, `acting_tenant_id`, `program_authorization_id` (exactly for `approved`), `created_at` | CMS-ADM-04, Decisions 55; Milestone 1 task 27b: append-only; the counsellor requests, two different HQ `admissions_officer`s approve (`admissions.eligibility_exception.decide`), never the requester or the applicant; staff read it, the applicant never |
| `decision_appeals` | H | `application_id`, `decision_id` → application_decisions (the rejection; `UNIQUE`), `grounds_code` (decision_error / new_evidence / procedure_not_followed / personal_circumstances), `status` (submitted / first_upheld / upheld / dismissed), `filed_by`, `filed_at`, `first_upheld_by`, `first_upheld_at`, `first_upheld_reason_code`, `decided_by`, `decided_at`, `outcome_reason_code` | CMS-ADM-04, Q-16, Decisions 50. Milestone 1 task 27: the applicant appeals a rejection once within 30 days; an HQ `admissions_officer` who took no earlier decision on the application decides it; upheld returns the application to review; an appeal of a `not_eligible` rejection is upheld by two different officers (`first_upheld`, then `upheld`) and adds `appeal_upheld` to `eligibility_decisions`. `grounds` became `grounds_code` (no free text). Status rows join `status_history` (`admissions.decision_appeal`) |
| `applicant_notices` | H | `application_id`, `person_id`, `kind` (offer_issued / offer_accepted / offer_declined / offer_expired / offer_withdrawn / condition_decided / application_under_review / application_waitlisted / application_rejected / appeal_received / appeal_upheld / appeal_dismissed), `subject_id`, `created_at`, `published_at`; `UNIQUE (kind, subject_id)` | Milestone 1 task 27: one row per transition the applicant must hear about, queued in its transaction; the worker publishes it as `admissions.applicant_notice.<kind>` on the core outbox (D9) for the notification triggers; only `fn_admissions_offers` reads or writes it |
| `credit_transfer_requests` (AO) | H | `application_id`, `kind` (foreign_credential / transfer_credit / prior_learning), `eligibility_check_id` → eligibility_checks (unique; a foreign credential), `check_code`, `rule_version_id` (loose), `target_course_version_id` (loose; a course version of the application's program version), `source_institution`, `source_course_code`, `source_course_title`, `source_credits_x100`, `source_credit_type` (fields per kind, CHECK), `method` (document / video_call / post), `document_id` → application_documents (exactly for `document`), `requested_by`, `requested_for_tenant_id` | Milestone 1 task 56 (CMS-ADM-06, HEF-02): a foreign-credential finding opens one by trigger (`admissions.route_foreign_credential()`); the counsellor asks for transfer credit or prior learning (`admissions.request_credit_transfer()`; one live request per course, at most 20). The state is the latest decision. Approved credit is read by `readApprovedTransferCredits()`; task 29 copies it into `sis.external_credits` |
| `credit_transfer_decisions` (AO) | H | `request_id` → credit_transfer_requests, `sequence_no` (1–2, unique per request), `follows_decision_id`, `outcome` (first_approval / approved / refused), `decided_by`, `reason_code` (a code per kind), `mapping_id` (loose), `awarded_credits_x100`, `awarded_credit_type` (the target course version's, only for an approved transfer or prior learning) | Milestone 1 task 56: only HQ `equivalence_approver`s (`admissions.equivalence.decide`) decide through `admissions.decide_credit_transfer()`; two different approvers approve, either refuses, never the requester (guard trigger, advisory key 33). The completing decision of a foreign credential adds a result finding to `eligibility_checks` (met / not_met, with `credit_transfer_request_id`); a restrictive policy then hides the decided foreign-credential finding from the eligibility and offer owners only, and a later finding may only repeat the result |

### 2.7 `sis`: academic structure and student records (HQ-owned)

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `academic_calendars` | G | `code UNIQUE`, `name`, `level` | One per program level or country |
| `academic_sessions` | G | `calendar_id`, `parent_id` → academic_sessions, `session_type` → session_types (school_year / semester / term / module / grading_period / `ext:…`), `code`, `name`, `starts_on date`, `ends_on date`, `timezone` | Typed and nested (OneRoster `academicSession`). Keyed by UUID, never by name |
| `session_types` | G | `code` PK, `label`, `source_standard` | Lookup |
| `session_dates` | G | `session_id`, `kind` (registration_open / registration_close / add_deadline / drop_deadline / census / withdraw_with_w / last_withdrawal / grades_due / grade_release / conferral), `at timestamptz`, `row_version`; PK `(session_id, kind)` | CMS-SIS-03 deadlines. Census and withdrawal dates drive refunds and W grades. The set keeps its order; changes are serialised per session under advisory key 14 (Milestone 1 task 22) |
| `intakes` | G | `program_version_id` (loose), `session_id`, `application_deadline timestamptz`, `capacity` | |
| `students` | S | `student_id` PK (the person id, `core.persons.id`, loose), `student_number UNIQUE` (server-made, opaque: `S` and nine random digits, no year or sequence), `first_enrolled_at` | No status column: a student's state is derived from program enrollments (3.1). Append-only; created once from an accepted application (task 28). `app_api` reads `student_id` and `student_number` only, never when the person first enrolled (task 25: a franchise never learns the person is known elsewhere); on `program_enrollments` it has column grants, and HQ (`app_api_hq`) reads every column |
| `student_tenant_links` | S, SD | `student_id` → students, `tenant_id` (loose), `reason` (delivering / successor / teach_out / exam_centre / support_centre), `valid_from`, `valid_to`, `source_type` (program_enrollment / transfer / teach_out_plan), `source_id`, `created_by`, `id UNIQUE` (the source event of the student person link, task 28); PK `(student_id, tenant_id, valid_from)`; index `(tenant_id, student_id) INCLUDE (valid_from, valid_to)`; `EXCLUDE USING gist (student_id WITH =, tenant_id WITH =, reason WITH =, tstzrange(valid_from, valid_to) WITH &&)` | **The only source of franchise access to academic data** (D4). Written only by definers owned by `fn_sis_links` (2.19), which check `source_type` / `source_id` and write an audit event: since task 28 `sis.open_enrollment_link()` (the delivering link of a new enrollment); `sis.open_student_link()` and `sis.close_student_link()` come with transfers (task 30). A link only closes, once (guard trigger). App roles: `SELECT` only; its own RLS: `tenant_id = ANY(...)` or self |
| `program_enrollments` | S | `student_id`, `program_version_id` (loose), `program_option_id` (loose), `intake_id` → intakes, `enrolled_via_tenant_id` (immutable), `application_id` (loose, `UNIQUE`: one enrollment per accepted application, CMS-ADM-05), `program_authorization_id` (the gate's, task 16), `status` (active / completed / withdrawn / transferred_out / dismissed), `started_on date`, `completed_on date`, `row_version`; `UNIQUE (student_id, id)` | Keeps its curriculum version for life (CMS-SIS-02): a guard trigger refuses any change of the version, intake, recruiting tenant or source, and any delete (task 28). Several active programs per student are allowed (DM-1). `program_option_id` comes with program options. **Policy per enrollment** (owner decision 2026-12-24): the student, or a franchise that has the student in scope, made the enrollment (`enrolled_via_tenant_id`) and holds a current link of its own to the student, never one made through another franchise. |
| `enrollment_alerts` | T | `tenant_id` (the recipient's: the franchise or HQ), `application_id` (loose), `handling_tenant_id`, `application_number`, `recipient_person_id`, `audience` (franchise / hq), `published_at`; `UNIQUE (tenant_id, application_id, recipient_person_id)` | Staff told once that an accepted applicant is not enrolled yet, never why (owner decision 2026-12-24, task 28). Only `fn_sis_enrollment` reads and writes it |
| `enrollment_window_settings` | G | `alert_days`, `effective_from` | Versioned days before an intake's window closes that HQ admissions hears of a held accepted applicant (task 28c; default 14); append-only |
| `enrollment_window_alerts` | T (HQ) | `application_id` (loose), `handling_tenant_id`, `application_number`, `window_closes_at` (the add deadline, else the session's end), `recipient_person_id`, `published_at`; once per application, officer and window | HQ admissions told once that a held accepted applicant's intake closes within the alert days, with the days left and never why (task 28c). Only `fn_sis_enrollment` reads and writes it |
| `program_enrollment_periods` | S | `student_id`, `program_enrollment_id` (composite FK), `state` (active / leave / suspended / probation), `valid_from`, `valid_to`, `reason`; exclusion on overlap per enrollment | Leave and suspension have dates that matter for fees and visas |
| `course_offerings` | G | `course_version_id` (loose), `session_id`, `cell_code`, `delivery_mode` (ai_live / async / hybrid), `capacity`, `instructor_of_record_person_id` (loose) | Per cell (D23). A human is accountable even when the faculty is an AI agent. Milestone 1 task 22 builds it without `instructor_of_record_person_id` (added with teaching delivery) and with `cell_code` `primary` (one cell) |
| `sections` | G | `course_offering_id`, `code`, `language`, `timezone`, `capacity`, `hosting_tenant_id` (loose; optional, for centre-hosted cohorts) | OneRoster `class`, LTI `context`, Ed-Fi `Section`. Milestone 1 task 22 builds it without `hosting_tenant_id` (added with centre-hosted cohorts). Every G structure table carries `created_by`, `updated_by`, `updated_at`, `row_version`, set by the guard trigger |
| `section_staff` | G | `section_id`, `person_id` (loose), `roster_role` (teacher / marker / moderator / proctor / administrator), `is_primary`, `is_instructor_of_record`, `valid_from`, `valid_to` | Roster roles, not permission roles (3.4). Permissions come from object-scoped `core.role_grants`. Holds person IDs only, never names (names stay in `person_pii` under its own RLS), so it stays `G`. Read by `app.scope_sections` (2.19). Built in Milestone 2 task 13 with `created_by`, `updated_by`, `updated_at`, `row_version` and the structure guard (HQ staff only); no app role writes it until the roster task |
| `course_enrollments` | S | `student_id`, `program_enrollment_id` (composite FK), `course_offering_id` → course_offerings, `course_id` and `course_version_id` (loose, copied from the offering), `session_id`, `delivering_tenant_id` (immutable), `attempt_no` (counted attempts per course: a drop or deferral is none), `grading_basis` (graded until the curriculum's grading bases exist), `repeat_code` (first / repeat / resit), `status` (enrolled / dropped / withdrawn / deferred / completed), `enrolled_at`, `ended_at`, `deferred_to_id`, `requisites_override_id` and `late_add_override_id` → enrollment_overrides (replace `override_by` / `override_reason`), `waitlist_entry_id`, `created_by`, `row_version`; `UNIQUE (student_id, id)`; partial `UNIQUE (student_id, course_offering_id)` and `UNIQUE (program_enrollment_id, course_id)` `WHERE status = 'enrolled'`; partial `UNIQUE (program_enrollment_id, course_id, attempt_no)` for counted attempts | The student's attempt at an offering (Milestone 1 task 29). No duplicate active enrollment (OPS-06). Written only by `fn_sis_courses` definers under the session's key dates (add before `add_deadline`, drop before `drop_deadline`, withdraw until `last_withdrawal`, defer before `census`), the curriculum's requisites and attempt limits and the seats (advisory key 70); ends once (guard). Seen like its program enrollment: the student, or the franchise that delivered it with a current link of its own |
| `enrollment_overrides` (AO) | S | `student_id`, `program_enrollment_id` (composite FK), `course_offering_id`, `kind` (requisites / late_add), `reason_code`, `approved_by`, `approved_at`; `UNIQUE (program_enrollment_id, course_offering_id, kind)` | CMS-SIS-03 "preserve approved override" (task 29): the HQ registrar's approval with step-up, never for their own record; a deferral carries a requisites override only to the same course version, as a new row |
| `section_memberships` | S | `student_id`, `course_enrollment_id` (composite FK), `section_id` → sections, `valid_from`, `valid_to`; exclusion on overlap per course enrollment | A section change is not a new attempt |
| `waitlist_entries` | S | `student_id`, `program_enrollment_id` (composite FK), `course_offering_id`, `section_id` (a preference), `requested_at`, `status` (waiting / offered / accepted / expired / withdrawn), `offered_at`, `offer_expires_at`, `decided_at`, `course_enrollment_id`, `created_by`, `row_version`; one live entry per student and offering | Position = order of `requested_at`, not stored. Only a full offering has a queue; a freed seat is offered to the oldest entry for 48 hours, never past the add deadline; the worker expires offers and places left after it (task 29). Registrar only in the pilot; the student and HQ read it |
| `course_result_revisions` (AO) | S | `student_id`, `course_enrollment_id` (composite FK), `revision_no`, `grade_scheme_version_id` (loose), `percent_bp`, `grade_code`, `grade_points_x100`, `credits_attempted_x100`, `credits_earned_x100`, `quality_points_x100`, `credit_type`, `attempt_result` (pass / fail / withdrawn / incomplete / audit / exempt), `credit_basis` (regular / transfer / rpl / exemption), `repeat_code` (counted / replaced / not_counted), `incomplete_expires_on`, `lapse_grade_code`, `source` (computed / override / appeal), `reason`, `created_by`; `UNIQUE (course_enrollment_id, revision_no)` | **The source of transcripts, GPA and Open Badges `creditsEarned`** (CMS-SIS-04/06). A drop or withdrawal writes its result only through this path |
| `course_result_inputs` (AO) | S | `result_revision_id`, `grade_revision_id` (loose), `student_id`; PK `(result_revision_id, grade_revision_id)` | Which released assessment grades it was computed from |
| `course_result_releases` (AO) | S | `result_revision_id UNIQUE`, `student_id`, `released_by`, `released_at` | The official result is the latest released revision |
| `academic_standings` (AO) | S | `student_id`, `program_enrollment_id`, `session_id`, `gpa_x100`, `cgpa_x100`, `credits_earned_x100`, `standing` (good / probation / suspended / dismissed), `academic_rules_version_id` (loose), `computed_at` | A point-in-time decision (3.3) |
| `hold_types` | G | `code` PK, `label`, `manual_only`, `withholds_official_transcript`, `withholds_award`; CHECK: only a manual type withholds | Lookup (task 29): no registration, exam-entry or results-release flags; no hold blocks earned records, an unofficial transcript, results or learning (owner decision 2026-12-21). Seeded: `registrar_transcript_withholding` and `registrar_award_withholding` (manual, each withholds one thing), `finance_overdue`, `documents_outstanding` (information only); a hold's reason must fit its type |
| `holds` | S | `student_id`, `hold_type` → hold_types, `source_module`, `source_ref_type`, `source_ref_id`, `reason_code`, `placed_by`, `placed_at`, `released_at`, `released_by`, `release_reason_code`; one open hold per type | Never blocks access to earned records (FINF-07). Task 29: placed and released by hand by the HQ registrar (step-up, audit), released once; the student and HQ read it, never a franchise. Module-placed holds through events come with their producers |
| `external_credits` | S | `student_id`, `program_enrollment_id`, `source_institution`, `source_course_code`, `source_course_title`, `credits_x100`, `credit_type`, `equivalent_course_id`, `equivalent_course_version_id`, `credit_basis` (transfer / rpl / exemption), `grade_code`, `approved_by`, `approved_at`, `credit_transfer_request_id` (loose, `UNIQUE`) | Approved transfer credit is part of the academic record. Task 29: copied once per completed task 56 approval (`admissions.approved_transfer_credits()`) at enrollment, after a later approval and by the worker's repair; append-only; meets requisite rules for its course |
| `requirement_exceptions` | S | `student_id`, `program_enrollment_id`, `requirement_id` (loose), `kind` (substitution / waiver), `substitute_course_id` (loose), `approved_by`, `reason` | |
| `degree_audits` (AO) | S | `student_id`, `program_enrollment_id`, `rules_sha256`, `result jsonb` (read whole), `status` (met / not_met), `computed_at` | Input to award approval (CMS-AWARD-01) |
| `transfers` | S | `student_id`, `program_enrollment_id` → program_enrollments, `from_tenant_id`, `to_tenant_id` (loose), `status` (requested / accepted / declined / approved / completed / rejected), `requested_by`/`_at`, `comment_deadline`, `sender_comment_code` with by/at, `accepted_by`/`_at`, `receiving_authorization_id` (loose, the gate's), `approved_by`/`_at`, `effective_at` (now or a later day), `completed_at`, `decided_by`/`_at`, `decision_reason_code`, `settlement_ref` (always empty until Phase 2 settlements), `row_version`; one live transfer per program enrollment | OPS-06 (task 30): HQ registrar requests; the receiving franchise admin accepts or declines (`sis.transfer.accept`); the sending franchise admin comments once before the deadline and cannot refuse; a second registrar approves (four eyes, step-up; the acceptor or commenter never approves), effective now or on a later day when the worker completes it: a `successor` link to the receiving franchise opens and the sending franchise's links close unless it still serves another program of the student (any status) (`sis.move_transfer_links()`, owner `fn_sis_links`). **No academic row changes**; course enrollments added later are delivered by the receiving franchise (insert trigger). A franchise reads transfers only through `sis.tenant_transfers()`, which never names the other franchise; restrictive policies hide a transferred program enrollment and its course enrollments from every franchise it left; the receiving franchise never reads the program enrollment row. App roles: `app_api_hq` only; the student reads through `sis.student_transfers()`. Guard: parties and earlier steps never change, forward-only states, never deleted |
| `transfer_events` | S | `student_id`, `transfer_id`, `event` (requested / accepted / declined / commented / approved / completed / rejected), `reason_code`, `actor_id` (empty only for the worker's completion), `created_at` | Append-only timeline of a transfer (D8, task 30); codes only |
| `transfer_settings` | G | `comment_working_days`, `effective_from` | Versioned comment limit (Q-20: 10 working days, Monday to Friday UTC); append-only (task 30) |
| `lms_events` | T | `tenant_id` (HQ), `event` (enrollment_created / enrollment_changed / offering_opened), `aggregate_id` (the course enrollment or offering), `published_at` | Milestone 2 task 16 (SRS §19): one row per course enrollment, section membership or offering change, queued by triggers owned by `fn_sis_courses`; the worker publishes each as `sis.course_enrollment.created` (EnrollmentCreated), `sis.course_enrollment.changed` or `sis.course_offering.opened` in a core transaction on HQ (D9). Never purged (DELETE and TRUNCATE refused): the count of a record's rows is the state version the classroom keeps |
| `transfer_notices` | T | `tenant_id` (the receiving franchise), `transfer_id`, `student_id`, `published_at` | The student's notice of a completed transfer, published by the worker to the core outbox (D9, task 30); only `fn_sis_transfers` reads and writes it |
| `graduation_clearances` | S | `student_id`, `program_enrollment_id`, `requirement` (credits / finance / library / conduct), `status`, `checked_by`, `checked_at` | CMS-SIS-05 |

### 2.8 `classroom`: delivery

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `course_offerings` | G | `course_offering_id` PK, `course_version_id`, `session_id` (loose), `delivery_mode`, `synced_at` | Milestone 2 task 16: projection of the offerings open for delivery, from the offering opening, so the classroom never joins sis (D9); written only by `classroom.apply_offering_state()` (owner `fn_classroom_roster`, called by the worker) |
| `section_rosters` | C | `course_enrollment_id` PK, `section_id`, `student_id`, `course_offering_id`, `delivering_tenant_id` (no column grant to `app_api`), `synced_at`; indexes `(section_id, student_id)` and `(student_id, section_id)` | Milestone 2 task 16: the students in a section now, from EnrollmentCreated and the change event; person ids only, never a name; classmates never see the delivering franchise. Section wall of task 13: members and staff of the section, the student themself, or franchise staff of the delivering tenant who may read the course enrollment (`app.scope_course_enrollments`, so the course enrollment's own and transfer policies apply). A row exists while the enrollment is active and has a section now; written only by `classroom.apply_roster_state()`, which removes an ended enrollment in one step |
| `projection_versions` | G | `record_type` (course_enrollment / course_offering), `record_id`, `version`, `applied_at`; PK `(record_type, record_id)` | Milestone 2 task 16: the newest state version applied per record; an older or equal one changes nothing (replays, OBX-4). Only `fn_classroom_roster` reads and writes it |
| `sessions` | G | `section_id` (loose), `starts_at`, `ends_at`, `mode` (live / recorded), `livekit_room`, `agent_config_version_id` (loose) | LMS-CLASS-01 |
| `recordings` | C | `session_id`, `section_id` (copied from the session at insert, never updated), `mux_asset_id`, `transcript_file_id`, `visibility` (enrolled / restricted), `release_status` (pending_consent / released / restricted) | LMS-CLASS-02. Released only after the service checks consent events for every participant (replaces v1 `consent_complete bool`). Section-scoped RLS (2.19): section staff always; section members only when `release_status = 'released'` |
| `attendance` (AO) | S | `student_id`, `session_id`, `delivering_tenant_id` (immutable), `joined_at`, `left_at`, `source` (online / centre) | |
| `progress` (Part: hash of `student_id`, 16) | S | `student_id`, `content_asset_id` (loose), `position_seconds`, `completed_at`, `updated_at`; PK `(student_id, content_asset_id)` | Latest position only; raw activity goes to the analytics store. Self scope may insert and update its own rows (2.19) |
| `forums` | G | `section_id` (loose), `title`, `status` | |
| `posts` | C | `forum_id`, `section_id` (copied from the forum at insert, never updated), `author_person_id` (loose), `body` (class=pii), `status` (visible / hidden / reported); index `(section_id, created_at, id)` | Classmates from several tenants share a section, so the wall is the **section**, not the tenant. Section-scoped RLS (2.19): members and staff of the section read; authors insert their own posts; section staff change `status`. Franchise staff outside the section see only posts by students in their `app.scope_students` |

### 2.9 `assessment` and `assessment_secure`: exams and grading

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `assessment_groups` | G | `course_version_id` (loose), `name`, `weight_bp`, `drop_lowest` | Categories with weights and drop rules |
| `assessments` | G | `assessment_group_id`, `kind` (quiz / exam / essay / project / viva / lab / portfolio), `weight_bp`, `high_stakes`, `delivery_kind` (internal / external_tool) | |
| `blueprint_rows` | G | `assessment_id`, `outcome_id` (loose), `cognitive_level`, `item_count`, `marks_x100` | AI-ASSESS-01 coverage check; replaces v1 `blueprint jsonb` |
| `rubrics` / `rubric_versions` / `rubric_criteria` | G | rubric: `course_version_id`; version: `rubric_id`, `version_no`, `status`; criterion: `rubric_version_id`, `code`, `description`, `outcome_id` (loose), `max_points_x100` | Immutable once approved |
| `items` / `item_versions` | Gx | item: `course_version_id` (loose), `outcome_id` (loose); version: `item_id`, `version_no`, `item_type`, `body_file_id`, `difficulty`, `cognitive_level` | **Fully immutable.** Exposure is counted from `attempt_items` on the reader (3.1). No grant to `app_api`: authors use `app_api_hq`; students get the served items only through `assessment.serve_attempt_items()` (2.19). Item bodies live under the S3 prefix `assessment/items/`, which the tutor's IAM role is denied |
| `item_release_states` (AO) | G | `item_version_id`, `state` (draft / approved / active / embargoed / retired), `embargo_until`, `set_by` | Current state = latest row |
| `assessment_secure.item_keys` | Gx | `item_version_id` PK, `key_enc`, `dek_id` | Readable only by `app_ai_grader` and `app_scoring`; CI allowlist test for every other login role (D17, AI-TEACH-08) |
| `assessment_deliveries` | G | `assessment_id`, `section_id` (loose), `rubric_version_id`, `grader_agent_config_version_id` (loose), `opens_at`, `closes_at`, `time_limit_seconds`, `max_attempts`, `frozen_at` | **The freeze gate** (§18) |
| `delivery_items` | Gx | `delivery_id`, `item_version_id`, `variant_group`; PK `(delivery_id, item_version_id)` | The approved pool |
| `exam_sittings` | G | `delivery_id`, `centre_tenant_id` (loose), `room_ref`, `starts_at` | Invigilators get object-scoped grants on a sitting (HEF-08) |
| `exam_centre_authorizations` | T (centre) | `program_id` (loose), `valid_from`, `valid_to`, `approved_by` | HEF-08 |
| `attempts` | S | `student_id`, `delivery_id`, `course_enrollment_id` (loose), `delivering_tenant_id` (immutable), `exam_sitting_id`, `attempt_no`, `started_at`, `deadline_at`, `accommodation_id` (loose, `sensitive`), `submitted_at`, `status` (in_progress / submitted / abandoned / voided); `UNIQUE (student_id, id)`; `UNIQUE (delivery_id, student_id, attempt_no)` | LMS-EXAM-01/02. Extra time is traceable to an approved accommodation or override. Created only by `assessment.start_attempt()` (2.19), which also writes `attempt_items`. Leaves `in_progress` only through `assessment.submit_attempt()` (→ `submitted`), the deadline job `assessment.close_expired_attempts()` (→ `abandoned`, 5 minutes after `deadline_at`) or an HQ void (→ `voided`). A non-final attempt blocks the drop of its answer partitions (02 D10) |
| `attempt_items` (AO) | S | `attempt_id`, `position`, `student_id`, `item_version_id`, `variant_seed`; PK `(attempt_id, position)`; `UNIQUE (attempt_id, item_version_id)`; FK `(student_id, attempt_id)` → attempts | **The paper as served to this student**, written at start. Appeals can rebuild it |
| `attempt_responses` (Part: `attempt_id` range, monthly; kept appeal window + 30 days, DM-7) | S | `attempt_id`, `item_version_id`, `student_id`, `response jsonb`, `content_sha256`, `saved_at`; PK `(attempt_id, item_version_id)`; FK `(attempt_id, item_version_id)` → attempt_items | Upsert skipped when `content_sha256` is unchanged; `fillfactor = 70`; aggressive autovacuum (5). Self scope writes only `response`, `content_sha256`, `saved_at`, while the attempt is open (2.19). Partition drop conditions in 02 D10 |
| `autosave_history` (Part: `attempt_id` range, monthly, same bounds as `attempt_responses`; AO; kept appeal window + 30 days) | S | `attempt_id`, `id`, `item_version_id`, `student_id`, `response jsonb`, `saved_at`; PK `(attempt_id, id)` | Written on change, at most once a minute per item. Dropped together with the matching `attempt_responses` partition (02 D10) |
| `submissions` (AO) | S | `student_id`, `attempt_id`, `submission_no`, `file_id` (loose), `package_sha256`, `submitted_at`, `idempotency_key`; `UNIQUE (attempt_id, idempotency_key)`; `UNIQUE (student_id, id)` | The frozen package of all answers. Inserted only by `assessment.submit_attempt()` (2.19), never directly by `app_api`; a submitted attempt without a package blocks the partition drop (02 D10) |
| `deadline_overrides` (AO) | S | `student_id`, `attempt_id`, `new_deadline_at`, `reason_code` (accommodation / extension / mitigation / incident), `accommodation_id` (loose), `approved_by` | |
| `exemptions` (AO) | S | `student_id`, `delivery_id`, `kind` (excused / exempt), `reason`, `approved_by` | |
| `grading_evidence` (AO, permanent) | S | `student_id`, `attempt_id`, `agent_run_id` (plain reference), `agent_config_version_id` (loose), `provider`, `model_id`, `inference_profile`, `inference_geo`, `prompt_template_sha256`, `rubric_version_id`, `retrieval_refs_sha256`, `input_s3_key`, `input_sha256`, `output_s3_key`, `output_sha256`, `confidence_bp`; `UNIQUE (student_id, id)` | **Never dropped** (D17). Objects under S3 Object Lock. Inserted only by `app_ai_grader` |
| `grade_revisions` (AO) | S | `student_id`, `attempt_id` (composite FK), `submission_id`, `revision_no`, `source` (deterministic / ai / human / moderation / appeal / lti), `score_x100`, `max_score_x100`, `confidence_bp`, `grading_evidence_id` (composite FK), `reviewer_person_id` (loose), `reason`, `supersedes_revision_no`; `UNIQUE (attempt_id, revision_no)`; `UNIQUE (student_id, id)` | AI-ASSESS-08. Inserted only by `app_scoring`; no `INSERT` policy for `app_api` (2.19) |
| `grade_criterion_scores` (AO) | S | `grade_revision_id`, `rubric_criterion_id`, `student_id`, `points_x100`, `comment_file_id`; PK `(grade_revision_id, rubric_criterion_id)` | Narrow table, no surrogate id. Totals are checked against the revision |
| `grade_releases` (AO) | S | `grade_revision_id UNIQUE`, `student_id`, `released_by`, `released_at` | LMS-EXAM-06. The **release gate trigger** (S21) refuses a release when: the source is `ai` on a high-stakes assessment; confidence is below threshold; a moderation case is open; or no passing `grader_calibrations` row exists for the grader version, course and language |
| `current_grades` | S (projection) | `student_id`, `delivery_id`, `attempt_id`, `grade_revision_id`, `score_x100`, `released_at`; PK `(student_id, delivery_id)` | Gradebook read model, written in the same transaction as each release; rebuildable (3.2) |
| `grader_calibrations` | G | `agent_config_version_id` (loose), `course_version_id` (loose), `language`, `sample_set_file_id`, `within_tolerance_bp`, `threshold_bp`, `passed bool GENERATED ALWAYS AS (within_tolerance_bp >= threshold_bp) STORED`, `subgroup_report_file_id`, `approved_by`, `approved_at`, `valid_until` | AI-ASSESS-06, NFR-08. In this module so the release gate stays in-module |
| `moderation_cases` | S | `student_id`, `attempt_id`, `trigger` (high_stakes / low_confidence / anomaly / calibration / dispute), `status`, `assigned_to`, `resolved_revision_id` | AI-ASSESS-07 |
| `appeals` | S | `student_id`, `attempt_id`, `grounds`, `status` (filed / in_review / upheld / rejected / withdrawn), `filed_at`, `reviewer_person_id`, `outcome_revision_id` | AI-ASSESS-09. Self scope may insert with `status = 'filed'`; only `app_api_hq` updates (2.19). An open appeal blocks the drop of its attempt's answer partition (02 D10) |
| `mitigation_claims` | S | `student_id`, `attempt_id`, `kind`, `status`, `decided_by`, `appeal_id` | Incomplete grades and extensions |
| `integrity_flags` | S | `student_id`, `attempt_id`, `kind`, `detail jsonb`, `status` (open / dismissed / referred) | A flag never changes a grade by itself (LMS-EXAM-05) |
| `exam_incidents` | S | `student_id`, `attempt_id`, `exam_sitting_id`, `kind`, `evidence_file_id`, `recorded_by` | HEF-08 chain of custody |

### 2.10 `ai`: agents, runs and retrieval

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `agent_configs` | G | `kind` (tutor / grader / adviser / lab / admissions_summary), `course_version_id` (loose), `name` | **Built in Milestone 2 task 18a** with the kind `lesson_author` (task 40), `created_by` and `row_version`; `id`, `kind`, `course_version_id` and creator never change |
| `agent_config_versions` | G | `agent_config_id`, `version_no`, `provider`, `model_id`, `prompt_template_file_id`, `prompt_template_sha256`, `status` (draft / evaluated / approved / retired), `approved_by`, `approved_at` | AI-TEACH-01. **Built in task 18a:** `prepared_by`, `content_revision` (bumped by the triggers on every draft content, tool or source change), `row_version`, `evaluated_at`, `approved_at`, `retired_at` instead of `approved_by`; the two approvals are rows of `agent_version_approvals` (`approver_role` academic_reviewer / ai_governance_lead, two different people, never the preparer, Q-14); triggers enforce draft -> evaluated (the latest evaluation of the current `content_revision` passed) -> approved (both approvals, and that check again) -> retired, the content freeze outside draft and no deletes; the gateway reads only through `ai.callable_agent_version()` (owner `fn_ai_registry`) |
| `agent_config_tools` | G | `agent_config_version_id`, `tool_code`, `requires_approval`; PK both | Replaces v1 `tool_allowlist jsonb` |
| `agent_config_sources` | G | `agent_config_version_id`, `content_asset_id` (loose), `approved_by`; PK both | Replaces v1 `retrieval_scope jsonb` (TEN-03, OPS-07) |
| `evaluations` | G | `agent_config_version_id`, `dataset_version`, `metrics jsonb`, `report_file_id`, `passed`, `approved_by` | §18 offline evaluation. **Built in task 18a:** append-only, `recorded_by` instead of `approved_by`, `content_revision` (the revision the run started on; refused when the content changed since) and `sequence_no` (assigned under the version's lock; the gates take the latest by it); scores only, never prompts or answers |
| `kill_switches` | G | `scope_type` (global / agent / course / tenant), `scope_id`, `agent_config_id`, `active`, `reason`, `set_by`, `set_at`, `cleared_at` | SEC-10; cached in the gateway with outbox invalidation |
| `conversations` | M | `student_id` (NULL for staff conversations), `tenant_id` (delivering at start, immutable), `course_offering_id` (loose), `agent_config_version_id`, `reset_at` | AI-TEACH-06, TEN-03. DM-6 policy (2.19): a row with a `student_id` is visible only through `app.scope_students`, never through `tenant_id` |
| `agent_runs` (Part: `id`, monthly; AO) | M | `tenant_id`, `student_id` (NULL for non-student runs), `conversation_id`, `agent_config_version_id`, `purpose`, `provider`, `model_id`, `inference_profile`, `inference_geo`, `input_s3_key`, `input_sha256`, `input_bytes`, `output_s3_key`, `output_sha256`, `output_bytes`, `input_tokens`, `output_tokens`, `latency_ms`, `confidence_bp`, `escalated`, `correlation_id`; `CHECK (purpose NOT IN ('tutoring','grading','advising') OR student_id IS NOT NULL)` | Metadata only; **a run about a student must set `student_id`**; **no `core.files` rows** (D11). 13 months hot. DM-6 policy (2.19): `(student_id IS NULL AND tenant_id = ANY(...)) OR student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[])`. Payloads are encrypted per tenant, not per person; erasure deletes them through a DSR task (D14). **Built in Milestone 2 task 17** with these additions: `person_id` (the acting person, NULL for service work), `caller_client_id` (the calling service), `outcome` (succeeded / failed / refused) with `error_code`, and `attempts`; refused calls get a row without payloads; `confidence_bp` and `escalated` come with the tutor and escalation tasks (35, 38). Only the gateway's `INSERT` policy exists so far (2.19.9); readers add theirs with their tasks (44, 45) |
| `agent_run_citations` (Part: `agent_run_id`, monthly; AO) | M | `agent_run_id`, `rank`, `content_chunk_id`, `tenant_id`, `student_id` (copied from the run); PK `(agent_run_id, rank)` | Drops with its run. Same DM-6 policy as `agent_runs` |
| `tool_calls` (Part: `agent_run_id`, monthly; AO) | M | `agent_run_id`, `call_no`, `tenant_id`, `student_id` (copied from the run), `tool_code`, `args_sha256`, `decision` (allowed / denied / needs_approval), `approved_by`; PK `(agent_run_id, call_no)` | SEC-10 tool decisions. Same DM-6 policy as `agent_runs` |
| `escalations` | S | `agent_run_id` (plain reference), `student_id`, `reason` (unsafe / uncertain / out_of_scope / disputed), `assigned_to`, `status` | AI-TEACH-07; outlives the run |
| `content_chunks` | T | `visibility` (tenant / all_tenants), `content_asset_id` (loose), `course_version_id` (loose), `chunk_no`, `chunk_text`, `language`, `embedding_model`, `embedding vector(n)`; `UNIQUE (tenant_id, content_asset_id, chunk_no, embedding_model)` | HQ content uses the HQ tenant with `all_tenants`. `CHECK (visibility = 'tenant' OR tenant_id = app.hq_tenant_id())`, so only HQ rows can be shared. Reads (`app_ai_tutor`, `app_api`): `FOR SELECT` with `tenant_id = ANY(...) OR visibility = 'all_tenants'`. **Writes only by `app_ai_ingest`**, with `WITH CHECK (tenant_id = ANY(...))`; no other role has a write grant (2.19). Exact search per course is benchmarked against HNSW (5) |
| `learner_memory` | S | `student_id`, `course_offering_id` (loose), `dek_id`, `summary_enc`, `reset_at`; `UNIQUE (student_id, course_offering_id)` | AI-TEACH-06 |

### 2.11 `finance`: fees, invoices, payments, ledger and settlements

Rules are in 02 D6. The ledger records **posted** money only.

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `exchange_rates` (AO) | R | `base_currency`, `quote_currency`, `rate numeric(20,10)`, `source`, `as_of`, `rounding_rule` | FINF-03. Fetched by the control plane's rates job; written in the cell only by `app_refdata_sync` (02 D2) |
| `tax_codes` / `tax_rate_versions` | R | code: `jurisdiction` (country or subdivision), `code`, `description`; version: `tax_code_id`, `rate_bp`, `rounding_scope` (line / invoice), `rounding_mode` (half_up / half_even), `valid_from date`, `valid_to date` (set once); no overlapping versions per code | Tax re-derivable and auditable (FINF-03); the rounding rule is part of the version (Milestone 1 task 1) |
| `fee_schedules` / `fee_schedule_versions` | T | schedule: `program_id` (loose); `tenant_id` = HQ for the default, the franchise for local tuition; version: `fee_schedule_id`, `version_no`, `effective_from date`, `status`, `approved_by` | FINF-01, DM-2 |
| `fee_items` | T | `fee_schedule_version_id`, `kind` (tuition / application / royalty / marketing / service / initial / renewal / per_student / deposit; a `deposit` item names its intake, and HQ's approved default version in force holding one switches the deposit condition on for that intake, Milestone 2 task 5), `amount_minor`, `currency`, `tax_code_id` (global table, same schema), `intake_id` (loose; fees by cohort) | **The only source of a price** (CMS-FIN-01) |
| `installment_plans` / `installment_plan_lines` | T | plan: `fee_schedule_version_id`, `name`; line: `plan_id`, `line_no`, `due_offset_days` or `due_on date`, `share_bp` | Replaces v1 `installments int` |
| `student_awards` | T | `student_person_id` (loose; the SIS student from task 28), `fee_tenant_id` + `fee_schedule_version_id`, `kind` (scholarship / waiver / discount), `applies_to_kind`, `amount_minor`, `currency`, `percent_bp`, `reason_code` (fixed codes), `status` (requested / approved / rejected), `requested_by`, `decided_by`, `decision_reason_code`; approver ≠ requester ≠ student (M1-18); `CHECK ((amount_minor IS NOT NULL AND currency IS NOT NULL) <> (percent_bp IS NOT NULL))` | CMS-FIN-01 |
| `document_series` | T | `series_code` (invoice / credit_note / jurisdiction-specific), `period_year`, `next_value`; PK `(tenant_id, series_code, period_year)` | Gap-free numbers at issue (D13) |
| `invoices` | T | `series_code`, `invoice_number` (NULL while draft), `bill_to_kind` (student / applicant; `applicant` only for a deposit invoice of the HQ book with `deposit_condition_id`, a loose reference to the admissions deposit condition, one live per condition, one deposit line; Milestone 2 task 5), `bill_to_person_id` (loose), `bill_to_tenant_id` (loose), `currency`, `status` (draft / issued / cancelled; cancelled only from draft, M1-18), `issued_at`, `issued_on date`, `due_on date`, `installment_plan_id`, `tax_rounding_scope`, `tax_rounding_mode` (FINF-03, recorded at issue), `journal_entry_id`, `program_enrollment_id` (loose), `award_disclosure_id` (the program authorization, loose), `award_awarding_body`, `award_recognition_notes` (the award text copied word for word at issue from the student's enrollment in the invoice's program, all four or none, only on an issued invoice, never changed; Milestone 2 task 7, owner decision 2026-12-21, HEF-03; checkout must confirm `award_disclosure_id`); `CHECK (status = 'draft' OR invoice_number IS NOT NULL)`; `UNIQUE (tenant_id, series_code, invoice_number)` | **No void, no stored total, no stored "paid" status.** Paid state comes from allocations and credit notes. A trigger refuses any change to an issued invoice or its lines |
| `invoice_bill_to` | T | `invoice_id` (PK with tenant), `dek_id` (→ `book_keys`), `legal_name_enc`, `address_enc`, `tax_id_enc`; `jurisdiction_fields jsonb` comes with the pilot country's invoice rules (M1 Q-9) | **Legal-retention copy** as issued (3.2), encrypted with the tenant's finance key, not the person key, so erasure does not remove it |
| `book_keys` | T | `tenant_id` PK, `dek_id` | The book's finance data key (the "tenant's finance key" of `invoice_bill_to`); written once (M1-18) |
| `invoice_installments` | T | `invoice_id`, `installment_no`, `due_on date`, `amount_minor`; PK `(tenant_id, invoice_id, installment_no)` | The due schedule as issued; adds up to the total (M1-18) |
| `invoice_lines` | T | `invoice_id`, `line_no`, `fee_tenant_id` + `fee_schedule_version_id` + `fee_item_id`, `fee_kind`, `description`, `quantity`, `unit_amount_minor`, `discount_minor`, `student_award_id`, `amount_minor`, `tax_code_id`, `intake_id` (copied from the fee item by a trigger when the line is written, so every reader sees the intake; NULL on lines written before Milestone 2 task 8, whose fee item still holds it); PK `(tenant_id, invoice_id, line_no)` | Price snapshot (3.2) |
| `invoice_line_taxes` | T | `invoice_id`, `line_no`, `tax_rate_version_id`, `base_minor`, `tax_minor`; PK `(tenant_id, invoice_id, line_no, tax_rate_version_id)` | FINF-03 |
| `credit_notes` / `credit_note_lines` / `credit_note_line_taxes` | T | note: `invoice_id`, `series_code`, `credit_note_number`, `reason_code` (fixed codes), `status` (requested / issued / rejected), `requested_by`, `decided_by` (≠ requester and ≠ the billed student), `issued_on`, `journal_entry_id`, `refund_id` (the withdrawal refund whose unpaid rest it credits, one note per refund, issued only once the refund has succeeded and within the invoice's open balance; Milestone 2 task 6); line: `invoice_line_no`, `amount_minor`; line tax: `tax_rate_version_id`, `base_minor`, `tax_minor` (M1-18) | Corrections to issued invoices (FINF-05 "credits") |
| `provider_accounts` | T | `provider`, `account_ref`, `currency`, `time_zone`, `status`, `config_secret_ref` (the secret's name, never the secret), `created_by`; `UNIQUE (tenant_id, provider, account_ref)`; one `active` account per book, provider and currency | FMS-07 payment configuration, opened only by `finance.open_provider_account()` (owner `fn_finance_webhooks`) for a caller whose scope holds HQ (Milestone 1 task 31) |
| `provider_account_keys` | G | `provider`, `account_ref` (primary key), `tenant_id`, `provider_account_id` | The global registry that replaces a global unique key on the T table (task 31): one reference names one book, so `finance.lookup_provider_account()` finds the one account, and so the one tenant, that a verified webhook names (2.19). Read and written only by `fn_finance_webhooks` |
| `checkout_sessions` | T | `invoice_id`, `payer_person_id` (loose), `provider_account_id`, `amount_minor` (chosen by the payer between the next due installment and the open balance), `currency`, `disclosure_id` (the program authorization whose award text the payer confirmed, HEF-03), `status` (creating / open / completed / expired / failed), `provider_session_ref`, `checkout_url`, `expires_at`, `closed_at` | Hosted checkout of one issued invoice for an amount from the next due installment to the open balance, at most 3 live per payer and invoice (CMS-FIN-01, CMS-FIN-02, task 31); opened by the payer through definers owned by `fn_finance_payments` |
| `provider_events` | T | `provider_account_id`, `provider_event_id`, `event_type`, `payload_sha256`, `received_at`, `processed_at`, `result`; `UNIQUE (tenant_id, provider_account_id, provider_event_id)` | One row per **verified** webhook; a repeat posts nothing (FINF-04). There is no `signature_verified` column: an event whose signature fails is rejected before insert and never stored. `tenant_id` is the tenant of the provider account matched by the signature, never a value from the URL (02 D6). The raw body is not kept, only its hash (task 31: it may carry contact data) |
| `payments` | T | `provider_account_id`, `provider_event_row_id`, `checkout_session_id`, `provider_payment_ref`, `payer_person_id` (loose), `amount_minor`, `currency`, `status` (pending / succeeded / failed), `receipt_number` (`RCT-`, gap-free), `captured_at` (the provider's capture time), `payment_date` (its civil date in the book's zone; reconciliation matches on it; the ledger date unless that period has closed since), `received_at` (processing time), `succeeded_at`, `journal_entry_id`; `UNIQUE (tenant_id, provider_account_id, provider_payment_ref)` | Posted to the ledger only on success: Dr provider clearing / Cr the student's credit account; written only by the verified webhook (task 31) |
| `payment_allocations` (AO) | T | `payment_id`, `invoice_id`, `currency`, `amount_minor`, `allocated_at`, `reverses_allocation_id`, `journal_entry_id` | One payment over several invoices (Dr student credit / Cr receivable, the payer's own invoices only); unallocated cash sits in the student's credit account |
| `refunds` | T | `payment_id`, `invoice_id`, `provider_account_id` (the payment's own: the original payment method only), `payer_person_id`, `amount_minor`, `currency`, `reason_code` (withdrawal / program_cancelled / franchise_closed), `withdrawn_on`, `term_starts_on`, `term_ends_on` (a withdrawal only), `rules_tenant_id`, `rule_version_id` (NULL: the pilot default), `pre_term_refund_bp`, `pro_rata_until_bp`, `entitlement_minor`, `allowance_minor` (all set by the guard), `status` (requested / approved / rejected / sent / succeeded / failed), `requested_by`, `decided_by`, `provider_refund_ref`, `completed_at`, `refund_date`, `journal_entry_id`; `CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> requested_by))`, `CHECK (amount_minor <= allowance_minor)` | CMS-FIN-03 dual control (the check fails when `decided_by` is NULL on a decided refund). Milestone 1 task 54: the guard refuses a refund above the franchise's refund rules or above the payment's captured amount less its other refunds that have not failed or been rejected, checks `finance.refund.request` / `finance.refund.approve` again in the database, refuses the requester and the payer for every step after the request, and accepts `succeeded` only with its own posting (Cr provider clearing / Dr deferred tuition revenue, fee revenue and tax payable). Statement refund lines match in `reconciliation_refund_matches` (AO). A refund also creates a negative royalty settlement line (FINF-04, Phase 2) |
| `refund_rule_versions` | T | on the HQ tenant, keyed by `rules_tenant_id` (the franchise, or HQ for HQ-direct students), `version_no`, `effective_from` (today or later), `pre_term_refund_bp`, `pro_rata_until_bp`, `status` (proposed / approved / rejected), `proposed_by`, `decided_by`; `CHECK (status = 'proposed' OR (decided_by IS NOT NULL AND decided_by <> proposed_by))`; one open proposal per franchise; never below the pilot default: `CHECK (pre_term_refund_bp >= 10000 AND pro_rata_until_bp >= 2500)` (Milestone 2 task 6) | REG-06, Milestone 1 task 54, Decisions 36 and 45: two HQ finance approvers; a refund applies the version in force on its invoice's issue date, or the pilot default (10000, 2500); the application fee and other non-tuition lines are refunded only on a cancellation or a closure, which refund in full |
| `refund_notices` | T | `refund_id` (unique per book), `person_id` (the invoice's student), `published_at` | Milestone 2 task 6: one notice per succeeded refund, queued by a trigger on `finance.refunds` and published by the worker as `finance.refund_notice.succeeded`; only the NOLOGIN `fn_finance_notices` reads and writes it |
| `report_exports` / `report_export_links` | T | export: `data_export_id` (core.data_exports, loose), `report_code`, `period_from`, `period_to`, `row_count`, `subject_count`, `status` (requested / ready), `requested_by`, `package` (formula-safe CSV, stored once), `package_sha256`, `released_at`; link: `report_export_id`, `token_sha256`, `person_id`, `expires_at` (five minutes), `used_at` (once) | CMS-FIN-06, TEN-05, Milestone 1 task 66: the second approval and the size caps live in `core.data_exports` (task 57); every download is audited |
| `disputes` | T | `payment_id`, `provider_dispute_ref`, `amount_minor`, `reason_code`, `status` (open / won / lost / accepted), `opened_at`, `closed_at` | Chargebacks (FINF-04) |
| `ledger_accounts` | T | `code`, `name`, `type` (asset / liability / income / expense / equity), `currency`, `holder_type` (none / student / tenant / provider), `holder_id`, `normal_side` (debit / credit), `enforce_balance`, `status`; `UNIQUE (tenant_id, id, currency)`; `UNIQUE (tenant_id, code, currency)` | One currency per account. Per-student receivable and credit accounts; FX clearing, deferred revenue and provider clearing accounts per currency |
| `account_balances` | T | `account_id`, `currency`, `posted_minor`, `version bigint`, `updated_at`; PK `(tenant_id, account_id)` | Only for `enforce_balance` accounts; the one mutable ledger table (3.2) |
| `accounting_periods` | T | `period_start date`, `period_end date`, `status` (open / closing / closed), `closed_by`, `closed_at`; exclusion on overlap | Posting into a closed period is refused |
| `account_balance_snapshots` (AO) | T | `account_id`, `period_id`, `currency`, `closing_minor`, `computed_at`; PK `(tenant_id, account_id, period_id)` | Written at period close |
| `journal_entries` (AO) | T | `effective_on date`, `recorded_at`, `period_id`, `kind` (invoice / payment / allocation / refund / dispute / credit_note / revenue_recognition / settlement / fx / payout / adjustment / reversal), `description`, `source_module`, `source_type`, `source_id`, `idempotency_key`, `request_hash`, `reverses_entry_id`, `settlement_id`, `created_xid xid8`, `posted_by`; `UNIQUE (tenant_id, idempotency_key)` | Sealed at commit (D6) |
| `journal_lines` (AO) | T | `entry_id`, `line_no`, `account_id`, `currency`, `amount_minor` (+ debit / − credit), `account_version`, `memo_code`; PK `(tenant_id, entry_id, line_no)`; FK `(tenant_id, account_id, currency)` → ledger_accounts `(tenant_id, id, currency)`; index `(tenant_id, account_id, entry_id)` | Per-currency balance trigger; never partitioned |
| `fx_conversions` (AO) | T | `entry_id`, `exchange_rate_id` → exchange_rates, `from_currency`, `to_currency`, `from_amount_minor`, `to_amount_minor`, `rate numeric(20,10)`, `rounding_mode`, `residual_minor` | The FX legs of an entry |
| `revenue_schedules` | T | `invoice_id`, `line_no` (composite FK to the invoice line), `session_id` (loose), `starts_on date`, `ends_on date`, `total_minor`, `currency`, `method` (straight_line) | Deferred tuition revenue |
| `revenue_schedule_lines` (AO) | T | `schedule_id`, `period_start date`, `amount_minor`, `journal_entry_id`; PK `(tenant_id, schedule_id, period_start)` | Recognition postings |
| `royalty_rules` | T | on the HQ tenant, keyed by `franchise_tenant_id` (loose); `agreement_version_id` (loose, a signed version of that franchise), `agreement_expires_on` (its last day; never in force after it), `version_no`, `effective_from date` (tomorrow or later, inside the agreement's term), `basis` (net_receipts / recognised_revenue / per_student / fixed) `NOT NULL DEFAULT 'net_receipts'`, `rate_bp` (rate bases only), `amount_minor` + `currency` (amount bases only; `CHECK royalty_rules_terms`), `rounding_mode` (half_up / half_even), `collection_party` (hq / franchise), `status` (proposed / approved / rejected), `proposed_by`, `decided_by`; `CHECK (status = 'proposed' OR (decided_by IS NOT NULL AND decided_by <> proposed_by))`; one open proposal per franchise | FINF-01, FINF-02. **Default basis decided 2026-12-17:** net cash received = tuition collected minus refunds and lost chargebacks, taxes collected excluded (02 D6). An agreement version may set another basis. Milestone 2 task 20: proposed by an HQ finance officer (`finance.fee.manage`), approved by an HQ finance approver (`finance.fee.approve`, step-up), never the proposer; never changed once decided, approved only before its first day; `finance.royalty_rule_in_force()` has no default. Royalty = base × rate rounded once on the period total; franchise share = base − royalty; the collecting party owes the other (decision log 2026-12-25) |
| `settlements` | T | `royalty_rule_id`, `period_start date`, `period_end date`, `settlement_currency`, `formula_snapshot jsonb` (frozen rule parameters), `calc_sha256`, `status` (draft / approved / posted / disputed) | Reproducible to currency precision (FINF-02/03) |
| `settlement_lines` | T | `settlement_id`, `line_no`, `source_type` (payment / refund / dispute), `source_id`, `gross_minor` (cash received, including any tax collected), `tax_minor` (tax collected inside `gross_minor`; not revenue), `refund_minor` (tuition part of refunds paid), `chargeback_minor` (disputes with `status = 'lost'` only), `eligible_base_minor`, `currency`, `exchange_rate_id`, `converted_minor`, `rounding_mode`; PK `(tenant_id, settlement_id, line_no)`; `CHECK (eligible_base_minor = gross_minor - tax_minor - refund_minor - chargeback_minor)` | For `basis = 'net_receipts'`: base = cash collected **before taxes** − refunds − lost chargebacks. SRS example (no tax): 1,000 collected − 100 refunded = 900 × 10% = 90. With 10% VAT inside 1,100 collected: 1,100 − 100 tax = 1,000 base. A dispute lost in a later period is a negative line in that period |
| `settlement_approvals` (AO) | T | `settlement_id`, `step` (first / second), `approved_by NOT NULL`, `approved_at NOT NULL`; `UNIQUE (tenant_id, settlement_id, step)`; trigger: the two approvers differ from each other and from the preparer; a settlement moves to `approved` only when both rows exist | Dual approval as facts |
| `payout_accounts` / `payout_account_versions` (AO) | T | account: `status`; version: `payout_account_id`, `details_enc`, `dek_id`, `requested_by`, `approved_by`, `second_approver_id`, `status` (requested / approved / rejected / superseded); `CHECK (status IN ('requested','rejected') OR (approved_by IS NOT NULL AND second_approver_id IS NOT NULL AND approved_by <> requested_by AND second_approver_id <> requested_by AND second_approver_id <> approved_by))` | FINF-05: every change keeps its approval evidence |
| `payouts` | T | `payout_account_version_id`, `settlement_id`, `amount_minor`, `currency`, `status`, `provider_payout_ref`, `journal_entry_id` | |
| `provider_statements` / `statement_lines` (AO) | T | statement: `provider_account_id`, `statement_ref`, `period_start`, `period_end`, `currency`, `format`, `file_id`, `file_sha256`, `line_count`, `imported_by`; `UNIQUE (tenant_id, provider_account_id, statement_ref)`, `UNIQUE (tenant_id, provider_account_id, file_sha256)`, `status` (active / voided, after a two-person `statement_voids` row), uniqueness and no overlapping periods among active statements per account (guard); line: `statement_id`, `line_no`, `kind` (charge / refund / fee / payout / dispute), `provider_ref`, `amount_minor` (positive; the kind gives the direction), `currency`, `booked_on`, written only with the statement | Imported provider reports (Milestone 1 task 32) |
| `reconciliation_matches` (AO) / `reconciliation_items` (AO) / `reconciliation_adjustments` | T | match: `run_id`, `statement_id`, `line_no`, `matched_type` (payment / fee / payout), `payment_id`, `matched_by` (rule); item (the unmatched queue): `run_id`, `kind`, `line_no` or `payment_id`, `difference_minor`; adjustment: `run_id`, `item_id`, `amount_minor` (signed), `reason_code`, `reverses_adjustment_id`, `status` (requested / approved / rejected), `requested_by`, `decided_by` (≠ requester), `journal_entry_id` | FINF-05; task 32 |
| `reconciliation_runs` | T | `statement_id`, `provider_account_id`, `currency`, `status` (proposed / superseded / posted / closed), `requested_by`, `approved_by`, `closed_by` (both ≠ requester and ≠ importer), `clearing_balance_minor`, `out_of_balance` (set by the guard at posting) | Alert when a provider clearing account does not net to zero after a payout (task 32) |

### 2.12 `credentials`: achievements, awards and issued credentials

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `achievements` | R | `achievement_type` (Course / BachelorDegree / MasterDegree / Certificate / MicroCredential / `ext:…`), `title`, `version`, `credits_available_x100`, `credit_type`, `criteria`, `field_of_study`, `source_type` (program_version / course_version), `source_id` (loose), `result_description jsonb`, `status` | Open Badges 3.0 `Achievement` |
| `awards` | S | `student_id`, `program_enrollment_id` (loose), `achievement_id`, `qualification_title`, `classification`, `final_gpa_x100`, `delivering_tenant_id` (immutable), `delivery_location_country`, `conferred_on date`, `status` (proposed / approved / conferred / rescinded); `UNIQUE (student_id, id)` | The conferral fact (CMS-AWARD-01, HEF-04, HEF-10) |
| `award_approvals` (AO) | S | `award_id`, `student_id`, `step` (registrar / academic_board), `decision` (approve / reject), `decided_by`, `decided_at`, `minutes_file_id` | A trigger needs both steps by **different** people before `conferred` |
| `issued_credentials` | S | `student_id`, `award_id` (required for degree and certificate), `achievement_id`, `kind` (transcript / degree / certificate / badge / clr), `format` (pdf / vc), `signed_file_id` (loose), `issuer_key_id`, `status_list_index`, `verification_code UNIQUE`, `issued_at`; partial `UNIQUE (award_id, kind)` for active credentials | Transcripts are generated from course results, standings and awards |
| `credential_status_events` (AO) | S | `issued_credential_id`, `student_id`, `action` (revoked / suspended / reinstated), `reason`, `decided_by` | Status is derived from these events (CMS-AWARD-03) |

### 2.13 `compliance`

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `country_policies` | R | `country_code`, `version_no`, `residency_rule` (none / in_country / in_region), `ai_rules jsonb`, `guardian_consent_age`, `launch_status` (blocked / approved), `effective_from date`, `approved_by` (the approver, for example `owner`), `approval_ref` (the reviewed change, `pr/<n>`), `legal_review jsonb` (one entry per REG-01 area: `area`, `outcome` cleared / not_cleared, `evidence_ref`, `reviewed_on`), `signoffs jsonb` (one entry per matrix role: `role`, `signatory` handle, `signed_on`) | REG-01, TEN-06, SRS §30. A change is a new version; rows never change (Milestone 1 task 1). An `approved` row needs all eight areas cleared and five distinct signatories, one per role (academic board, registrar, legal counsel, security officer, franchise director); the database refuses it otherwise (Milestone 1 task 16, Decisions 20) |
| `program_authorizations` | R | `program_version_id` (loose), `country_code`, `delivery_mode`, `awarding_body`, `qualification_level`, `accreditation_scope`, `assessment_rules`, `recognition_notes`, `valid_from`, `valid_to` (set once), `approved_by`, `approval_ref`, `signoffs jsonb` (the five matrix signatories); `EXCLUDE USING gist (program_version_id WITH =, country_code WITH =, delivery_mode WITH =, tstzrange(valid_from, valid_to) WITH &&)` | **Legal authorization** (REG-02, HEF-01). Locations arrive only with their authorization (Milestone 1 task 1). Every row needs five distinct signatories, one per role (Milestone 1 task 16, Decisions 20). The enrollment gate reads it through `compliance.enrollment_refusal()` |
| `program_authorization_locations` | R | `program_authorization_id`, `location_type`, `location_ref` | Permitted locations |
| `academic_partnerships` | R | `kind` (validation / articulation / joint), `partner`, `program_id` (loose), `valid_from`, `valid_to`, `file_id` | HEF-03, separate from franchise contracts |
| `audits` / `findings` / `corrective_actions` | T | audit: `kind` (remote / on_site), `scheduled_on date`; finding: `audit_id`, `severity`, `description`; action: `finding_id`, `due_on date`, `status` | REG-05, OPS-11 |
| `refdata_new_parents` | G | `txid xid8`, `parent_table`, `parent_id`; PK all three | Transaction-local registry of the reference parents inserted in the current transaction, for the child-row wall: written by `compliance.refdata_register_parent()` and read by `compliance.refdata_parent_is_new()`, both definers owned by `fn_core_refdata`; no grant to any login role; rows of ended transactions are removed (Milestone 1 task 1, P-xmin, D9) |

### 2.14 `services` and `sensitive`

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `services.tickets` | T | `kind` (`safeguarding` since Milestone 1 task 45; since task 55 also `support`, `accessibility`, `complaint`, `appeal`, `counselling_referral`, with `person_id` (the requester), `handling_tenant_id`, `sensitive`, `topic` (a code), `about_tenant_id`, `related_tenant_id` + `related_ticket_id` (an appeal's complaint), `assigned_to`, `first_response_due_at`, `resolution_due_at`, `first_responded_at`; NULL on safeguarding rows), `priority` (`high`, `standard`; `critical` for the helpdesk), `status` (`open` → `closed`, once; the helpdesk kinds `open` → `in_progress` → `closed`, once), `dek_id` (the case or ticket key), `outcome` (a code of the kind), `closed_by`, `closed_at`, `row_version` | Content lives in `sensitive`. No login role has a grant: `fn_services_safeguarding` (the separate sensitive role, D15) reads and writes the safeguarding rows (migration 20261224300500) and `fn_services_helpdesk` the helpdesk rows (task 55, migration 20261226200200), each through audited definers and policies that see only its own kinds |
| `services.ticket_events` | T | `ticket_id`, `event` (`reported`, `assigned`, `unassigned`, `access_ended`, `note_added`, `closed`), `person_id` (the assigned officer), `actor_type` (`reporter`, never named; `system`; `person`), `actor_id`, `reason_code` | Append-only case timeline (task 45, D8); IDs and codes only |
| `services.helpdesk_events` | T | `ticket_id`, `event` (`opened`, `message_added`, `assigned`, `unassigned`, `referred`, `escalated`, `routed`, `routing_waiting`, `handed_over`, `access_ended`, `closed`), `actor_type`, `actor_id`, `person_id`, `reason_code` | Append-only history of each helpdesk ticket (task 55, D8); IDs and codes only; written only by `fn_services_helpdesk` |
| `services.ticket_key_destructions` | T | `tenant_id`, `ticket_id` (PK), `destroyed_at` | Milestone 1 task 67c (D14): a closed helpdesk ticket past the retention rule `helpdesk_ticket` (no legal hold, no open appeal naming it) has its key destroyed by the worker sweep; its messages then read as null; safeguarding cases are not touched; an accessibility case keeps its key while an accommodation recorded from it still applies (task 67c follow-ups); a person's erasure also destroys the keys of the person's own tickets once they are closed and no hold or open appeal keeps them; append-only, `fn_services_helpdesk` only |
| `services.helpdesk_activity` | T (HQ) | `person_id`, `activity` (`attempt`, `ticket`, `message`), `ticket_tenant_id`, `ticket_id` | Each person's new tickets and messages on the HQ tenant: the per-person limits across tenants and the requester's own list (task 55); no purge yet |
| `services.safeguarding_designations` | T (HQ) | `officer_person_id`, `alternate_person_id`, `designated_by` | The designated HQ safeguarding officer and the named alternate (OPS-09, Q-37); append-only, the latest row is current; `CHECK`s keep the two different and the lead apart from both (task 45) |
| `services.case_alerts` | T (HQ) | `ticket_tenant_id`, `ticket_id`, `recipient_person_id` | One alert per case and recipient, unique; the email and in-app notice say only "new case, sign in" with the case id (task 45) |
| `services.report_attempts` | T | `reporter_index` (the reporter's HMAC), `created_at` | One row per report attempt that passed the caller check, written by the pre-check in its own transaction, so refused attempts count toward the limit of 5 per person and tenant in 24 hours (task 45); no purge yet |
| `services.eligible_officer_reads` | T (HQ) | `lead_person_id`, `ticket_id` | Each read of a case's eligible-officer list, for its limit of 30 an hour per lead (task 45); the read is also audited; no purge yet |
| `services.invalid_subject_attempts` | T | `reporter_index`, `created_at` | Report attempts naming a subject unrelated to the tenant (task 45 hardening); past 20 a day no further row is written; no purge yet |
| `sensitive.report_receipts` | T | `receipt_index` (keyed HMAC of the receipt token, purpose `safeguarding_receipt`), `ticket_id`, `reporter_index` | Owned by `services`. Maps a report key's receipt token to its case, resolved only with both HMACs; deleted only after its case; no purge yet (task 45 hardening) |
| `sensitive.case_unverified_subjects` | T | `ticket_id`, `subject_person_id` | Owned by `services`. A subject of a high-priority report past the limit that the database could not relate to the tenant; shown to the assigned officer as unverified, never routed, never given access; deleted only after its case; no purge yet (task 45 hardening) |
| `sensitive.case_notes` | T | `ticket_id` (loose), `kind` (`report`, exactly one per case; `note`), `subject_person_id` (loose, the report only), `author_person_id` (notes only), `reporter_index` + `reporter_index_key_version` (keyed HMAC of the reporter's person id, purpose `safeguarding_reporter`), `reporter_enc`, `body_enc` (envelopes under the ticket's `dek_id`, size caps) | Owned by `services`. Append-only; deleted only after its ticket. Read only through the audited definers, which require an active `case_access` row for the current person (task 45) |
| `sensitive.case_access` | T | `ticket_id` (loose), `person_id`, `grant_kind` (`automatic`, `assigned`), `granted_by`, `reason_code`, `valid_from`, `ended_at`, `ended_by`, `end_reason` | Assignment-based access (CMS-SVC-02, OPS-09). `CHECK ((grant_kind = 'automatic' AND granted_by IS NULL) OR (grant_kind = 'assigned' AND granted_by IS NOT NULL AND granted_by <> person_id))`; written only by the automatic routing, a safeguarding lead or, for a helpdesk case, the specialist who holds it and hands it over (task 55: reasons `specialist_routing`, `handed_over`; only the newest current grant of a helpdesk case gives access); a grant only ever ends; every reassignment or extra grant writes an audit event (M1 tasks 45, 55) |
| `sensitive.ticket_messages` | T | `ticket_id` (loose), `author_person_id`, `author_role` (`requester`, `staff`), `body_enc` (envelope under the ticket's `dek_id`, size cap) | Owned by `services`. Helpdesk descriptions and replies (task 55); append-only; read only through the audited `fn_services_helpdesk` definers |
| `sensitive.accommodations` (AO) | S | `student_id`, `accommodation_type` (an active code of `ref.accommodation_types`, loose), `extra_time_bp` (the type's, as agreed), `dek_id` (the row's own data key), `details_enc` (optional details for the people who apply it, envelope), `source_ticket_id` and `source_ticket_tenant_id` (the agreed accessibility case of task 55, loose), `approved_by`, `valid_from`, `valid_to`, `replaces_id` (the row a correction replaces, task 67c); one original row per case and type (partial unique index) | Owned by `sis` (Milestone 1 task 67, D15, Decisions 46): written only by `sis.record_accommodation()` (the HQ support specialist who holds the case closed as `accommodation_agreed`, never for their own record) and, since task 67c, `sis.replace_accommodation()` (a correction); read through `sis.student_accommodations_v2()` by the student or the HQ registrar (`sis.accommodation.read`) and `sis.export_accommodations()` for a data-access export, every read audited with codes only (task 67's `sis.student_accommodations()` stays granted but unused: it shows no endings, so new callers use the v2 read); no login role has a grant. An instruction, never the reason (which stays in the case). Feeds `attempts.deadline_at` later (LMS-EXAM-01, NFR-06) |
| `sensitive.accommodation_endings` (AO) | S | `accommodation_id` PK, `student_id`, `reason_code` (no_longer_needed / recorded_in_error / replaced), `ended_by`, `ended_at` | Milestone 1 task 67c: one append-only ending per accommodation, by the specialist who holds its case or the HQ registrar (`sis.end_accommodation()`, `sis.replace_accommodation()`); a correction is a new row naming the one it replaces |
| `sensitive.accommodation_key_destructions` (AO) | S | `accommodation_id` PK, `student_id`, `reason` (erasure / retention), `request_id` (the approved erasure), `destroyed_at` | Milestone 1 task 67c (D14): each accommodation's own key destroyed on the student's erasure (the privacy key step, under the holds lock) or past the retention rule `accommodation` (worker sweep); the details then read as gone |
| `sensitive.aid_evidence` | S | `aid_application_id` (loose), `student_id`, `file_id` (loose), `dek_id`, `details_enc`, `classification` | Owned by `finance`. Financial-aid evidence (CMS-FIN-04), its own KMS key for the financial-aid data class (02 D15). Policy: an active `finance.aid_case_assignments` row for the current person; non-sensitive case data stays in `finance.aid_applications` |
| `sensitive.identity_verifications` | S | `student_id`, `attempt_id` (loose), `method`, `result`, `dek_id`, `evidence_enc`, `consent_event_id` (loose) | Owned by `assessment`. Biometric data separately encrypted (§16, LMS-EXAM-04) |

### 2.15 `notifications`

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `templates` / `template_versions` | G | template: `code UNIQUE`, `channel`, `topic`, `mandatory`; version: `template_id`, `version_no`, `locale`, `body_sha256`, `status` (active / retired) | Content is reviewed code; the row pins its SHA-256 (decision log 2026-12-20, M1-7). Written only by migrations |
| `preferences` | Pn | `person_id` (loose), `channel` (email / in_app / sms), `topic`, `enabled`; PK `(person_id, channel, topic)` | Self-scoped; set through `PUT /v1/me/notification-preferences` (email and in-app; SMS not offered until a pilot country needs it, M1-59). A topic whose every template is mandatory cannot be switched off |
| `deliveries` (Part: `id`, monthly) | T | `person_id` (loose; NULL only for a recipient who is not a person yet; the person may read `tenant_id`, `id`, `person_id`, `status` of their own rows, M1-59), `template_version_id`, `channel`, `subject_type`, `subject_id` (loose), `status` (pending / sending / sent / failed / rejected / skipped), `provider_code`, `provider_ref`, `attempts`, `last_error_code`, `lease_expires_at`, `sent_at` | No message body or address is stored; it is rendered and addressed at send time. Status steps checked by a trigger (M1-7). Retention (13 months) is not automated yet: it waits for legal holds and retention jobs (Milestone 1 "Left for later") |
| `delivery_keys` | T | `idempotency_key`, `delivery_id`; PK `(tenant_id, idempotency_key)` | Not partitioned, so dedupe holds across month boundaries (CMS-AWARD-05); purged after 30 days |
| `in_app_template_versions` | G | `template_id`, `version_no`, `locale`, `body_sha256`, `status` (active / retired) | The in-app text (title and text) of a message type, reviewed code pinned by SHA-256 like the email text; the topic and `mandatory` flag are the template's, so one preference topic covers both channels (M1-59). Written only by migrations |
| `in_app_notices` (Part: `id`, monthly) | Pn | `tenant_id`, `person_id`, `template_version_id`, `subject_type`, `subject_id` (loose), `variables jsonb` (typed values only: IDs, counts, yes/no, catalog names), `email_delivery_id` (loose), `read_at` (set once); PK `(tenant_id, id)`; indexes `(person_id, id)` and `(person_id, id) WHERE read_at IS NULL` | One in-app notice to one person (CMS-AWARD-05, M1-59). The worker inserts it in the job's tenant, once per `delivery_keys` key (`in_app:<template>:<subject type>:<subject id>:<person>`), in the same transaction as the email delivery; the person reads and marks read only their own (self scope); a notice of a role-bound type (`IN_APP_AUDIENCES`, for example removal alerts for `security_auditor`) is hidden, not deleted, once the person no longer holds that role on its tenant (owner decision 2026-12-22). No rendered text and no personal data: the API renders it on read. Never sensitive content: a notice about a safeguarding case or an unreleased grade only names the id. A trigger refuses any change but the first `read_at`. Retention 13 months like `deliveries`, not automated yet (waits for legal holds) |
| `idempotency_keys` | T | as 2.18 | The person's own notification routes, self scope only (`tenant_id = app.hq_tenant_id()`, `principal_id = app.person_id()`); purged by `notifications.purge_expired_idempotency_keys()` (owner `fn_notifications_retention`) (M1-59) |

### 2.16 `integrations`: LTI and OneRoster

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `lti_registrations` | G | `direction` (platform / tool), `issuer`, `client_id`, `auth_login_url`, `token_url`, `jwks_url`, `status` | LTI 1.3 |
| `lti_deployments` | T | `registration_id`, `deployment_id`, `status` | Per tenant |
| `lti_contexts` | G | `registration_id`, `context_id`, `section_id` (loose) | LTI context = our section |
| `lti_resource_links` | G | `context_id`, `resource_link_id`, `title` | |
| `lti_line_items` | G | `context_id`, `assessment_delivery_id` (loose; a delivery with `delivery_kind = 'external_tool'`), `resource_id`, `tag`, `label`, `score_maximum_x100`, `grades_released` | LTI AGS |
| `lti_score_receipts` (AO) | S | `line_item_id`, `student_id`, `score_given_x100`, `score_maximum_x100`, `activity_progress`, `grading_progress`, `tool_timestamp`, `mapped_grade_revision_id` (loose) | An external score becomes a `grade_revisions` row with `source = 'lti'` |
| `roster_changes` (AO) | G | `entity_type`, `entity_id`, `change` (upsert / tobedeleted), `changed_at`, `outbox_event_id` | OneRoster delta feed, derived from outbox events (3.2) |

### 2.17 `audit`: security audit log

| Table | Kind | Columns | Notes |
|---|---|---|---|
| `events` (Part: `id`, monthly; AO) | T (stream = tenant) | `tenant_id`, `id`, `writer_xid xid8 DEFAULT pg_current_xact_id()`, `occurred_at`, `recorded_at`, `schema_version`, `category` (authentication / authorization / account_change / api_activity / data_access / admin / ai_decision / finance / academic), `action`, `outcome` (success / failure / denied), `reason_code`, `severity`, `actor_type` (person / service / agent / system), `actor_id`, `actor_session_id`, `auth_method`, `mfa_level`, `role_grant_id`, `on_behalf_of_actor_id`, `agent_config_version_id`, `agent_run_id`, `target_type`, `target_id`, `target_tenant_id`, `acting_scope_tenant_id`, `request_id`, `correlation_id`, `route`, `context_key_id`, `src_ip_enc`, `user_agent_enc`, `subject_person_id`, `details_dek_id`, `details bytea` (RFC 8785 canonical JSON, or ciphertext); PK `(tenant_id, id)`; index `(tenant_id, writer_xid, id)` (tenant first, D3; built in task 9) | D12. One `audit` schema per database cluster; a stream is one tenant in this cluster. App roles (`app_api`, `app_api_hq`, `app_worker`) have column-level `INSERT` only, **excluding** `id`, `writer_xid` and `recorded_at`, so their defaults always apply; a `BEFORE INSERT` trigger also refuses a forged `writer_xid`, an `id` that is not a UUIDv7 or whose time is more than 5 s from now, a `recorded_at` other than the transaction time, an `occurred_at` outside 2000–2200, and plain `details` that do not match their registered schema exactly (2.19). Text columns have code-pattern checks. Encrypted columns (`details` with `details_dek_id`, `src_ip_enc`, `user_agent_enc`) must hold the key-store envelope; key IDs start with `dek:` or `ctx:`. Students insert under the HQ stream with `actor_id = app.person_id()` (2.19). Reading is through `app_audit_reader` |
| `chain_entries` (Part: `event_id`, monthly; AO) | T | `tenant_id`, `event_id`, `seq bigint`, `event_hash bytea`, `seal_no`, `created_at`; PK `(tenant_id, event_id)`; index `(tenant_id, seq)` | Written only by `app_audit_sealer`. Sequence continuity is checked by the verifier |
| `seals` (AO) | T | `tenant_id`, `cluster_code`, `seal_no`, `first_seq`, `last_seq`, `event_count`, `xid_from`, `xid_to`, `merkle_root`, `prev_seal_hash`, `seal_hash`, `signature`, `kms_key_id`, `signature_algorithm`, `format_version`, `period_start`, `period_end`, `sealed_at`, `created_at`; PK `(tenant_id, seal_no)` | Empty seals (`event_count = 0`) at least hourly |
| `anchors` (AO) | G (not built in M0: the `AuditAnchor` port with an in-memory fake publishes signed stream heads; S3 Object Lock in Milestone 1) | `anchor_no` PK, `cluster_code`, `covers_until`, `manifest_sha256`, `s3_key`, `s3_version_id`, `signature`, `kms_key_id`, `written_at` | Hourly per cluster, S3 Object Lock compliance mode; the S3 key includes `cluster_code` |
| `verifications` (AO) | G | `id` PK, `cluster_code`, `scope` (full / unsealed), `started_at`, `finished_at`, `result` (pass / fail), `streams_checked`, `events_checked`, `failure_count`, `first_failure`, `details jsonb`, `created_at` | SEC-07 alert source. Built in task 9 with RLS and `FORCE`: only the sealer writes and reads; the audit reader reads only with `scope_all` (HQ audit staff; `app.scope_all()` holds only on the HQ pool, so none for now). `details` holds finding codes and counts only, never event or tenant IDs |
| `sealer_state` | T | `tenant_id` PK, `last_xid`, `last_seq`, `last_seal_no`, `last_seal_hash`, `last_period_end`, `updated_at` | Updated only by the sealer of this cluster |
| `detail_schemas` (AO) | G | `action`, `schema_version`, `json_schema jsonb`, `allowed_keys text[]`, `approved_by`, `approved_at`, `created_at`; PK `(action, schema_version)` | RLS with `FORCE`, like every audit table: `SELECT` policies for its readers (the audit writers, `fn_core_tenancy`, the sealer and the reader) and `SELECT` / `INSERT` policies for the owner `app_migrator` (manifest `ownerPolicies`), because new schemas arrive only through reviewed migrations. The allowlist for plain `details`: every allowed key holds an ID, a code or a value classified `public` / `internal`. Changed only by migration after review. The sealer re-validates every plain `details` against it and alerts on a violation (D12) |

### 2.18 Tables every module has

| Table | Columns | Notes |
|---|---|---|
| `<module>.outbox` (Part: `id`, daily; AO) | `tenant_id`, `id`, `writer_xid xid8 DEFAULT pg_current_xact_id()`, `actor_type`, `actor_id`, `event_type`, `schema_version`, `aggregate_type`, `aggregate_id`, `payload jsonb` (IDs and codes only), `correlation_id`; PK `(tenant_id, id)`; index `(writer_xid, id)` (the one D3 exception: only the relay reads it, across tenants, decision log 2026-12-19) | Commit-order-safe relay (D13). A CI check rejects payload fields classified as personal data. Column-level `INSERT` grants exclude `id` and `writer_xid` (D12 rule). Self-scope rows use the HQ tenant with `actor_id = app.person_id()` (2.19). App roles cannot `SELECT` it; only `app_outbox_relay` reads |
| `<module>.outbox_relay_state` | `relay_name` PK, `last_xid xid8`, `last_id uuid`, `updated_at` | The relay cursor; partition drops check it |
| `<module>.idempotency_keys` | `tenant_id`, `principal_id`, `key`, `route`, `request_hash bytea`, `status_code smallint`, `resource_type`, `resource_id`, `created_at`, `expires_at`; PK `(tenant_id, principal_id, key)`; index `(tenant_id, expires_at)` | No response body. Kept 24 hours (column default, not settable by callers), then purged in batches by `core.purge_expired_idempotency_keys()` (task 10). Self-scope rows: `tenant_id = app.hq_tenant_id()` and `principal_id = app.person_id()` (2.19) |
| `<module>.status_history` (AO) | the module's scope columns (`tenant_id` or `student_id`), `entity_type`, `entity_id`, `from_status`, `to_status`, `effective_at`, `reason_code`, `reason`, `actor_type`, `actor_id`, `correlation_id`; index `(entity_type, entity_id, effective_at)` | Business timelines and effective dates (D8) |

The `app` schema holds only functions and views: the context functions (`tenant_ids()`, `person_id()`, `scope_all()`, `hq_tenant_id()`), `uuidv7()` (wrapper or shim, 02 D1), `uuidv7_floor(ts)`, `uuidv7_time(id)`, and the `scope_students` and `scope_sections` views (02 D3, D4; 2.19). It has no tables.

### 2.19 Policies and write paths (DDL)

The rules are in 02 D3, D4, D12, D16 and D17. This section gives the DDL for every policy or write path that differs from the 02 D3 template. Role names are those of 02 D17. `me` in a comment means `(SELECT app.person_id())`; every policy uses the wrapped form, as in the template.

#### 2.19.1 Shared scope views

```sql
-- Students in scope (02 D4): unchanged.
-- Sections in scope: sections I study in or staff now. Used by kind C tables.
CREATE VIEW app.scope_sections WITH (security_invoker = true) AS
  SELECT m.section_id FROM sis.section_memberships m
  WHERE  m.student_id = (SELECT app.person_id())
    AND  m.valid_from <= now() AND (m.valid_to IS NULL OR m.valid_to > now())
  UNION ALL
  SELECT s.section_id FROM sis.section_staff s
  WHERE  s.person_id = (SELECT app.person_id())
    AND  s.valid_from <= now() AND (s.valid_to IS NULL OR s.valid_to > now());
-- Indexes: section_memberships (student_id, section_id) INCLUDE (valid_from, valid_to);
--          section_staff (person_id, section_id) INCLUDE (valid_from, valid_to).
```

#### 2.19.2 Retrieval chunks: shared reads, protected writes

```sql
ALTER TABLE ai.content_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.content_chunks FORCE ROW LEVEL SECURITY;
-- Only the HQ tenant can share a chunk with every tenant.
ALTER TABLE ai.content_chunks ADD CONSTRAINT shared_only_by_hq
  CHECK (visibility = 'tenant' OR tenant_id = app.hq_tenant_id());

-- Reads: own tenants' chunks plus HQ's shared chunks. The OR branch exists ONLY here.
CREATE POLICY chunks_read ON ai.content_chunks FOR SELECT TO app_api, app_ai_tutor
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]) OR visibility = 'all_tenants');

-- Writes: only the ingestion role, only inside its tenant scope.
CREATE POLICY ingest_select ON ai.content_chunks FOR SELECT TO app_ai_ingest
  USING      (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY ingest_insert ON ai.content_chunks FOR INSERT TO app_ai_ingest
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY ingest_update ON ai.content_chunks FOR UPDATE TO app_ai_ingest
  USING      (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY ingest_delete ON ai.content_chunks FOR DELETE TO app_ai_ingest
  USING      (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

GRANT SELECT ON ai.content_chunks TO app_api, app_ai_tutor;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai.content_chunks TO app_ai_ingest;
```

An `all_tenants` chunk can therefore be written only by `app_ai_ingest` running with the HQ tenant in its scope, and only from content assets classified `learning` (02 D17).

#### 2.19.3 Scope-defining tables and other function-only write paths

App roles have `SELECT` only on `sis.student_tenant_links`, `core.person_tenant_links`, `core.tenant_parents`, `core.tenant_closure` and `core.tenants`, and no `INSERT` on `core.memberships`. Every write goes through one of these functions. Each follows the 02 D3 `SECURITY DEFINER` rules: a `NOLOGIN` owner, `SET search_path = pg_catalog, pg_temp`, `REVOKE EXECUTE … FROM PUBLIC`, scope read from the `app` context functions, and an audit event per write.

| Function | Owner (`NOLOGIN`) | `EXECUTE` granted to | Writes | What it checks |
|---|---|---|---|---|
| `core.create_franchise_tenant(p_application_id, p_timezone)` | `fn_core_tenancy` | `app_api`, `app_api_hq` | `tenants`, `tenant_parents`, `tenant_closure`, `status_history` (tree triggers: audit, outbox) | Milestone 1 task 19: the only franchise-tenant path. Tree lock; `franchise.application.decide` on HQ; type, parent, name and country from the approved application; returns the existing tenant for that application; born `approved` |
| `core.create_tenant(p_type, p_parent_id, p_name, p_source_type, p_source_id, …)` | `fn_core_tenancy` | `app_api_hq` (all types it may create); `app_api` (only `centre`, and only with a source) | `tenants`, `tenant_parents`, `tenant_closure`, outbox | Tree advisory lock; `p_parent_id = ANY(app.tenant_ids())` or `app.scope_all()`; allowed parent type. `region` / `country`: `app.scope_all()` required, no source. `franchise` / `master_franchise`: `franchise.applications` row `p_source_id` with `status = 'approved'`, `proposed_type = p_type`, `proposed_parent_tenant_id = p_parent_id`. `centre`: `franchise.centre_requests` row `p_source_id` with `status = 'approved'` and `tenant_id = p_parent_id`. `UNIQUE (source_type, source_id)` refuses a second tenant from one source; returns the new id |
| `core.reparent_tenant(p_tenant_id, p_new_parent_id, p_valid_from)` | `fn_core_tenancy` | `app_api_hq` | `tenant_parents`, `tenant_closure` | Tree advisory lock; `app.scope_all()`; no cycle; allowed parent type |
| `core.set_tenant_status(p_tenant_id, p_status, p_reason_code, p_reason)`, `core.approve_tenant_status_change(p_change_id)`, `core.reject_tenant_status_change(p_change_id, p_reason_code)`, `core.review_tenant_suspension(p_change_id, p_outcome, p_reason_code)` | `fn_core_tenancy` | `app_api`, `app_api_hq` (the franchise director acts in their own scope; decision log 2026-12-21) | `tenants.status`, `tenant_status_changes`, status history, audit, outbox | Milestone 1 task 15: tenant in the caller's scope and of type franchise or master franchise; allowed FMS-08 transition; reason code; the transition's permission on the HQ tenant (`core.holds_hq_permission()`, owner `fn_core_identity`); activation, reinstatement, expiry, termination (also from contracted or onboarding, for a franchise that never went live) and exit by two people (requester ≠ approver, both still holding the permission); suspension by one, reviewed afterwards by a second (Decisions 9, 12). `core.tenant_lifecycle_refusal(p_tenant_id, p_activity)` (`app_api`, `app_api_hq`, `app_worker`) answers whether the tenant may recruit or enrol: only when it and every franchise or master franchise above it are active |
| `core.invite_member(p_tenant_id, p_kind, p_title, p_email_hmac)` | `fn_core_memberships` | `app_api`, `app_api_hq` | `invitations` | No longer used since Milestone 2 task 3: the row trigger `refuse_without_address` refuses its invitations (no address). Was: tenant in scope; expiry fixed at 7 days; stored only the token's hash |
| `core.invite_member_v2(p_tenant_id, p_kind, p_title, p_email_hmac, p_email_hmac_key_version, p_email_enc, p_email_dek_id)` | `fn_core_memberships` | `app_api`, `app_api_hq` | `invitations`, audit | Milestone 2 task 3: tenant in scope; `core.membership.manage` (and on HQ for `owner`); the encrypted address required; daily limits (50 per inviter, 200 per tenant, 3 per address in a tenant: `core.invitation_rate_limited`); stores a token hash nobody knows, which the email job replaces |
| `core.invitation_email_facts(p_invitation_id)`, `core.issue_invitation_token(p_invitation_id, p_token_sha256, p_attempt)` | `fn_core_memberships` | `app_worker` | `invitations.token_sha256` | Milestone 2 task 3: only an invitation of the job's tenant (`app.tenant_ids()`); the token hash is replaced only while the invitation is pending, unexpired and has an address, so only the token in the last email works; written only when `token_attempt < p_attempt` (the delivery attempt), so a late attempt never replaces a later one's token |
| `core.invitation_emails_to_clear(p_after_tenant, p_after_id, p_limit)`, `core.clear_invitation_email(p_tenant_id, p_invitation_id)` | `fn_core_memberships` | `app_worker` | `invitations.email_enc`, `email_dek_id` | Milestone 2 task 3: the daily key sweep (`runRowKeySweep()`) of ended invitations; clears both columns and returns the key id to destroy in the same transaction |
| `core.accept_invitation(p_token)` | `fn_core_memberships` | `app_api` | `invitations`, `memberships`, then `core.apply_person_link()` | Runs in the **invitee's own session**: `sha256(p_token)` matches a `pending`, unexpired invitation; its `email_hmac` equals the `person_pii.email_hmac` of `app.person_id()`; sets `accepted_at` and `accepted_person_id = app.person_id()`; creates the membership with `origin = 'invitation'` |
| `core.create_staff_person(p_tenant_id, p_kind, p_title, p_pii …)` | `fn_core_memberships` | `app_api`, `app_api_hq` | `persons`, `person_pii`, `memberships` (`origin = 'new_person'`), then `core.apply_person_link()` | `p_tenant_id = ANY(app.tenant_ids())` or `app.scope_all()`; the person is created in the same call, so no existing person can be attached |
| `core.apply_person_link(p_tenant_id, p_person_id, p_reason, p_source_ref_id, p_source_event_id, p_valid_from, p_valid_to)` | `fn_core_person_links` | `fn_core_memberships` (staff); `app_worker` (student and applicant events) | `person_tenant_links` | `staff`: an active membership with that tenant and person whose `origin` is `new_person`, or `invitation` with an invitation `accepted_person_id = p_person_id`. `student` / `applicant`: refused today (no module outbox exists): student links are written by `core.link_student()` from `sis.student_tenant_links` (task 28) and applicant links by `core.link_applicant()` (task 24). As designed: reads the outbox row `p_source_event_id` (`sis.outbox` or `admissions.outbox`) and requires a matching `event_type` (`sis.student_link.opened` / `closed`, `admissions.application.submitted` / `reassigned`), `payload->>'tenant_id' = p_tenant_id` and `payload->>'person_id' = p_person_id`; a missing row (already dropped) fails and the consumer alerts. Idempotent on `source_event_id` |
| `sis.open_student_link(p_student_id, p_tenant_id, p_reason, p_source_type, p_source_id, p_valid_from)` / `sis.close_student_link(p_student_id, p_tenant_id, p_reason, p_valid_to, p_source_type, p_source_id)` | `fn_sis_links` | `app_api`, `app_api_hq`, `app_worker` | `student_tenant_links` | See the DDL below. Created with transfers (task 30); until then the only writer is `sis.open_enrollment_link(p_program_enrollment_id, p_correlation_id)` (`fn_sis_links`, executable by `fn_sis_enrollment` only), the delivering link of a new enrollment (task 28, decision log 2026-12-25) |
| `sis.enroll_accepted_application(p_application_id, p_program_authorization_id, p_correlation_id)` | `fn_sis_enrollment` | `app_api`, `app_worker` | `students`, `program_enrollments`, `status_history` (and the link through `fn_sis_links`) | Reads `admissions.enrollment_facts()` (owner `fn_admissions_offers`) under advisory key 33 and the person's key 29: accepted, every condition met, no offer blocker, no unresolved duplicate-person flag; checks the gate's authorization; writes its audit events (`sis.student.enrolled`, and `sis.student_link.opened` through `sis.open_enrollment_link()`); idempotent on the application (task 28) |
| `core.link_student(p_student_id)` | `fn_core_person_links` | `app_api`, `app_worker` | `person_tenant_links` | One `student` person link per student link, same range; source read from `sis.student_tenant_links` (task 28) |
| `admissions.check_duplicate_lead(p_lead_id, p_correlation_id)` | `fn_admissions_dedupe` | `app_api` | `duplicate_checks`, `lead_disputes`, `lead_dispute_links` | Lead is in `app.tenant_ids()` and contacted or qualified; 20 per tenant per minute, 3 per lead per day, 100 per tenant per day (advisory key 11); returns `{result, dispute_id}` and the tenant's own check count only; symmetric disputes linked to both leads (task 23) |
| `admissions.decide_lead_dispute(p_dispute_id, p_decision, p_correlation_id)` | `fn_admissions_dedupe` | `app_api` | `lead_disputes`, `leads` (`status`) | HQ tenant in `app.tenant_ids()`; the trigger `admissions.lead_dispute_decision_guard()` refuses (42501) a decision unless the signed-in decider holds `admissions.lead_dispute.decide` on HQ (`core.caller_holds_hq_admissions_permission()`, owner `fn_core_identity`, executable by `fn_admissions_dedupe` only; task 23 security review); open dispute; `lead_tenant_keeps`, `other_tenant_keeps` or `both_keep`; audited on the HQ stream (task 23) |
| `admissions.set_lead_daily_cap(p_tenant_id, p_daily_cap, p_expected_version)` | `fn_admissions_lead_cap` | `app_api` | `lead_daily_caps` | Milestone 1 task 23b: `core.caller_may_set_lead_cap()` (owner `fn_core_identity`): the tenant is not HQ, is in `app.tenant_ids()`, and the signed-in caller holds `franchise.lifecycle.activate` on it (HQ `franchise_director`), else 42501; a limit from 1 to 10000 (else `admissions.lead_cap_invalid`); the expected version must be the latest (0 for the default; else `admissions.version_conflict`); under advisory key 11; returns the old limit, the new limit and the new version |
| `ai.callable_agent_version(p_version_id, p_purpose, p_tenant_id)` | `fn_ai_registry` | `app_ai_gateway` | nothing (reads the registry) | Milestone 2 task 18a: the pinned provider and model of a callable version (approved, or a draft or evaluated version for an HQ-tenant evaluation) and whether the purpose fits its agent; the tenant is a parameter (the verified scope token's), an exception to D3 rule 4 (decision log 2026-12-25) |
| `core.caller_holds_franchise_permission(p_tenant_id, p_permission_code)` | `fn_core_identity` | `app_api` | nothing (reads grants) | Milestone 1 task 21 (security review): whether the signed-in caller (`app.person_id()`, never a parameter) holds `franchise.lifecycle.activate` or `core.membership.manage` (any other code is false) on the tenant; used by the franchise onboarding triggers (`franchise.onboarding_writer()`, `franchise.check_staff_check()`) and, once per statement, by the `franchise.staff_checks` read policy |
| `core.caller_holds_funding_check_permission(p_tenant_id)` | `fn_core_identity` | `app_api` | nothing (reads grants) | Owner decision 2026-12-23 (HQ finance checks teach-out funding; migration `20261223200000`): whether the signed-in caller (`app.person_id()`, never a parameter) holds `franchise.funding.check` on the tenant; used by `franchise.check_funding_check()` (replaced in `20261223200100`) when a funding check is decided |
| `core.membership_is_callers(p_tenant_id, p_membership_id)`, `core.current_staff_membership_ids(p_tenant_id)` | `fn_core_identity` | `app_api`; `fn_franchise_onboarding` | nothing | Milestone 1 task 21 (commit security review): whether a membership is the signed-in caller's own (the staff-check trigger refuses one's own), and the ids of a tenant's current staff memberships (activation needs every one trained) |
| `franchise.lifecycle_blockers(p_tenant_id, p_to_status, p_requester, p_approver)`, `franchise.teach_out_refusal(p_tenant_id)`, `franchise.teach_out_recheck_candidates()`, `franchise.open_teach_out_recheck(p_tenant_id, p_trigger, p_trigger_ref, p_enrolled_count)` | `fn_franchise_onboarding` | `app_api` and `fn_core_tenancy`; `app_api`, `app_api_hq`, `app_worker`; `app_worker`; `app_worker` | `teach_out_rechecks` and its audit event (the last one only) | Milestone 1 task 21: the activation readiness codes the lifecycle trigger on `core.tenant_status_changes` raises; the teach-out step of the enrollment gate; the funding re-check job (one re-check per trigger) |
| `admissions.record_lead_status()` (trigger) | `fn_admissions_dedupe` | — | `status_history` | Every lead status with the person in the context (task 23) |
| `admissions.record_catalog_entry_status()` (trigger) | `fn_admissions_history` | — | `status_history` (catalog rows only, own insert policy) | Every catalog entry status with the person in the context and a withdrawal's reason code (task 22). The module has one shared `status_history`: task 22 widened task 23's table (`reason_code`, `correlation_id`, entity types lead and catalog entry, actor types person, service, agent and system) |
| `admissions.submit_application(p_application_id, p_lead_email_hmac, p_hmac_key_version)` | `fn_admissions_submit` | `app_api` | `applications` (`status`, `submitted_at`, `handling_tenant_id`, `lead_*`, `application_number`), `leads` (conversion) | Caller is the applicant (`person_id = me`); status is `draft` with answers and the notice; the handling tenant is the tenant of the still-published catalog entry, never from the caller; converts the person's open lead there (Milestone 1 task 24). `admissions.reassign_application()` (`fn_admissions_dedupe`), `admissions.shred_converted_leads()` (`fn_admissions_submit`, erasure, asks `privacy.erasure_allows_admissions()`) and `core.link_applicant()` (`fn_core_person_links`, applicant links from the application timeline) are its task 24 siblings |
| `admissions.decide_application()`, `issue_offer()`, `withdraw_offer()`, `decide_offer_condition()`, `respond_to_offer()`, `file_appeal()`, `decide_appeal()`, `expire_offers()` | `fn_admissions_offers` | `app_api` (`expire_offers()` and the notice readers: `app_worker`) | `applications` (`status`), `application_decisions`, `offers`, `offer_conditions`, `decision_appeals`, `applicant_notices`, `eligibility_decisions` (`appeal_upheld` only) | Milestone 1 task 27: advisory key 33 per application; the counsellor of the handling tenant (`core.caller_holds_offer_permission()`, `admissions.application.review`), never on their own application; an offer only while `offer_blockers()` is empty and with the gate's authorization; the answer and the appeal only by the applicant (`person_id = me`); the appeal decision only by an HQ holder of `admissions.appeal.decide` who took no earlier decision on the application |
| `admissions.request_condition_waiver()`, `decide_condition_waiver()` | `fn_admissions_offers` | `app_api` | `condition_waiver_decisions`, `offer_conditions` (the approved waiver), `applicant_notices` | Milestone 1 task 27b: advisory key 33 per application; the request by the counsellor of the handling tenant (`admissions.application.review`); the decisions only by HQ holders of `admissions.eligibility_exception.decide` (`core.caller_holds_waiver_permission()`), two different people, never the requester or the applicant; the approval keeps the gate's authorization |
| `core.index_applicant_identity(p_application_id, p_hmac, p_key_version)` / `core.unindex_applicant_identity()` (and `core.person_has_live_application(p_person_id)`, executable by `fn_admissions_dedupe` only) | `fn_core_identity` | `app_api` | `persons.identity_hmac`, `identity_hmac_key_version` | Caller's own person only (`app.person_id()`), active; index needs the caller's own application submitted and not withdrawn; unindex clears only when no application of the caller is live; under a hold index stores only a first fingerprint and unindex clears none, and `core.unindex_withdrawn_applicants(p_limit)` (`app_worker`) clears it after the release (task 25) |
| `admissions.flag_duplicate_persons(p_application_id, p_correlation_id)` / `admissions.flag_open_duplicate_persons(p_limit)` (both through the owner-only `admissions.match_duplicate_person()`) | `fn_admissions_dedupe` | `app_api` / `app_worker` (every 15 minutes, every open application, page by page from the cursor in `duplicate_person_sweep`) | `duplicate_person_flags` (insert), audit | Caller's own open application (the worker: every open application); matches active persons with the same HMAC and key version who still have a live application and no legal hold on the person or on a tenant handling their live application (`privacy.person_on_hold()`); at most 5 flags per submitting person in all; returns nothing to the applicant; lock 24 before advisory key 29, persons in sorted order (task 25) |
| `admissions.decide_duplicate_person(p_flag_id, p_action, p_row_version, p_correlation_id)` | `fn_admissions_dedupe` | `app_api` | `duplicate_person_flags` (status), audit | Caller holds `admissions.duplicate_person.review` on HQ; row version; approver ≠ proposer; the caller is never one of the flag's persons; link steps only between active persons without a hold (task 25) |
| `assessment.start_attempt(p_delivery_id, p_course_enrollment_id)` | `fn_assessment_attempts` | `app_api` | `attempts`, `attempt_items` | Caller is the student; delivery window open; `max_attempts`; the API checked enrollment and holds through `sis` before the call |
| `assessment.submit_attempt(p_attempt_id, p_idempotency_key, p_file_id, p_package_sha256)` | `fn_assessment_attempts` | `app_api` | `submissions`, `attempts.status` / `submitted_at` | Caller is the attempt's student; status `in_progress` and `now() <= deadline_at` + 5 min grace; inserts the submission and sets `submitted` in one transaction. Idempotent: a repeat with the same `(attempt_id, idempotency_key)` and the same `package_sha256` returns the first submission; a different hash is refused |
| `assessment.close_expired_attempts()` | `fn_assessment_attempts` | `app_worker` (scheduled every minute) | `attempts.status` | Sets every `in_progress` attempt with `deadline_at` + 5 min `< now()` to `abandoned`; one audit event per attempt |
| `assessment.serve_attempt_items(p_attempt_id)` | `fn_assessment_serve` | `app_api` | — (read) | See the DDL below |
| `finance.lookup_provider_account(p_provider, p_account_ref)` | `fn_finance_webhooks` | `app_api` (webhook route only) | — (read) | Returns only `id`, `tenant_id`, `config_secret_ref` of the one matching account |
| `classroom.register_recording(…)` / `classroom.release_recording(p_recording_id)` | `fn_classroom_media` | `app_worker` / `app_api` | `recordings` | Release: caller is section staff; the service has checked consent events for every participant |

Each owner role has only the grants its functions need, plus named policies `TO <owner>` on those tables and an `INSERT` policy on `audit.events`. Example:

```sql
CREATE ROLE fn_sis_links NOLOGIN;                       -- no BYPASSRLS, owns no table
GRANT USAGE ON SCHEMA sis TO fn_sis_links;
GRANT SELECT, INSERT, UPDATE (valid_to) ON sis.student_tenant_links TO fn_sis_links;
GRANT SELECT ON sis.program_enrollments, sis.transfers TO fn_sis_links;
GRANT USAGE ON SCHEMA compliance TO fn_sis_links;
GRANT SELECT (id, tenant_id, successor_tenant_id, status) ON franchise.teach_out_plans TO fn_sis_links;
CREATE POLICY fn_links_select ON sis.student_tenant_links FOR SELECT TO fn_sis_links USING (true);
CREATE POLICY fn_links_insert ON sis.student_tenant_links FOR INSERT TO fn_sis_links WITH CHECK (true);
CREATE POLICY fn_links_update ON sis.student_tenant_links FOR UPDATE TO fn_sis_links USING (true) WITH CHECK (true);
CREATE POLICY fn_links_src_pe ON sis.program_enrollments FOR SELECT TO fn_sis_links USING (true);
CREATE POLICY fn_links_src_tr ON sis.transfers           FOR SELECT TO fn_sis_links USING (true);
CREATE POLICY fn_links_src_to ON franchise.teach_out_plans FOR SELECT TO fn_sis_links USING (true);  -- allowlisted source read (02 D3)

CREATE FUNCTION sis.open_student_link(p_student_id uuid, p_tenant_id uuid, p_reason text,
                                      p_source_type text, p_source_id uuid, p_valid_from timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Scope comes from the transaction context, never from a parameter.
  IF NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'tenant % is not in the caller''s scope', p_tenant_id USING ERRCODE = '42501';
  END IF;
  IF p_source_type = 'program_enrollment' THEN
    PERFORM 1 FROM sis.program_enrollments e
     WHERE e.id = p_source_id AND e.student_id = p_student_id
       AND e.enrolled_via_tenant_id = p_tenant_id AND e.status = 'active';
  ELSIF p_source_type = 'transfer' THEN
    PERFORM 1 FROM sis.transfers t
     WHERE t.id = p_source_id AND t.student_id = p_student_id
       AND t.to_tenant_id = p_tenant_id AND t.status = 'approved';
  ELSIF p_source_type = 'teach_out_plan' AND app.scope_all() THEN   -- HQ only
    PERFORM 1 FROM franchise.teach_out_plans p
     WHERE p.id = p_source_id AND p.successor_tenant_id = p_tenant_id
       AND p.status IN ('approved', 'active');
  ELSE
    RAISE EXCEPTION 'source type % not allowed', p_source_type USING ERRCODE = '42501';
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no valid source for this link' USING ERRCODE = '42501';
  END IF;
  INSERT INTO sis.student_tenant_links (student_id, tenant_id, reason, valid_from,
                                        source_type, source_id, created_by)
  VALUES (p_student_id, p_tenant_id, p_reason, p_valid_from,
          p_source_type, p_source_id, app.person_id());
  INSERT INTO audit.events (tenant_id, category, action, outcome, actor_type, actor_id,
                            target_type, target_id, target_tenant_id, schema_version)
  VALUES (p_tenant_id, 'authorization', 'sis.student_link.open', 'success', 'person',
          app.person_id(), 'student', p_student_id, p_tenant_id, 1);
END $$;
ALTER FUNCTION sis.open_student_link(uuid, uuid, text, text, uuid, timestamptz) OWNER TO fn_sis_links;
REVOKE EXECUTE ON FUNCTION sis.open_student_link(uuid, uuid, text, text, uuid, timestamptz) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION sis.open_student_link(uuid, uuid, text, text, uuid, timestamptz)
  TO app_api, app_api_hq, app_worker;
```

**Staff memberships need the person's consent.** `app_api` has no `INSERT` on `core.memberships`, so a franchise admin cannot attach someone else's student to their tenant and then read that person's `person_pii` through the staff link. The two creation paths:

```sql
CREATE FUNCTION core.accept_invitation(p_token text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE inv core.invitations; me uuid := app.person_id(); m_id uuid;
BEGIN
  IF me IS NULL THEN
    RAISE EXCEPTION 'sign in first' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO inv FROM core.invitations
   WHERE token_sha256 = sha256(convert_to(p_token, 'UTF8'))
     AND status = 'pending' AND expires_at > now()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid or expired invitation' USING ERRCODE = '42501';
  END IF;
  -- The invitation was sent to an email address; the signed-in person must own it.
  PERFORM 1 FROM core.person_pii p WHERE p.person_id = me AND p.email_hmac = inv.email_hmac;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invitation is for another person' USING ERRCODE = '42501';
  END IF;
  UPDATE core.invitations SET status = 'accepted', accepted_at = now(), accepted_person_id = me
   WHERE tenant_id = inv.tenant_id AND id = inv.id;
  INSERT INTO core.memberships (tenant_id, person_id, kind, title, origin, invitation_id, valid_from, status)
  VALUES (inv.tenant_id, me, inv.kind, inv.title, 'invitation', inv.id, now(), 'active')
  RETURNING id INTO m_id;
  PERFORM core.apply_person_link(inv.tenant_id, me, 'staff', m_id, NULL, now(), NULL);
  -- audit event: core.membership.accept (same transaction)
  RETURN m_id;
END $$;
ALTER FUNCTION core.accept_invitation(text) OWNER TO fn_core_memberships;
REVOKE EXECUTE ON FUNCTION core.accept_invitation(text) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION core.accept_invitation(text) TO app_api;
-- fn_core_memberships: SELECT/UPDATE on invitations, SELECT (person_id, email_hmac) on person_pii,
-- INSERT on memberships, each with a named policy TO fn_core_memberships; EXECUTE on apply_person_link.
```

`core.create_staff_person()` creates the `persons` and `person_pii` rows and the membership (`origin = 'new_person'`) in one call, so it can never point at an existing person. In `core.apply_person_link()`, the `staff` branch accepts only a membership with `origin = 'new_person'`, or `origin = 'invitation'` whose invitation has `accepted_person_id = p_person_id`. The `student` / `applicant` branch reads the source outbox row:

```sql
  -- inside core.apply_person_link(), owner fn_core_person_links
  ELSIF p_reason = 'student' THEN
    PERFORM 1 FROM sis.outbox o              -- allowlisted source read (02 D3)
     WHERE o.id = p_source_event_id
       AND o.event_type IN ('sis.student_link.opened', 'sis.student_link.closed')
       AND (o.payload ->> 'tenant_id')::uuid = p_tenant_id
       AND (o.payload ->> 'student_id')::uuid = p_person_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'source event % does not match', p_source_event_id USING ERRCODE = '42501';
    END IF;
  -- 'applicant' is the same against admissions.outbox and the admissions event types.
```

**Cross-tenant test for this path** (M0 task 12): as a franchise A admin, try to (1) insert a `core.memberships` row for a franchise B student (expect `permission denied`), (2) call `core.apply_person_link()` directly (expect `permission denied`), (3) create an invitation for the student's email and accept it in the admin's own session (expect "invitation is for another person"), (4) call `apply_person_link()` through the worker with a made-up or mismatched `source_event_id` (expect refusal). After each step, reading the student's `core.person_pii` as franchise A returns no row.

#### 2.19.4 What a student may write (self scope)

Only the tables in 02 D4 get self-scope write policies. Two examples show the pattern; the others follow it with the commands and columns listed in 02 D4.

```sql
-- Exam answers: insert and update while my attempt is open. Staff never write this table,
-- so column grants on app_api are safe here.
CREATE POLICY self_insert ON assessment.attempt_responses FOR INSERT TO app_api
  WITH CHECK (student_id = (SELECT app.person_id())
              AND attempt_id IN (SELECT a.id FROM assessment.attempts a
                                 WHERE a.student_id = (SELECT app.person_id())
                                   AND a.status = 'in_progress' AND a.deadline_at > now()));
CREATE POLICY self_update ON assessment.attempt_responses FOR UPDATE TO app_api
  USING      (student_id = (SELECT app.person_id()))
  WITH CHECK (student_id = (SELECT app.person_id())
              AND attempt_id IN (SELECT a.id FROM assessment.attempts a
                                 WHERE a.student_id = (SELECT app.person_id())
                                   AND a.status = 'in_progress' AND a.deadline_at > now()));
GRANT SELECT,
      INSERT (attempt_id, item_version_id, student_id, response, content_sha256, saved_at),
      UPDATE (response, content_sha256, saved_at)
  ON assessment.attempt_responses TO app_api;

-- Appeals: a student files; only HQ reviewers change it.
CREATE POLICY self_insert ON assessment.appeals FOR INSERT TO app_api
  WITH CHECK (student_id = (SELECT app.person_id()) AND status = 'filed'
              AND attempt_id IN (SELECT a.id FROM assessment.attempts a
                                 WHERE a.student_id = (SELECT app.person_id())));
GRANT SELECT, INSERT (student_id, attempt_id, grounds) ON assessment.appeals TO app_api;  -- status DEFAULT 'filed'
GRANT SELECT, UPDATE (status, reviewer_person_id, outcome_revision_id) ON assessment.appeals TO app_api_hq;
CREATE POLICY hq_update ON assessment.appeals FOR UPDATE TO app_api_hq
  USING ((SELECT app.scope_all())) WITH CHECK ((SELECT app.scope_all()));
```

**Applications (kind `H`).** Staff of the handling tenant also use `app_api`, so a column grant cannot limit only the applicant. A trigger does it instead:

```sql
CREATE POLICY self_select ON admissions.applications FOR SELECT TO app_api
  USING (person_id = (SELECT app.person_id()));
CREATE POLICY self_insert ON admissions.applications FOR INSERT TO app_api
  WITH CHECK (person_id = (SELECT app.person_id()) AND status = 'draft'
              AND handling_tenant_id IS NULL AND lead_tenant_id IS NULL AND lead_id IS NULL
              AND application_number IS NULL AND policy_version_id IS NULL
              AND submitted_at IS NULL);
CREATE POLICY self_update ON admissions.applications FOR UPDATE TO app_api
  USING      (person_id = (SELECT app.person_id()) AND status = 'draft')
  WITH CHECK (person_id = (SELECT app.person_id()) AND status = 'draft');
CREATE POLICY handling_select ON admissions.applications FOR SELECT TO app_api
  USING (handling_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY handling_update ON admissions.applications FOR UPDATE TO app_api
  USING      (handling_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (handling_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- plus hq_select / hq_update for app_api_hq (02 D3 template)

CREATE FUNCTION admissions.applications_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Insert reachable only through self scope: a bare draft; the server sets everything else
  -- later through submit_application().
  IF TG_OP = 'INSERT' THEN
    IF NOT app.scope_all()
       AND NOT coalesce(NEW.handling_tenant_id = ANY (app.tenant_ids()), false)
       AND (NEW.status <> 'draft'
            OR num_nonnulls(NEW.handling_tenant_id, NEW.lead_tenant_id, NEW.lead_id,
                            NEW.application_number, NEW.policy_version_id, NEW.submitted_at) > 0) THEN
      RAISE EXCEPTION 'an applicant may insert only a bare draft' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  -- Only the HQ pool may move an application to another handling tenant.
  IF NEW.handling_tenant_id IS DISTINCT FROM OLD.handling_tenant_id AND NOT app.scope_all() THEN
    RAISE EXCEPTION 'handling tenant can be changed only by HQ' USING ERRCODE = '42501';
  END IF;
  -- Reachable through self scope alone: only intake_id and form_answers may change.
  IF NOT app.scope_all()
     AND NOT coalesce(OLD.handling_tenant_id = ANY (app.tenant_ids()), false)
     AND (to_jsonb(NEW) - ARRAY['intake_id','form_answers','updated_at','row_version'])
         IS DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['intake_id','form_answers','updated_at','row_version']) THEN
    RAISE EXCEPTION 'an applicant may change only intake_id and form_answers' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER applications_guard BEFORE INSERT OR UPDATE ON admissions.applications
  FOR EACH ROW EXECUTE FUNCTION admissions.applications_guard();
```

**Grade, result and award tables.** `app_api` has `SELECT` only and no `INSERT`, `UPDATE` or `DELETE` policy. The writers have their own:

```sql
GRANT SELECT ON assessment.grade_revisions TO app_api, app_api_hq;
GRANT SELECT, INSERT ON assessment.grade_revisions TO app_scoring;
-- Academic data is HQ-owned; the API checked the marker's or registrar's permission in OpenFGA
-- before calling the scoring service, which writes one audit event per revision.
CREATE POLICY scoring_select ON assessment.grade_revisions FOR SELECT TO app_scoring USING (true);
CREATE POLICY scoring_insert ON assessment.grade_revisions FOR INSERT TO app_scoring WITH CHECK (true);
-- Same pattern: grade_criterion_scores, grade_releases, current_grades and course_result_* (app_scoring);
-- grading_evidence (app_ai_grader); awards, award_approvals, issued_credentials,
-- credential_status_events (app_api_hq, gated by app.scope_all()).
```

#### 2.19.5 Rows a student writes under the HQ tenant

```sql
-- Every module's idempotency_keys. For app_api every policy also binds the principal.
CREATE POLICY t_select ON sis.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]) AND principal_id = (SELECT app.person_id()));
CREATE POLICY self_select ON sis.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY self_insert ON sis.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));

-- audit.events: insert only. Staff rows by tenant scope; self rows on the HQ stream as myself.
CREATE POLICY t_insert ON audit.events FOR INSERT TO app_api, app_worker
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- Service roles that write HQ-owned academic or AI events (app_scoring, app_ai_grader,
-- app_ai_gateway) and the fn_* owner roles get their own INSERT policy and the same column grants.
CREATE POLICY self_insert ON audit.events FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));

-- Every module's outbox: the same two INSERT policies, on actor_id. No SELECT for app roles.
CREATE POLICY self_insert ON sis.outbox FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
```

The context helper never adds the HQ tenant to a student's `app.tenant_ids`; a test signs in as a student and asserts that the array is empty.

#### 2.19.6 Insert-time columns callers cannot set

```sql
-- Column-level INSERT: every column except id, writer_xid and recorded_at, so their defaults apply.
-- app_api_hq (HQ scope, D3) gets the same column grants (built in task 9).
REVOKE INSERT ON audit.events FROM app_api, app_api_hq, app_worker;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO app_api, app_api_hq, app_worker;

-- Backstop for any role with wider grants. It checks and does not overwrite, because a
-- BEFORE row trigger may not move a row to another partition.
CREATE FUNCTION audit.events_insert_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.writer_xid IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'writer_xid must be the current transaction';
  END IF;
  IF abs(extract(epoch FROM app.uuidv7_time(NEW.id) - clock_timestamp())) > 5 THEN
    RAISE EXCEPTION 'event id time is out of range';
  END IF;
  IF NEW.details IS NOT NULL AND NEW.details_dek_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM audit.detail_schemas d
                     WHERE d.action = NEW.action AND d.schema_version = NEW.schema_version) THEN
    RAISE EXCEPTION 'plain details are not allowed for action %', NEW.action;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER events_insert_guard BEFORE INSERT ON audit.events
  FOR EACH ROW EXECUTE FUNCTION audit.events_insert_guard();
```

The built trigger (task 9, `apps/api/db/migrations/audit/`) goes further than this sketch: it refuses a non-UUIDv7 `id`, a `recorded_at` other than `now()` and an `occurred_at` outside 2000–2200, and for plain details it enforces each key's registered rule and the exact RFC 8785 canonical bytes; it uses `uuid_extract_timestamp()`, so `app.uuidv7_time()` is not needed for it.

Every `<module>.outbox` gets the same column grants (excluding `id`, `writer_xid`) and the first two checks; `finance.journal_entries` gets a grant that excludes `created_xid` and the `writer_xid` check on that column. `app.uuidv7_time(uuid)` returns the timestamp inside a UUIDv7.

#### 2.19.7 Section-scoped content (kind `C`) and exam items (kind `Gx`)

```sql
-- classroom.posts: the wall is the section. Reads use the array form of 02 D4 (2026-12-21):
-- an IN (subquery) inside a policy stays a hashed SubPlan and scans the table. The section
-- scope is load-tested when the classroom module is built.
CREATE POLICY c_select ON classroom.posts FOR SELECT TO app_api
  USING (section_id = ANY ((SELECT array_agg(c.section_id) FROM app.scope_sections c)::uuid[])
         OR author_person_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[]));
CREATE POLICY c_insert ON classroom.posts FOR INSERT TO app_api
  WITH CHECK (author_person_id = (SELECT app.person_id())
              AND section_id = ANY ((SELECT array_agg(c.section_id) FROM app.scope_sections c)::uuid[]));
CREATE POLICY c_moderate ON classroom.posts FOR UPDATE TO app_api
  USING      (section_id = ANY ((SELECT array_agg(s.section_id) FROM sis.section_staff s
                                  WHERE s.person_id = (SELECT app.person_id())
                                    AND s.valid_from <= now() AND (s.valid_to IS NULL OR s.valid_to > now()))::uuid[]))
  WITH CHECK (section_id = ANY ((SELECT array_agg(s.section_id) FROM sis.section_staff s
                                  WHERE s.person_id = (SELECT app.person_id())
                                    AND s.valid_from <= now() AND (s.valid_to IS NULL OR s.valid_to > now()))::uuid[]));
-- Every policy in the array form (Milestone 2 task 13 template, apps/api/db/templates/section-scoped-table.sql).
GRANT SELECT, INSERT (forum_id, author_person_id, body), UPDATE (status) ON classroom.posts TO app_api;
-- A BEFORE INSERT trigger copies section_id from classroom.forums (same schema); WITH CHECK then tests it.
-- classroom.recordings: c_select = section staff always, or release_status = 'released' AND section in
-- app.scope_sections. Writes only through register_recording() / release_recording() (2.19.3).

-- Exam items: no grant to app_api at all. A student receives the items of an open attempt only here.
CREATE FUNCTION assessment.serve_attempt_items(p_attempt_id uuid)
RETURNS TABLE (item_position int, item_version_id uuid, item_type text,
               body_file_id uuid, variant_seed bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT ai.position, iv.id, iv.item_type, iv.body_file_id, ai.variant_seed
  FROM   assessment.attempts a
  JOIN   assessment.attempt_items ai ON ai.attempt_id = a.id AND ai.student_id = a.student_id
  JOIN   assessment.item_versions iv ON iv.id = ai.item_version_id
  WHERE  a.id = p_attempt_id
    AND  a.student_id = (SELECT app.person_id())
    AND  a.status = 'in_progress' AND a.deadline_at > now()
$$;
ALTER FUNCTION assessment.serve_attempt_items(uuid) OWNER TO fn_assessment_serve;
REVOKE EXECUTE ON FUNCTION assessment.serve_attempt_items(uuid) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION assessment.serve_attempt_items(uuid) TO app_api;
```

#### 2.19.8 Role grants: approvals that fail on NULL

```sql
ALTER TABLE core.role_grants
  ALTER COLUMN requested_by SET NOT NULL,
  ADD CONSTRAINT approved_has_approver CHECK (
        status IN ('requested','rejected')
     OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  ADD CONSTRAINT revoked_has_fields CHECK (
        status <> 'revoked' OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)),
  ADD CONSTRAINT break_glass_rules CHECK (
        kind <> 'break_glass'
     OR (purpose IS NOT NULL AND valid_to IS NOT NULL
         AND (status IN ('requested','rejected')
              OR (second_approver_id IS NOT NULL
                  AND second_approver_id IS DISTINCT FROM approved_by
                  AND second_approver_id IS DISTINCT FROM requested_by))));

-- SECURITY DEFINER, so RLS on the caller can never hide the membership or role and turn a
-- check into NULL. The owner may read only what the check needs.
CREATE ROLE fn_core_grants NOLOGIN;
GRANT SELECT (tenant_id, id, person_id) ON core.memberships TO fn_core_grants;
GRANT SELECT (id, requires_approval, is_privileged) ON core.roles TO fn_core_grants;
CREATE POLICY fn_grants_m ON core.memberships FOR SELECT TO fn_core_grants USING (true);

CREATE FUNCTION core.role_grants_approval_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE grantee uuid; needs_two boolean;
BEGIN
  SELECT m.person_id INTO grantee FROM core.memberships m
   WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id;
  SELECT (r.requires_approval OR r.is_privileged) INTO needs_two
    FROM core.roles r WHERE r.id = NEW.role_id;
  IF grantee IS NULL OR needs_two IS NULL THEN
    RAISE EXCEPTION 'membership or role not found' USING ERRCODE = '42501';
  END IF;
  IF NEW.approved_by IS NOT DISTINCT FROM grantee
     OR NEW.second_approver_id IS NOT DISTINCT FROM grantee THEN
    RAISE EXCEPTION 'a person cannot approve a grant to themselves' USING ERRCODE = '42501';
  END IF;
  IF (needs_two OR NEW.kind <> 'standard')
     AND NEW.approved_by IS NOT DISTINCT FROM NEW.requested_by THEN
    RAISE EXCEPTION 'approver must differ from requester' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION core.role_grants_approval_guard() OWNER TO fn_core_grants;
REVOKE EXECUTE ON FUNCTION core.role_grants_approval_guard() FROM PUBLIC;
CREATE TRIGGER role_grants_approval_guard BEFORE INSERT OR UPDATE ON core.role_grants
  FOR EACH ROW EXECUTE FUNCTION core.role_grants_approval_guard();
```

`IS NOT DISTINCT FROM` matters here: `grantee` is never NULL after the first check, so a NULL `approved_by` (a grant still `requested`) does not match, and a set one is compared exactly. A requested grant (`approved_by` NULL) passes the trigger; the `CHECK`s stop it from becoming `approved` without an approver.

#### 2.19.9 AI runs and conversations (kind `M`, DM-6)

```sql
CREATE POLICY m_select ON ai.agent_runs FOR SELECT TO app_api
  USING (   (student_id IS NULL AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
         OR  student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[]));
CREATE POLICY hq_select ON ai.agent_runs FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- Gateway: runs with no student in the caller's tenants; a student's own runs; and staff runs
-- about a student in the caller's academic scope (advising, summaries).
-- Built in Milestone 2 task 17 in a stricter first form: the tenant is always in scope, the
-- row's person_id is the context's person, and only the student's own session may write a
-- student run; the staff branch below comes with tasks 41 and 42:
--   WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
--               AND person_id IS NOT DISTINCT FROM (SELECT app.person_id())
--               AND (student_id IS NULL OR student_id = (SELECT app.person_id())))
CREATE POLICY gw_insert ON ai.agent_runs FOR INSERT TO app_ai_gateway
  WITH CHECK (   (student_id IS NULL AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
              OR  student_id = (SELECT app.person_id())
              OR  student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[]));
-- Grading runs: the grader's own policy. Academic data is HQ-owned and the grading request was
-- checked before it reached the grader, so the check is on the shape of the row, not the scope.
CREATE POLICY grader_insert ON ai.agent_runs FOR INSERT TO app_ai_grader
  WITH CHECK (purpose = 'grading' AND student_id IS NOT NULL);
-- A run about a student must name the student, so it can never fall into the
-- tenant-only branch: CHECK (purpose NOT IN ('tutoring','grading','advising') OR student_id IS NOT NULL).
-- The same m_select on ai.conversations, ai.agent_run_citations and ai.tool_calls
-- (all three carry student_id). For a student run the gateway copies tenant_id from the
-- student's current delivering link. After a transfer, the old franchise sees none of the
-- student's runs, because access goes through student_id only.
```

#### 2.19.10 Personal data (`core.person_pii`)

```sql
CREATE POLICY pn_select ON core.person_pii FOR SELECT TO app_api
  USING (   person_id = (SELECT app.person_id())
         OR person_id IN (SELECT l.person_id FROM core.person_tenant_links l
                          WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
                            AND l.valid_from <= now()
                            AND (l.valid_to IS NULL OR l.valid_to > now())));
CREATE POLICY pn_self_update ON core.person_pii FOR UPDATE TO app_api
  USING      (person_id = (SELECT app.person_id()))
  WITH CHECK (person_id = (SELECT app.person_id()));
CREATE POLICY hq_select ON core.person_pii FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- Index: person_tenant_links PK (tenant_id, person_id, reason, valid_from) serves the subquery.
```

---

## 3. Duplication review

### 3.1 Duplication we removed on purpose

| Risk of duplication | What we do instead |
|---|---|
| Name, email and phone stored on applicants, students and staff separately | **One** `core.person_pii` row per person. Applicant, student and staff are roles (`applications`, `students`, `memberships`) that point to the person. The franchise lead is the one listed exception (3.2) |
| Login email and password in our database and in Keycloak | Keycloak alone. We keep `accounts (idp_issuer, idp_subject)` |
| A separate centres hierarchy | Centres are tenants of type `centre`; `centre_details` is a 1:1 extension |
| Separate tables for roles, delegations and break-glass grants | One `core.role_grants` table with `kind`, approval and revocation fields |
| Roles and grants kept in several places (database, OpenFGA, tokens) | One source per layer: permission codes in code (copied to `core.permissions`); roles in `core.roles`; grants in `core.role_grants`. OpenFGA tuples are generated and drift-checked hourly. Tokens carry identity only |
| **v1: a student membership and `delivering_tenant_id` both said "this student belongs to franchise X"** | `sis.student_tenant_links` is the only student-to-franchise link; `core.memberships` is for staff only (02 D4) |
| **v1: `students.status` next to program enrollment statuses** | Removed. A student's state is derived from `program_enrollments` and `program_enrollment_periods` |
| **v1: `credentials.status` next to revocations** | Status derived from `credential_status_events` |
| **v1: `item_versions.exposure_count`, a hot counter on an "immutable" row** | Counted from `attempt_items` on the reader, or rolled up nightly |
| **v1: `core.security_events` next to `audit.events`** | One security log: login events are `audit.events` with `category = 'authentication'` |
| **v1: status history only in the audit log** | One home per purpose: business timelines in `<module>.status_history`; tamper-evident security events in `audit.events` |
| A documents table in every module | One `core.files` for human documents. AI payloads are S3 keys on the run, not files |
| Countries and currencies copied into several modules | One copy each in `ref` |
| Invoice totals, "paid" status and balance due stored as columns | Computed from lines, allocations, credit notes and ledger lines |
| Refund and chargeback as payment statuses | Their own rows (`refunds`, `disputes`), so the original success stays visible |
| Fee amounts copied into the catalog | Prices only in `finance.fee_items` |
| Chunk text in both `content_assets` and the vector table | `content_chunks.chunk_text` is the only searchable copy |
| AI prompts and outputs in rows and in S3 | Only in S3; rows hold keys and hashes |
| `centre_details.emergency_contact jsonb` with a person's contact data | A reference to a person; contacts live in `person_pii` |
| `roles.grantable_by_role_ids uuid[]` | `role_grantability` junction |
| Agent tools, retrieval scope, offer conditions and blueprints in `jsonb` | Real tables (`agent_config_tools`, `agent_config_sources`, `offer_conditions`, `blueprint_rows`) |

### 3.2 Deliberate copies, and how each stays correct

| Copy | Why | How it stays correct |
|---|---|---|
| `student_id` on academic child tables (`course_enrollments`, `attempts`, `grade_revisions`, `grade_criterion_scores`, …) | RLS needs it on the row; future shard key | **Inside a module:** composite foreign keys `(student_id, parent_id) → parent (student_id, id)` refuse a mismatch. **Across modules** (for example `attempts.course_enrollment_id` → `sis`): the `sis` API checks the pair on insert, and the nightly consistency job checks it again |
| `delivering_tenant_id` on `course_enrollments`, `attempts`, `attendance`, `conversations`, `awards` | An immutable historical fact (HEF-10, HEF-11) | Set at insert from the student's active `delivering` link; never updated (append-only tables, and column-level `UPDATE` privileges withheld on mutable ones); the nightly job checks that a matching link was active at insert time |
| `tenant_id` on child tables | RLS on every tenant-owned table | Composite tenant foreign keys (D1, D3) |
| Lead contact data on `admissions.leads` | OPS-02: a franchise's lead must not join HQ's global identity graph or expose another tenant's data | Encrypted under a per-lead key; dedupe by blind index through a function that returns no data; copied into `person_pii` when an application is submitted; the lead's key is destroyed 30 days after conversion or by its retention rule (`pii_shredded_at`) |
| `finance.invoice_bill_to` | Tax law requires the bill-to details as issued, for years | Written once at issue; never updated; encrypted with the tenant's finance key; its own retention rule; outside the erasure path by legal obligation |
| `invoice_lines.amount_minor` (and credit-note lines) | Historical invoices keep the original price (FINF-01) | Snapshot by design; the issued-invoice trigger refuses changes |
| `agent_runs.provider` / `model_id` (also on the config version) | Audit must show what actually ran, which can differ during a fallback | Written by the gateway at run time; append-only |
| `assessment.grading_evidence` (copies model, geography and S3 keys of a grading run) | `agent_runs` is dropped after 13 months; grading evidence must last as long as the record (AI-ASSESS-08) | Written once in the same grading flow; append-only; payloads under S3 Object Lock; hashes recorded |
| `assessment.current_grades` | Gradebook screens (a section × all deliveries × all students) would otherwise scan revisions (Moodle `finalgrade` lesson) | Written in the same transaction as each `grade_releases` insert; can be rebuilt from releases at any time; a nightly job rebuilds a sample and compares |
| `core.person_tenant_links` | RLS on personal data needs one scope table | Written only by `core.apply_person_link()` (2.19): staff rows in the same transaction as `memberships`; student and applicant rows from outbox events, idempotent on the event id; nightly rebuild-and-compare; revocation delay within the 60 s target (D16) |
| `core.tenant_closure`, `franchise.territory_closure` | Fast ancestor and descendant checks | Maintained in the same transaction by the only functions allowed to change the tree (`core.create_tenant()`, `core.reparent_tenant()`; for territories, the reference-data push) |
| `finance.account_balances` | Concurrency-safe limits on enforced accounts | Updated in the same transaction as the lines with a version check; nightly check that it equals the sum of lines |
| `integrations.roster_changes` | OneRoster delta feed with `tobedeleted` tombstones | Derived from outbox events; can be rebuilt from status history |
| Reference data in every cell | Local reads, no cross-cell joins | Pushed from the control plane with the same UUIDs; read-only in cells (D23) |

### 3.3 Derived values stored as records

| Value | Why it is stored |
|---|---|
| `sis.course_result_revisions` | The official course result at that time. Transcripts and GPA must not change when assessment weights or rules change later (CMS-SIS-04/06) |
| `sis.academic_standings` | The official progression decision, with the rules version used |
| `sis.degree_audits` | The audit the award was approved on |
| `finance.account_balance_snapshots` | Closing balances of a closed period |
| `finance.settlement_lines`, `settlements.calc_sha256` | Proof that a settlement is reproducible |
| `audit.chain_entries`, `audit.seals`, `audit.anchors` | The tamper evidence itself |

### 3.4 Things that look like duplicates but are not

| Pair | Difference |
|---|---|
| `franchise.agreement_programs` vs `compliance.program_authorizations` | Commercial (this franchise may sell it) vs legal (this program may be offered in this country). Enrollment needs both (REG-02, FMS-02) |
| `admissions.catalog_entries` vs `franchise.agreement_programs` | What a franchise markets now vs what its contract allows |
| `core.memberships` vs `sis.student_tenant_links` vs `core.person_tenant_links` | Staff employment vs academic access vs personal-data visibility (a projection of the first two plus applications) |
| `core.roles` vs `sis.section_staff.roster_role` | Permission roles vs roster roles. OneRoster and LTI exports use roster roles, never `core.roles` (Moodle keeps enrolment and role apart) |
| `sis.course_offerings` vs `sis.sections` vs `sis.course_enrollments` | Course in a session vs the actual class vs the student's attempt and result holder (Ed-Fi split) |
| `credentials.achievements` vs `awards` vs `issued_credentials` | Definition vs conferral fact vs signed artefact (Open Badges 3.0) |
| `ai.agent_runs` vs `assessment.grading_evidence` | Every AI call, kept 13 months vs the permanent evidence for a grade |
| `<module>.status_history` vs `audit.events` | Business timeline vs tamper-evident security record |
| `finance.refunds` vs `finance.credit_notes` | Money going back vs reducing what is owed |
| `classroom.progress` vs analytics events | Resume position vs click history (analytics store only) |

---

## 4. Authentication and authorization design

### 4.1 Who can act ("principals")

| Principal | How it proves who it is | How its rights are given |
|---|---|---|
| **Person** (student, staff, franchise user) | Keycloak login (OIDC, Authorization Code + PKCE). MFA when the person holds any grant of a role with `requires_mfa`. Franchises can bring their own identity provider (Keycloak Organizations) | **Staff:** `core.role_grants` through a membership, scoped to a tenant and optionally an object. **Students and applicants:** self scope (`student_id = person_id`); the `student` and `applicant` roles have `scope_level = self` and apply while a student or application row exists |
| **Service** (API, worker, AI gateway, sealer) | Short-lived credentials: Keycloak client credentials or an AWS IAM role (SEC-04); its own database login role (02 D17) | A fixed permission list in code; recorded in `core.service_principals` |
| **AI agent** | Runs inside the AI gateway under its `agent_config_version` | Never a human role. Only the tools in `agent_config_tools` and the sources in `agent_config_sources`; never write access to grades, money or records (SEC-10, ADR-006) |

### 4.2 Authentication
- **Keycloak** holds passwords, MFA, login email, sessions and federation. We store only `accounts (idp_issuer, idp_subject)`.
- **Short-lived access tokens** (5 minutes); refresh tokens rotate on use; logout or "revoke all sessions" ends them (SEC-01).
- **Tokens carry identity only** (user, MFA level, session), never roles or tenants. Roles and memberships are loaded on the server and cached for at most `min(60 s, earliest valid_to)` (4.3), so a removed grant or an ended membership stops working within 60 s (TEN-04; accepted by the owner on 2026-12-17).
- Every request reads `accounts.status` from the database, never from the cache. Offboarding disables the account and ends the person's Keycloak sessions, so it takes effect on the next request (OPS-05).
- **Accounts of administrator-created staff** (Milestone 1 task 3; decision log 2026-12-19, Q3): `core.create_staff_person()` creates no account. A worker job creates the Keycloak user for that exact person id (the admin-only user attribute `ivu_person_id`, never in tokens), finds it again only by that attribute, and records the one `(idp_issuer, idp_subject)` it got as the person's account (`core.record_provisioned_account()`, which refuses a second identity). No account is ever matched or linked by email: an email Keycloak already holds stops the job (audit `core.account.provisioning_refused`). The administrator-typed email stays unverified in `person_pii`, so it can never accept an invitation, whatever Keycloak records after the person verifies it through the setup link.
- **Sign-out by an administrator** moves the account's token cut-off (`core.revoke_account_tokens()`). The API compares the cut-off with the token's last sign-in (`auth_time`, which a refresh keeps), so every token whose sign-in was before it is refused at once, refreshed or not, while a fresh sign-in works; a cut-off never moves backwards. Through the `core.account.tokens_revoked` event, a worker job ends the Keycloak sessions that started at or before the account's current cut-off (plus 5 seconds for clock skew), however late it runs (IDN-4; task 3 review B1, R2-N1). The API check uses the last sign-in (`auth_time`, renewed by a re-authentication such as a step-up) and the job uses Keycloak's session start; the last sign-in is never earlier than the session start, so the job ends more sessions than the API refuses, never fewer.
- **Self-registration** (Milestone 1 task 2): only an access token of the applicant client may create a person (`POST /v1/registrations`); the email is the token's `email` claim with `email_verified` true, never request input (IDN-3). One identity `(idp_issuer, idp_subject)` makes one person; a repeat returns it. Before an account exists only the session denylist applies (`core.is_session_denylisted()`).

### 4.3 Authorization: four layers on every request
1. **Load the caller's context.** Token → account → person → active memberships → active, unrevoked grants (with object scopes) → tenant scope array from `core.tenant_closure`. Cached in Valkey for `min(60 s, earliest valid_to)`, signed with an API-only key. Grant, membership and role-catalog changes (`core.role.access_changed`) reach OpenFGA through the outbox. The guard sends OpenFGA only the caller's grants whose current role (from the cached context) holds the route's permission, so a revoked grant, a removed permission or a retired role is refused once the context reloads, within 60 s; inheritance and object-scope changes and tenant moves follow the outbox (lag alert at 30 s) and the database wall (decision log 2026-12-19, task 13).
2. **Check the permission.** Every route declares a permission code and the object it touches. The guard asks OpenFGA, which combines role → permission (RBAC), the tenant hierarchy and object scopes (ReBAC), and time and break-glass conditions (ABAC). Deny by default; a route without a declared permission fails CI (SEC-02). Denials are audited with `outcome = 'denied'`. A request for an object outside the caller's scope returns **404, not 403**, so the response never confirms that the object exists; 403 is only for an object the caller can see but may not act on (decided on 2026-12-17).
3. **Database wall (RLS).** The transaction sets `app.tenant_ids`, `app.person_id` and, for HQ-root callers only, `app.scope_all` on the `app_api_hq` pool. `scope_all` is set only under the rules of 02 D3 (global-scope permission, an approved HQ-root grant without object scope on a role with `allows_global_scope`, never break-glass or `platform_admin`). Tenant tables filter by tenant; academic tables by `app.scope_students`; section-shared tables by `app.scope_sections`; personal data by `core.person_tenant_links` (TEN-01/02). Policies are per command, and self scope may write only the tables listed in 02 D4.
4. **Sensitive data.** Only permissions marked `is_sensitive`, only through `SECURITY DEFINER` read functions that write an audit event (D15).

### 4.4 Rules that keep RBAC safe
- **Least privilege:** small job roles; no daily "super admin". HQ emergency access is a break-glass grant: purpose-bound, at most 24 hours, two approvers other than the requester, reviewed (TEN-05). A break-glass grant never covers more than its own tenant and is never on an HQ role that inherits down, so HQ emergency access to one franchise is a break-glass grant of a franchise-level role on a temporary membership of the HQ person in that franchise tenant (decision log 2026-12-19, flagged for owner review); whether a franchise-level records role is needed is decided with the SIS module.
- **Who may act on whom:** the identity functions check the caller's permission in the database (`core.membership.manage`, `core.person.offboard`, `core.session.revoke`), and nobody may offboard or sign out a person who holds a role the caller may not remove (`role_removability`), nor end a membership that carries such a role (target protection, decision log 2026-12-19). Holders of HQ privileged roles are removed through the in-app two-person removal (`core.privileged_removal_requests`, routes `/v1/privileged-removals`, Milestone 1 task 4); the written runbook (`docs/runbooks/hq-bootstrap-grants.md`) is the fallback when the application cannot be used. A holder of `core.person.offboard` on HQ asks (the person is signed out at once; for `suspected_takeover` every grant except learner grants gives no authority while the request is pending, and for a target who is a privacy officer or security auditor only once a second approver confirms the suspension); the second person approves or refuses within 24 hours with a fresh phishing-resistant step-up. In both paths the second approver holds `privacy_officer` or `security_auditor` (in the app through a grant on the HQ tenant that is not break-glass) and is never the requester or the person removed (owner decision 2026-12-19); in the app they also hold no `core.person.offboard` on HQ and no role the catalog pairs with their approving role, and the requester must still hold `core.person.offboard` when the approval runs.
- **Object scope:** course- and exam-level roles (examiner, marker, invigilator) are granted on an offering, section, delivery or sitting, not tenant-wide.
- **Separation of duties:** *static* through `role_conflicts`, checked across overlapping scopes under a per-person advisory lock, with a trigger backstop; *object-level* (approver ≠ requester) through `sod_rules` and `CHECK` constraints.
- **Who may grant:** only roles listed in `role_grantability` for one of the granter's roles, only inside the granter's scope, never longer than `max_grant_days`; privileged roles need `approved_by`.
- **Lifecycle:** grants are revoked, never deleted. Access reviews recertify privileged grants quarterly; no decision by the due date means revocation.
- **Revocation target:** denial within 60 s of revoke or expiry (D16), tested in CI.
- **Platform administrators** run infrastructure and hold no academic or finance roles by default (SRS §1).

### 4.5 Starter role catalog (to be confirmed with HQ)

| Role | Scope level | Object scope | Example permissions | MFA |
|---|---|---|---|---|
| `student` | self | — | `classroom.session.join`, `assessment.attempt.submit`, `sis.record.read_own`; task 65 (approved by the owner on PR #61, 2026-12-21): `safeguarding.report.create`, `services.ticket.create`, `sis.letter.request`; Milestone 2 task 12: `classroom.content.read_own`, `classroom.discussion.post_own`, `ai.tutor.use_own`, `ai.adviser.use_own`, `library.resource.read`, `finance.aid.apply_own`, `quality.survey.respond_own` | No |
| `applicant` | self | — | `admissions.application.write_own`; task 65: `services.ticket.create`; task 45 (owner decision 2026-12-24): `safeguarding.report.create` (reports go to the handling franchise of the applicant's live application) | No |
| `counsellor` | franchise | — | `admissions.lead.manage`, `admissions.application.review`, `core.file.upload` and `core.file.read` (Milestone 1 task 6, owner approved 2026-12-21); task 65: `safeguarding.report.create`, `services.ticket.create`. In conflict with `admissions_officer` and `equivalence_approver`; task 12: `admissions.ai_summary.request` | Yes |
| `centre_manager` | centre | — | `franchise.room.manage`, `franchise.booking.manage`; task 65: `safeguarding.report.create`, `services.ticket.create`; task 12: `classroom.attendance.read` (own franchise's students) | Yes |
| `invigilator` | centre | exam_sitting | `assessment.session.open`, `assessment.incident.record`; task 65: `safeguarding.report.create`, `services.ticket.create` | Yes |
| `franchise_admin` | franchise | — | `core.role_grant.manage` (local roles only), `franchise.dashboard.read`, `core.membership.manage`, `core.person.offboard`, `core.session.revoke`, `core.tenant.read` (own franchise and below); task 65: `safeguarding.report.create`, `services.ticket.create`, grants and removes `support_agent`; task 22: `admissions.catalog_entry.publish` (publish and withdraw catalog entries; owner approved on PR #76); task 12: `classroom.attendance.read`, `classroom.discussion.read`, `finance.statement.read`, `finance.statement_dispute.submit`, `finance.payout_account.request`, `quality.report.read`, `quality.corrective_action.manage`, `people.staff_record.read` / `.manage` (own tenant); conflicts with `hq_finance_approver` and `settlement_approver` | Yes |
| `finance_officer` / `finance_approver` | franchise | — | `finance.invoice.issue` / `finance.refund.approve` (in conflict with each other), both `finance.ledger.read` (task 17); task 65: `finance.refund.request` and `finance.report.read` / `finance.report.read` (own franchise only, task 66); `finance_officer` also conflicts with `hq_finance_approver`, `finance_approver` with `hq_finance_officer`; task 12: both `finance.statement.read`, the approver `finance.statement_dispute.submit`; both conflict with `settlement_approver`, the approver also with `hq_finance_approver` | Yes |
| (all franchise and centre roles) | | | Task 65: every franchise- and centre-level role (`franchise_admin`, `counsellor`, `centre_manager`, `invigilator`, `finance_officer`, `finance_approver`, `support_agent`) is in conflict with the HQ case roles `safeguarding_officer`, `safeguarding_lead`, `support_specialist` and `hq_support_agent`, because a report or complaint may concern the franchise's own staff (a test keeps every new franchise role in these conflicts) | |
| `registrar` | hq | — | `sis.record.manage`, `assessment.grade.release`, `credentials.credential.issue`, `core.tenant.read`, `core.role_grant.manage` (only the roles it may grant: academic staff; owner decision 2026-12-20); task 65: `sis.letter.approve`, `sis.accommodation.read` (the only holder, task 67), grants `equivalence_approver`; task 12: also grants `course_author`, `curriculum_reviewer`, `instructor` and `ai_academic_reviewer` (appointing academic staff stays with the registrar, owner decision 2026-12-20) | Yes |
| `academic_reviewer` / `examiner` | hq | course_offering (examiner) | `curriculum.version.review`, `assessment.moderation.resolve`; task 12: the academic reviewer's grant now needs an approval (it reviews curriculum versions, like `curriculum_reviewer`) and it conflicts with `course_author`; agent approval goes to the new `ai_academic_reviewer`, not to this role | Yes |
| `marker` | hq | section | `assessment.grade.propose` | Yes |
| `academic_board` | hq | — | `curriculum.version.approve`, `credentials.award.approve`; task 12: `curriculum.release.manage`, `ai.monitoring.read`; conflicts with `course_author` | Yes |
| `privacy_officer` | hq | — | `privacy.dsr.manage`, `privacy.legal_hold.manage` (the only holder); task 65: `core.data_export.approve`, in conflict with the export requesters `hq_finance_officer` and `hq_network_admin` | Yes |
| `security_auditor` | hq | — | `audit.event.read`, `core.access_review.read` (read only); task 65: `core.offboarding.review`, `core.break_glass.review`, `core.data_export.approve` (reviews and second approvals, never the action reviewed); also in conflict with `hq_finance_officer` (export requester) | Yes |
| `platform_admin` | hq | — | Infrastructure only; no academic or finance permissions | Yes |
| `hq_staff_admin` | hq | — | `core.membership.manage`, `core.person.offboard`, `core.session.revoke`, `core.tenant.read` (every tenant by inheritance), `core.role_grant.manage` (only the roles it may grant; owner decision 2026-12-20). Grants `franchise_admin`, `counsellor`, `centre_manager`, `invigilator` and `finance_officer` (the only role that appoints franchise admins), and, alone (owner decision 2026-12-20), `due_diligence_reviewer`, `admissions_officer`, `cms_editor` and `cms_publisher`; task 65 adds `hq_finance_officer`, `support_agent` and `hq_support_agent`; removes those plus `finance_approver`, `academic_reviewer`, `examiner`, `marker` and (task 65) `equivalence_approver` (`role_removability`); appointing academic staff stays with `registrar`. In conflict with `registrar`, `security_auditor`, `examiner`, `marker`, `academic_reviewer`, `finance_approver` and (task 65) `hq_finance_approver` and `equivalence_approver`. Added 2026-12-19, approved by the owner on 2026-12-19; task 12: `people.staff_record.manage` (HQ object only); grants and removes `ai_agent_author`, `settlement_preparer`, `financial_aid_officer`, `procurement_approver`, `quality_reviewer`, removes `course_author`, `curriculum_reviewer`, `instructor`, `ai_academic_reviewer`; conflicts with `curriculum_reviewer`, `instructor`, `ai_academic_reviewer`, `settlement_approver` and `payout_officer` | Yes |
| `hq_network_admin` | hq | — | `core.tenant.create` (regions and countries, with all-tenant scope: the route is `requires_global_scope`), `core.tenant.read` (every tenant by inheritance); task 65: `core.tenant.offboard`. Allows all-tenant scope; privileged, needs approval, phishing-resistant MFA; no grantor (bootstrap runbook). In conflict with `security_auditor`, `hq_staff_admin`, `registrar`, `franchise_admin` and `finance_approver`, and (task 65) `hq_finance_approver` and `privacy_officer`. Added 2026-12-19 (task 14), approved by the owner on 2026-12-19; task 12: conflicts with `settlement_approver` | Yes |
| `franchise_director` | hq | — | `franchise.application.read`, `franchise.application.decide`, `franchise.agreement.approve`, `franchise.lifecycle.activate` / `suspend` / `reinstate` / `terminate`, `core.tenant.read`, `core.file.upload` and `core.file.read` (Milestone 1 task 6, owner approved 2026-12-21); task 65: `franchise.renewal.manage`, `franchise.exit.approve`. HQ only, inherits down, privileged, needs approval, phishing-resistant MFA and step-up; a grant needs a second approver; no grantor (bootstrap runbook). May suspend alone (reviewed afterwards); activation and termination need two people. In conflict with `franchise_admin`, `finance_approver`, `due_diligence_reviewer`, and (owner decision 2026-12-20) `security_auditor` and `hq_network_admin`, and (task 65) `hq_finance_approver`. The second approver of a grant holds an active HQ membership with a current, approved grant of an HQ privileged role, and no role in conflict with `franchise_director` (Milestone 1 task 1). Approved by the owner on 2026-12-19; permissions proposed in Milestone 1 task 1, owner approval pending on its pull request; task 12: `franchise.sales_block.set`; conflicts with `settlement_approver` | Yes |
| `due_diligence_reviewer` | hq | — | `franchise.application.read`, `franchise.due_diligence.record`, `core.file.upload` and `core.file.read` (Milestone 1 task 6, owner approved 2026-12-21). HQ only, not privileged; granted and removed by `hq_staff_admin`. Owner decision 2026-12-19; permissions proposed in task 1 | Yes |
| `admissions_officer` | hq | — | `admissions.eligibility_exception.decide`, `admissions.appeal.decide`, `admissions.duplicate_person.review`, `admissions.identity.confirm` (Milestone 1 task 26, Decisions 51; pending owner approval), `core.file.upload` and `core.file.read` (Milestone 1 task 6, owner approved 2026-12-21). HQ only, inherits down, not privileged; granted and removed by `hq_staff_admin` alone (owner decision 2026-12-20). In conflict with `counsellor` (owner decision 2026-12-20). Owner decision 2026-12-19; permissions proposed in task 1 | Yes |
| `cms_editor` / `cms_publisher` | hq | — | `cms.content.edit` / `cms.content.publish` (public website, task 33); granted and removed by `hq_staff_admin`; in conflict with each other (owner decision 2026-12-20). Owner decision 2026-12-19; permissions proposed in task 1 | Yes |
| `hq_finance_officer` | hq | — | `finance.invoice.issue`, `finance.ledger.read`, `finance.refund.request`, `finance.report.read`, `finance.report.export` on the HQ book (does not inherit down). Not privileged, no approval code; granted and removed by `hq_staff_admin`. In conflict with `hq_finance_approver`, `finance_approver`, `privacy_officer` and `security_auditor` (it requests report exports they approve). Milestone 1 task 65, approved by the owner on PR #61, 2026-12-21; task 12: `finance.royalty_rule.manage`, `finance.dispute.manage`, `finance.statement.read`, `finance.arrears.manage`, `finance.procurement.submit`; conflicts with `franchise_admin`, `finance_officer`, `procurement_approver` and `settlement_approver` | Yes |
| `hq_finance_approver` | hq | — | `finance.refund.approve` (HQ book), `finance.refund_rules.manage` (franchise refund rules, kept on the HQ tenant; each change approved by a second holder, task 54), `finance.ledger.read`, `finance.report.read`, `franchise.funding.check` (checks teach-out funding evidence on a franchise during onboarding, never as its submitter; owner decision 2026-12-23, approval `m1-21-funding-check-finance`). Inherits down (owner decision on PR #62, 2026-12-21; the catalog row also holds the fee, award, invoice and credit-note codes of task 18); privileged, needs approval; no grantor (bootstrap runbook). In conflict with `hq_finance_officer`, `finance_officer`, `hq_staff_admin`, `hq_network_admin` and `franchise_director`. Task 65, approved by the owner on PR #61, 2026-12-21; task 12: `finance.royalty_rule.approve`, `finance.payout_account.approve`, `finance.statement.read`, `finance.statement_dispute.decide`; conflicts with `franchise_admin` and `finance_approver` | Yes |
| `safeguarding_officer` / `safeguarding_lead` | hq | — | `safeguarding.case.handle` (only the cases `sensitive.case_access` gives the officer) / `safeguarding.case.assign` (writes `case_access`, never to itself, never reads cases). Inherit down; privileged, need approval; no grantor. In conflict with each other and with every franchise and centre role. Task 65, approved by the owner on PR #61, 2026-12-21 | Yes |
| `support_agent` / `hq_support_agent` | franchise / hq | — | `services.ticket.manage` (non-sensitive tickets: own franchise / routed to HQ, inherits down). Not privileged; `support_agent` granted and removed by `franchise_admin` and `hq_staff_admin`; `hq_support_agent` granted and removed by `hq_staff_admin`, its grant approved by a second person, and in conflict with every franchise and centre role. Task 65, approved by the owner on PR #61, 2026-12-21 | Yes |
| `support_specialist` | hq | — | `services.sensitive_case.handle` (only the cases `sensitive.case_access` gives it). Inherits down; privileged, needs approval; no grantor. In conflict with every franchise and centre role. Task 65, approved by the owner on PR #61, 2026-12-21 | Yes |
| `equivalence_approver` | hq | — | `admissions.equivalence.decide`. Inherits down; not privileged but needs approval; granted by `registrar`, removed by `hq_staff_admin`. In conflict with `counsellor` and `hq_staff_admin`. Task 65, approved by the owner on PR #61, 2026-12-21 | Yes |
| `course_author` / `curriculum_reviewer` | hq | — | Milestone 2 task 12: `curriculum.draft.manage`, `ai.lesson.request` / `curriculum.version.review` (in conflict: an author never reviews; the author also conflicts with `academic_reviewer` (curriculum review), `ai_academic_reviewer` (who reviews AI lessons) and `academic_board` (curriculum approval)); granted by `registrar`, removed by `hq_staff_admin`; not privileged; inherit down | Yes |
| `ai_agent_author` / `ai_governance_lead` | hq | — | Task 12: `ai.agent.manage`, `ai.agent.read` / `ai.agent.approve` (with `ai_academic_reviewer`, two people, Q-14), `ai.kill_switch.manage`, `ai.tool_call.approve`, `ai.governance.manage`, `ai.monitoring.read`; the lead is privileged; the lead and `ai_academic_reviewer` conflict with the author; the author granted and removed by `hq_staff_admin`, the lead privileged (bootstrap runbook only) | Yes |
| `settlement_preparer` / `settlement_approver` | hq | — | Task 12: `finance.settlement.prepare` / `finance.settlement.approve` (in conflict; the approver is privileged and also conflicts with `hq_finance_officer`), both `finance.settlement.read`; the preparer granted and removed by `hq_staff_admin`, the approver privileged (bootstrap runbook only, at least two holders for task 46) and in conflict with every franchise money role, `hq_staff_admin`, `hq_network_admin` and `franchise_director` | Yes |
| `financial_aid_officer` | hq | — | Task 12: `finance.aid.review` (assigned cases), `finance.aid.decide` (only cases another officer reviewed, Q-15); granted and removed by `hq_staff_admin`; never decides an application they reviewed or submitted | Yes |
| `procurement_approver` | hq | — | Task 12: `finance.procurement.read`, `finance.procurement.approve` (never one's own; in conflict with `hq_finance_officer`, who submits); granted and removed by `hq_staff_admin` | Yes |
| `quality_reviewer` | hq | — | Task 12: `quality.report.read`, `quality.survey.manage`, `quality.corrective_action.manage`, `quality.review_case.manage` (HEF-11); granted and removed by `hq_staff_admin` | Yes |
| `instructor` | hq | section | Task 12: `classroom.section.teach`, `classroom.recording.manage` (own sections), `library.resource.read`; granted on one section (object scope section, no inherit down, like `marker`) by `registrar`, removed by `hq_staff_admin`; conflicts with `hq_staff_admin` | Yes |
| `ai_academic_reviewer` | hq | — | Task 12: `ai.agent.read`, `ai.agent.approve` (one of the two Q-14 approvers, with `ai_governance_lead`), `ai.lesson.review`; a new role whose grant needs an approval from the start, granted by `registrar`, removed by `hq_staff_admin`; conflicts with `course_author`, `ai_agent_author` and `hq_staff_admin` | Yes |
| `payout_officer` | hq | — | Task 12: `finance.payout.manage` (moves money; payout reconciliation uses the task 32 codes), `finance.settlement.read`, `finance.statement.read`; privileged, its grant needs an approval, holders only through the bootstrap runbook; conflicts with every franchise money role, `hq_staff_admin`, `hq_network_admin`, `franchise_director`, `settlement_approver`, `settlement_preparer`, `hq_finance_approver` and `hq_finance_officer` (who pays out never approves, prepares or reconciles it) | Yes |

`core.data_export.download` is in the catalog but held by no role: task 52 gives it only through a time-limited grant tied to one approved export, to the recipient HQ verified (TEN-09).

---

## 5. Database performance plan for the hot paths

General rules are in 02 (D3, D4, D19, D21). These are the queries that run on almost every request or at peak.

| Hot path | Query | Index / technique |
|---|---|---|
| Every request: who is this? | `accounts` by `(idp_issuer, idp_subject)` | Unique index; then the cached context |
| Every request: grants and scope | memberships by `person_id`; grants by membership; scope from `tenant_closure` | `(person_id, valid_to)`; `(tenant_id, membership_id) WHERE revoked_at IS NULL`; `tenant_closure (ancestor_id)`; cached with outbox invalidation |
| Permission check | OpenFGA `Check`, `BatchCheck`, `ListObjects` | OpenFGA's store and cache |
| Academic RLS (every academic read) | `student_id = ANY ((SELECT array_agg(…) FROM app.scope_students …)::uuid[])` (02 D4, changed 2026-12-21 after the load test); app queries keyed by student, delivery, section or attempt id | `student_tenant_links (tenant_id, student_id) INCLUDE (valid_from, valid_to)` plus an index leading with `student_id` on every `S` table. **Phase 0 load test** done (02 D4; `apps/api/db/explain/academic-rls-load.md`) |
| Student dashboard | Course enrollments for a student this session | `UNIQUE (student_id, id)` plus `(student_id, status)` on `course_enrollments` |
| Exam autosave (peak ~133 writes/s) | Upsert `attempt_responses` | PK `(attempt_id, item_version_id)`; skip when `content_sha256` is unchanged; `fillfactor = 70`; `autovacuum_vacuum_scale_factor = 0.01` and the same for TOAST; history on change only, at most once a minute. Load-tested in k6 with 2,000 essay exams |
| Gradebook | Latest released grade per student and delivery | `current_grades` PK `(student_id, delivery_id)`; staff lists by a `(delivery_id)` index |
| Transcript | Latest released course result per course enrollment | `course_result_revisions (course_enrollment_id, revision_no DESC)` joined to releases |
| Franchise lists (leads, invoices, tickets) | Filtered, newest first | `(tenant_id, status, created_at DESC, id)` with keyset pagination |
| AI retrieval | Nearest chunks for one course and tenant | Benchmark exact search on `(tenant_id, course_version_id)` (often under 50k chunks) against HNSW with iterative scans; partial HNSW indexes per `embedding_model` if kept |
| Ledger balance | Enforced accounts: the `account_balances` row; others: sum of lines | `journal_lines (tenant_id, account_id, entry_id)`; period snapshots |
| Audit and outbox relays | Rows above the cursor and below the horizon | `(writer_xid, id)` on each outbox and on `audit.events`, scanning only recent partitions |

**How we prove it:** a k6 load test with 10,000 learners and 2,000 exams before the exam pilot (NFR-02/04); the academic RLS load test in Phase 0; `pg_stat_statements` after each load test. No index without a query that needs it.

---

## 6. Build order and known gaps

**Milestone 0 builds only:** `ref` (countries, currencies), the `app` functions (context functions, `hq_tenant_id()`, `uuidv7()`, `uuidv7_floor()`, `uuidv7_time()`), `core` (tenants, tenant_parents, tenant_closure, persons, person_pii, accounts, memberships, invitations, the role catalog loaded as `R` data (roles, permissions, role_permissions, role_grantability, role_conflicts), role_grants, service_principals, authz_sync_runs, and person_tenant_links for staff), the `core` write functions (`create_tenant`, `reparent_tenant`, `set_tenant_status`, `invite_member`, `accept_invitation`, `create_staff_person`, `apply_person_link`, the role-grant guard) with their `fn_*` owner roles, `audit` (including `detail_schemas`), and `core.outbox` / `outbox_relay_state` / `idempotency_keys` / `status_history`. Every other table is built by the module task that needs it, following this document.

**Known gaps** (SRS areas without tables yet; each is designed in its module task, following the rules in 02):

| Requirement | Missing structure | Expected milestone |
|---|---|---|
| CMS-FIN-04 financial aid with restricted documents | `finance.aid_applications`, `aid_case_assignments` (RLS by assignment; evidence in `sensitive.aid_evidence`, decision log 2026-12-20) | Phase 2 (finance) |
| CMS-FIN-05 staff records, workload, procurement | `core.staff_profiles`, `finance.purchase_requests` (approver ≠ requester) | Phase 2 (finance) |
| CMS-SVC-01/04, HEF-05/06 referrals, research, ethics | `services.referrals`, `research_projects`, `ethics_approvals` | Milestone 1 task 55 (counselling referrals, CMS-SVC-02); Phase 2 (adviser referrals, CMS-SVC-01); Phase 5 (research) |
| HEF-07, HEF-13, HEF-15 placements, exchange, regulatory submissions | `sis.placements`, `sis.exchange_agreements`, `compliance.regulatory_submissions` | HEF-13 Phase 3; HEF-15 Phase 4; HEF-07 Phase 5; each before any program or territory it applies to is activated (SRS §29, M1 Q-30) |
| LMS-CLASS-03/04 bookmarks, notes, groups, study rooms | `classroom.bookmarks`, `notes`, `groups`, `group_members` | LMS classroom |
| LMS-LAB-01..04 lab environments and contribution evidence | `lab.environments` (pinned image digest), `lab.sessions`, `assessment.contribution_evidence` | Labs |
| OPS-10 brand assets and public claims | `franchise.marketing_claims`, `brand_assets` | Phase 4 |
| FMS-10 renewal remediation and exit cases (ExitPlan, SRS §27) | `franchise.remediation_items` (built in task 50, with `renewal_cases`, `remediation_evidence`, `renewal_reminders`, `renewal_notices`, §2.4), `franchise.exit_cases` | Milestone 1 tasks 50, 51 |
| TEN-09 offboarding checklist with independent review; offboarding export | `core.tenant_offboardings`, `core.offboarding_checklist_items` (reviewer ≠ preparer); `core.data_exports` gains `recipient_person_id`, `contains_student_personal_data`, `lawful_basis`, `lawful_basis_ref` and `CHECK (NOT contains_student_personal_data OR (lawful_basis IS NOT NULL AND lawful_basis_ref IS NOT NULL))` | Milestone 1 task 52 |
| REG-06 refund rules per franchise; CMS-FIN-03 refunds | `finance.refund_rule_versions`, `finance.refunds`, `finance.reconciliation_refund_matches` (03 §2.11) | Built in Milestone 1 task 54 |
| OPS-09 safeguarding officer and named alternate | `services.safeguarding_designations` (officer, alternate, latest row current) | Milestone 1 task 45 |
| CMS-ADM-06, HEF-02 equivalence and transfer credit | `curriculum.credit_framework_versions`, `curriculum.equivalence_mappings` (R), `admissions.credit_transfer_requests`, `credit_transfer_decisions` (Milestone 1 task 56, built); `sis.external_credits` | Task 29 (course enrollment copies approved credit; `sis.students` exists since task 28) |
| CMS-SIS-06 enrolment letter issue records with verification reference | `sis.issued_letters` (`verification_ref` stored as a hash) | Milestone 1 task 58 |
| OPS-11, HEF-11 surveys and quality reviews | `services.surveys`, `compliance.quality_review_cases` | Phase 2 (OPS-11 and HEF-11 quality dashboards, SRS §27); outcome comparisons fill as Phase 3 data arrive |

---

## 7. Decisions and open points

Decided items say so, with the date. The others are still open; the recommendation is what the model assumes until the owner decides.

| # | Question | Decision or recommendation |
|---|---|---|
| DM-1 | Two active programs for one student at once (a degree plus a microcredential)? | Yes. The model already supports it |
| DM-2 | Do franchises set local tuition (FINF-02), or only HQ? | Both: `fee_schedules.tenant_id` = HQ for the default, the franchise for local prices (HQ approval still required) |
| DM-3 | Territories: GeoJSON now, PostGIS later? | **Replaced by DB-19:** an admin-area tree with closure; PostGIS only for address queries |
| DM-4 | Guardian relationships for minors (REG-04) | **Resolved:** `core.guardianships` and guardian consent events are in the model |
| DM-5 | Confirm the starter role catalog (4.5) with HQ, the registrar and finance | Use it as the seed in M0 task 12 |
| DM-6 | After a transfer, may the old franchise still read the academic records it delivered? | **Decided on 2026-12-17:** no academic access after the link closes; its own finance records stay in its book |
| DM-7 | How long are exam answers kept as working rows after the appeal window? | **Decided on 2026-12-17:** appeal window + 30 days, then drop the month partition; the submission package in S3 is the permanent copy |
| DM-8 | Is a revocation delay of up to 60 s acceptable for personal-data visibility after a transfer? | Yes for names and contacts; academic access ends immediately because it reads the source table |
| DM-9 | Which revenue standard applies per legal entity (IFRS 15 or local GAAP), and which statutory retention periods apply per country? | Confirm with a local accountant before the finance module; the model supports both |
| DM-10 | What is the default royalty basis? | **Decided on 2026-12-17, clarified the same day:** net cash received = tuition collected minus refunds and lost chargebacks; taxes collected are excluded. `royalty_rules.basis` defaults to `net_receipts`; an agreement may override it (2.11, 02 D6) |
| DM-11 | How does audit work when a module has its own cluster? | **Decided on 2026-12-17:** one `audit` schema and sealer per database cluster, one stream per tenant per cluster; `INSERT INTO audit.events` is the one cross-schema write allowed in a business transaction (2.17, 02 D9, D12) |
| DM-12 | Is the role catalog per cell or global? | **Decided on 2026-12-17:** `core.roles`, `permissions`, `role_permissions`, `role_grantability`, `role_conflicts` (and `sod_rules`) are HQ-defined reference data, authored in the control plane and synced to cells as kind `R` by `app_refdata_sync`; `core.role_grants` stays per cell (`T`) (2.2, 02 D16, D23) |
