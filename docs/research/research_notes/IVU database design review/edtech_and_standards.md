# How education platforms and education data standards model their databases, compared with IVU's design

Scope: this reviews IVU's `docs/architecture/02-database-design.md` (D1–D18) and `docs/architecture/03-data-model.md` (logical model) against:
- how real platforms store and scale their data (Canvas, Moodle, Open edX);
- 1EdTech standards (OneRoster 1.2, LTI AGS, Open Badges 3.0 / CLR 2.0);
- Ed-Fi, CEDS and PESC;
- SIS concepts from Banner and Workday Student.

Research date: 2026-12-17. **Sources older than 2023 are labelled [pre-2023].** Where a page's date could not be seen, it is labelled [date not verified].

---

## 1. How Canvas, Moodle and Open edX model and scale their databases, and what they learned

### Takeaway
- **Canvas** scales by sharding PostgreSQL by root account (Switchman). A user who belongs to several root accounts becomes a "cross-shard user" with replica records on other shards, and that has been a steady source of bugs and confusing IDs.
- **Moodle** and **Open edX** show the other risk: per-student state tables and grade history tables become the biggest tables in the system. Open edX had to move its history table to a separate database.
- **The good news for IVU:** IVU's student-keyed academic data, UUIDv7 IDs and partitioned history already avoid the worst of these problems.
- **What IVU is missing:** a stored, maintained course total. Both Moodle and Canvas keep one; IVU only has views over grade revisions. IVU also lacks Moodle's split between enrolment and role, applied at course level.

### Cited Findings

**Canvas (Instructure), Switchman sharding**
- **Global IDs.** Switchman builds a global ID as shard ID × 10¹³ + local ID. For example, local ID 1 on shard 1 is global ID 10000000000001. The shard can be computed from the ID by arithmetic, and IDs below 10¹³ belong to the current shard. A short form `shard~id` (for example `1~1`) also exists. — [Switchman README](https://github.com/instructure/switchman) [date not verified; current README requires Ruby 3.2+/Rails 7.1+, so it is recent]
- **Cross-shard references.** A foreign key can point to a row on another shard by using its global ID. Associations take the shard of the owning record. "All foreign (and primary!) keys in the database should be 64-bit integers." — [Switchman README](https://github.com/instructure/switchman)
- **Caveats.** A query built on one shard and run on another becomes a cross-shard query, and it fails if the shards are on different servers. Raw-SQL subqueries are refused; Switchman requires `arel.exists`. It recommends a deliberately bogus `schema_search_path`, so code cannot silently rely on the search path. — [Switchman README](https://github.com/instructure/switchman)
- **Vertical sharding.** Model groups can live on different shards at once. "Unsharded" models always stay on the default shard. — [Switchman README](https://github.com/instructure/switchman)
- **Cross-shard users.** A user whose home is one root account can have a *replica* in another root account. In Canvas Data 2 that replica shows up with a global ID, while home users show a local ID. This confuses customers who join exports. — [Canvas Community: CD2 user_id representation](https://community.canvaslms.com/t5/Known-Issues/CD2-Usage-and-representation-of-user-id/ta-p/580194) [date not verified]; [Canvas Community: shards in CD2](https://community.canvaslms.com/t5/Data-and-Analytics-Group/Please-explain-how-to-use-quot-shards-quot-in-CD2-to-identify/m-p/571324) [date not verified]
- **Recurring bugs.** Cross-shard behaviour keeps producing defects:
  - an open issue: changes by cross-shard admins do not appear in the course activity log — [Canvas Known Issue](https://community.canvaslms.com/t5/Known-Issues/OPEN-when-cross-shard-admins-make-changes-to-a-course-no/ta-p/635972) [date not verified];
  - iOS: broken images for cross-shard users — [Canvas Known Issue](https://community.canvaslms.com/t5/Known-Issues/iOS-Student-Teacher-Images-broken-for-cross-shard-users/ta-p/654231) [date not verified];
  - iOS: cross-shard assignments do not load from the modules page — [Canvas Known Issue](https://community.canvaslms.com/t5/Known-Issues/OPEN-iOS-Student-Cross-shard-assignments-don-t-load-from-modules/ta-p/635022) [date not verified].
- **Live events.** Canvas live events prefix IDs with the shard, which confused integrators. — [Canvas Community thread](https://community.canvaslms.com/t5/Developers-Group/Why-does-the-grade-change-live-event-prefix-all-the-ids-in-the/m-p/457274) [likely pre-2023, date not verified]
- **Duplicate users in Journey.** Instructure's own Journey product mirrors Canvas users per root account. The same person signing into two root accounts becomes two Journey users. — [Instructure Journey docs](https://developerdocs.instructure.com/services/journey/api/canvas_integration) [date not verified]
- **No official write-up.** I found no official Instructure engineering article on lessons learned from sharding. The community threads and the gem README are the best available sources.

**Moodle: enrolment, roles and contexts (RBAC)**
- **Contexts.** Contexts form a tree: System → User; System → Course category → Course → Module (activity) → Block. Roles are defined at System level as sets of capabilities. A role is *assigned in a context*, and it can be *overridden* in contexts lower in the tree. Capabilities are named `plugintype/pluginname:capability` and carry a `riskbitmask`, a `captype` (read or write) and archetype defaults. — [Moodle Developer Resources: Access API](https://moodledev.io/docs/apis/subsystems/access) [current docs]
- **Enrolment is not a role.** The data lives in two tables:
  - `enrol` holds *enrolment instances*: each course enables one or more enrolment-method instances (manual, self, cohort sync and so on), each with its own status;
  - `user_enrolments` links a user to an instance, with `status`, `timestart` and `timeend`.
  A user is actively enrolled only when all of these hold: the record exists, it has started, it is not past `timeend`, its status is active, the instance is active and the plugin is enabled. "Enrolments and role assignments are separate concepts": a user can be enrolled with no role, or hold a course role without being enrolled. — [Moodle Developer Resources: Enrolment plugins](https://moodledev.io/docs/apis/plugintypes/enrol)

**Moodle gradebook** [pre-2023: wiki page last edited 14 July 2021]
- **`grade_items`.** One row per gradebook column. `itemtype` is mod, manual, course or category. Other columns include `gradetype`, `grademax`/`grademin`, `scaleid`, `outcomeid`, `gradepass`, `calculation`, `multfactor`/`plusfactor`, `aggregationcoef`, `hidden`, `locked`/`locktime` and `needsupdate`. — [Moodle Dev wiki: Grades](https://docs.moodle.org/dev/Grades)
- **`grade_categories`.** A tree (`parent`, `depth`, `path`) with aggregation settings (`aggregation`, `droplow`, `keephigh`, `aggregateonlygraded`). **Each category has its own grade item that stores its aggregate. Each course has exactly one course grade item.** — [Moodle Dev wiki: Grades](https://docs.moodle.org/dev/Grades)
- **`grade_grades`.** `rawgrade` is the value as the activity submitted it, with `rawgrademax`/`rawgrademin`/`rawscaleid` frozen at that time. `finalgrade` is a **cache that gets rebuilt** when raw values or the item change. `overridden`, `excluded` and `locked` are timestamps, where 0 means false. — [Moodle Dev wiki: Grades](https://docs.moodle.org/dev/Grades)
- **`grade_letters`.** Maps letters to lower boundaries *per context*, so letters can differ by course or category. — [Moodle Dev wiki: Grades](https://docs.moodle.org/dev/Grades)
- **History tables.** `grade_grades_history`, `grade_items_history`, `grade_categories_history` and `grade_outcomes_history` each mirror their main table, plus `action`, `oldid`, `source` and `loggeduser`. — [Moodle Dev wiki: Grades](https://docs.moodle.org/dev/Grades)
- **History cost.**
  - Moodle docs say disabling grade history "may speed up the server a little and conserve space", and that history can be kept for a set period only. — [Moodle Docs 2.9: Grade history](https://docs.moodle.org/29/en/Grade_history) [pre-2023]
  - An admin forum thread reports that the cleanup ran a timestamp DELETE every 15 minutes and became slow as the table grew. Tim Hunt (Moodle core developer) said daily would be enough. — [moodle.org forum d=138337](https://moodle.org/mod/forum/discuss.php?d=138337) [pre-2023, Moodle 1.9 era]
  - Reducing log retention did not shrink grade history, which has its own setting. — [moodle.org forum d=427058](https://moodle.org/mod/forum/discuss.php?d=427058) [date not verified]

**Open edX: student state and history**
- **`courseware_studentmodule`.** This table holds the current state of every student in every stateful content block across all courses. On edx.org it is "several terabytes". (Page published 15 Nov 2023.)
  - Its string-typed indexed IDs (`module_id`, `module_type`) inflate size and slow indexes.
  - It delayed edx.org's MySQL 8 upgrade by "a month and counting". Simple schema changes can take hours or days, even on an idle replica.
  - Proposed fixes: replace varchar keys with integer foreign keys to entity tables, and partition the table by module type. A commenter suggested hash partitioning by user ID. — [Open edX wiki: courseware_studentmodule Table Refactoring](https://openedx.atlassian.net/wiki/spaces/AC/pages/3927375918/courseware+studentmodule+Table+Refactoring)
- **The history table.** `courseware_studentmodulehistory` is "typically the largest table in the database", up to twice the size of `courseware_studentmodule`. Its signed int ID caps it at about 2.1 billion rows.
  - Open edX moved new history writes to `StudentModuleHistoryExtended` in a **separate database** (`edxapp_csmh`).
  - During migration, reads came from both the old and new tables while writes went only to the new one. — [Open edX docs: CSMHE overview](https://docs.openedx.org/en/latest/community/release_notes/CSMHE/CSMHE_overview.html); [migration options](https://docs.openedx.org/en/latest/community/release_notes/CSMHE/migration_options.html) [change dates from the Eucalyptus release, pre-2023; docs are maintained in current releases]
- **Operational fallout.** Operators hit "table doesn't exist" errors when the extra database was not created. Tutor disabled the feature flag from Juniper onward. — [Open edX discuss: edxapp_csmh](https://discuss.openedx.org/t/new-edxapp-csmh-mysql-database-in-juniper/2127) [pre-2023]

### Inferences

**What IVU already does right:**
- **UUIDv7 vs Canvas global IDs.** Canvas's integer global IDs let any service find the shard by arithmetic, with no lookup. IVU's UUIDv7 carries no cell or shard, so routing needs the global student index (D18). That is fine at cell granularity, but the lookup is then a hard dependency on every cross-cell call. Make sure it is cached and highly available, or reserve a cell discriminator in the readable student number (it already has a region prefix, `PK-LHR-…`).
- **Student-keyed academic data.** Canvas's biggest pain is a person with replicas on several shards. IVU's D2 choice avoids this: academic data is HQ-owned and keyed by `student_id`, with `delivering_tenant_id` as a scope column, so a transfer never copies records. Keep it.
- **Hidden cost of two shard keys.** IVU has `tenant_id` for operational data and `student_id` for academic data. If step 6 (sharding) ever happens, franchise screens such as "all students of franchise X in offering Y" will scatter across student shards. Canvas avoided this by co-locating everything for a root account. **Write this down as a known cost** in DB-7, so nobody later assumes sharding is free.
- **History tables.**
  - IVU's `autosave_history` (partitioned, short retention) already applies the Open edX lesson.
  - **Missing:** `classroom.progress` (student × content asset) and `attempt_responses` are IVU's version of `courseware_studentmodule`, and neither is partitioned. At 200k students × hundreds of assets, `progress` reaches tens to hundreds of millions of rows. Plan **hash partitioning by `student_id`** now, as the Open edX commenter suggested. Use uuid foreign keys, never varchar natural keys, on these hot tables.
- **Stored course totals.**
  - Moodle stores a course-total grade item and caches `finalgrade` with a `needsupdate` flag. IVU says "current grade … computed from … the latest released grade revision. Views make them easy to read" (03 §3.1).
  - With about 40M revisions a year, gradebook screens (one class × all items × all students) and transcripts will be expensive as pure views.
  - **Recommend a projected `assessment.current_grades` / `sis.course_results` table**, maintained in the same transaction as each grade release, and listed in 03 §3.2 as a deliberate copy. This is the Moodle `finalgrade` pattern without Moodle's mutable history.
- **Roles scoped to a course or class.** Moodle separates *enrolment* (`user_enrolments`) from *role in a context* (`role_assignments` at course or module level). IVU's `role_grants` are scoped **only to a tenant**. IVU cannot express "examiner for course X only", "human tutor for section Y" or "invigilator for this exam sitting" without a tenant-wide grant, which breaks least privilege. Either add an optional resource scope to `role_grants` (`scope_type`, `scope_id`), or add explicit teaching and assessment assignment tables (see §4).

### Gaps
- No official Instructure engineering article or talk on Canvas sharding lessons was found. Findings rely on the Switchman README and community threads.
- I did not verify Canvas's internal tables for grade caching (for example, a stored course score). I did not cite it, so the claim that Canvas stores totals rests on Moodle evidence only.
- I did not verify the Open edX persistent grade tables (course and subsection grade caches). They are likely relevant but uncited.
- I found no hard numbers for Moodle `grade_grades_history` size in production.

---

## 2. What education data standards define that IVU lacks or models differently

### Takeaway
- **Every standard reviewed splits course, offering and section/class** (Ed-Fi, OneRoster, Workday). Every one has typed and hierarchical academic sessions.
- **Grades are always *scheme-bound* results with credits attempted and earned**, a credit type and an attempt result. A transcript is *structured data*: a course-level result per session plus a cumulative record.
- **IVU has**:
  - a flat `academic_terms`;
  - no section/class layer;
  - no non-student class roles;
  - no grade scheme;
  - no course-level result;
  - only a signed PDF for transcripts.
- **These are the biggest interoperability gaps** for OneRoster, LTI AGS, Open Badges 3.0 / CLR and PESC.

### Cited Findings

**1EdTech OneRoster 1.2 (Rostering)** [the spec is v1.2; its publication date was not visible on the fetched page]
- **Core classes.**
  - `orgs`;
  - `academicSessions` ("terms and grading periods are types of academicSession"), with `startDate`, `endDate`, `type`, `parent`, `children` and `schoolYear`;
  - `courses`: assigned to one org, with `courseCode`;
  - `classes`: the "scheduled teaching of a course", each delivered in one academicSession, with `classCode`, `classType`, `location`, `course`, `school`, `terms` and `periods`;
  - `enrollments`: user, class, school, `role`, `primary`, `beginDate`, `endDate`;
  - `users`. — [OneRoster 1.2 Rostering Info Model](https://www.imsglobal.org/sites/default/files/spec/oneroster/v1p2/rostering-informationmodel/OneRosterv1p2RosteringService_InfoModelv1p0.html)
- **Exact enumerations.** — [same source](https://www.imsglobal.org/sites/default/files/spec/oneroster/v1p2/rostering-informationmodel/OneRosterv1p2RosteringService_InfoModelv1p0.html)
  - SessionTypeEnum: `gradingPeriod`, `schoolYear`, `semester`, `term`.
  - ClassTypeEnum: `homeroom`, `scheduled`.
  - Enrollment role: `administrator`, `proctor`, `student`, `teacher`.
  - User RoleEnum: `aide`, `counselor`, `districtAdministrator`, `guardian`, `parent`, `principal`, `proctor`, `relative`, `siteAdministrator`, `student`, `systemAdministrator`, `teacher`.
  - RoleTypeEnum: `primary`, `secondary`.
  - OrgTypeEnum: `department`, `district`, `local`, `national`, `school`, `state`.
  - BaseStatusEnum: `active`, `tobedeleted`.
- **Every entity extends Base.** Base holds `sourcedId`, `status`, `dateLastModified` and `metadata` (extensions). — [same source](https://www.imsglobal.org/sites/default/files/spec/oneroster/v1p2/rostering-informationmodel/OneRosterv1p2RosteringService_InfoModelv1p0.html)
- **Users in 1.2.** Users carry `userMasterIdentifier` and `userIds` (a list of {type, identifier}). They carry `roles` (each with `roleType`, `role`, `org`, `beginDate` and `endDate`, scoped to a single org), plus `primaryOrg`, `agents` (for example guardians) and preferred names and pronouns. Version 1.2 made several enums extensible. — [same source](https://www.imsglobal.org/sites/default/files/spec/oneroster/v1p2/rostering-informationmodel/OneRosterv1p2RosteringService_InfoModelv1p0.html)
- **Gradebook service.** OneRoster's gradebook model is Results, LineItems, Categories and ScoreScales, in a separate service. — [same source](https://www.imsglobal.org/sites/default/files/spec/oneroster/v1p2/rostering-informationmodel/OneRosterv1p2RosteringService_InfoModelv1p0.html)

**1EdTech LTI Assignment and Grade Services 2.0** [pre-2023: final release 16 April 2019]
- **Line items.** A tool creates line items with `scoreMaximum`, `label`, `resourceId`, `tag`, `startDateTime`, `endDateTime` and an optional `resourceLinkId`. The platform must not modify `resourceId` and `tag`. There is a `gradesReleased` flag.
- **Scores and results.** Scores carry `userId`, `scoreGiven`, `scoreMaximum`, `timestamp`, `comment`, `activityProgress` (for example `Completed`) and `gradingProgress` (for example `PendingManual`). — [LTI AGS 2.0](https://www.imsglobal.org/spec/lti-ags/v2p0)

**Ed-Fi Data Standard** (mostly K-12, but its structure is used widely)
- **Course offering vs section.** A course offering is a school's planned teaching of a course in a session; the set of offerings is that session's catalog. A section is "the actual delivery of a course offering … to one or more students for a given period of time". One offering can have many sections. — [Ed-Fi Teaching and Learning domain (v5)](https://docs.ed-fi.org/reference/data-exchange/data-standard/5/model-reference/teaching-and-learning-domain/entities-references-and-descriptors)
- **"Section Redux" draft.** A V5 draft proposal says newer instructional models may need "a student's attempt at a course offering during a session" modelled *separately from* the section, because Ed-Fi ties them tightly together today. This is a draft, not a standard. — [Ed-Fi Teaching & Learning best practices](https://docs.ed-fi.org/reference/data-exchange/data-standard/model-reference/teaching-and-learning-domain/best-practices)
- **Student Academic Record domain (Data Standard v6).**
  - `StudentAcademicRecord` is the cumulative record per student. `CourseTranscript` is the final record of course performance at the end of a term. Other entities: `Grade` (per grading period), `GradebookEntry` and `StudentGradebookEntry`.
  - Descriptors include: `CreditType`, `CourseAttemptResult`, `MethodCreditEarned`, `CreditCategory`, `CourseRepeatCode`, `GradeType`, `GradePointAverageType`, `DiplomaType`/`DiplomaLevel`, `AcademicHonorCategory`, `SubmissionStatus` and `AssignmentLateStatus`. — [Ed-Fi Student Academic Record domain](https://docs.ed-fi.org/reference/data-exchange/data-standard/model-reference/student-academic-record-domain/entities-references-and-descriptors)
- **Vendor note on sessions.** A vendor implementer notes that several term schedules cannot be used with Ed-Fi because of natural-key conflicts on Session. This is a warning against natural keys built from term names. — [Infinite Campus KB: Ed-Fi Course Offerings](https://kb.infinitecampus.com/help/indiana-ed-fi-data-v2431-course-offerings) [date not verified]

**CEDS (postsecondary)**
- CEDS defines a *PS Section* as "a postsecondary instructional course in a particular field of study that typically involves a prescribed number of instruction periods or meetings for enrolled students". It defines a *PS Student* as a prospect, applicant, admitted student, enrolled student or alum. That is one person with lifecycle roles, which matches IVU's person-plus-roles design. — [CEDS Domain Entities](https://ceds.ed.gov/dataModelEntities.aspx)

**PESC College Transcript**
- PESC publishes the College Transcript standard (the page cites v1.8) for postsecondary institutions to send current and historical academic records. — [PESC College Transcript](https://www.pesc.org/college-transcript.html) [date not verified]
- Its code lists include **CourseCreditBasis**, which says how credit was earned (regular, transfer, military and others), and **CourseGradeScaleCode**, used on each course record. — [Jenzabar: Course Credit Basis Code](https://jenzabarhelp.jenzabar.com/ews/help/j1desktop/test/mergedprojects/RE/Course_Credit_Basis_Code.htm); [OCAS grade scale codes](https://developer.ocas.ca/transcripts/docs/postsecondary/documents/reference/gradescalecodes) [dates not verified]
- In implementations, transcripts nest `AcademicSession` → `Course` (course code, title, credit, grade) and carry an `AcademicAward` (level, date, title). — [Alberta PESC transcript spec](https://extranet.education.alberta.ca/pasidevnet/Docs/Business/transcript_pesc_xml_specification.html) [date not verified; K-12 profile]

**Open Badges 3.0 / CLR 2.0** (fields from the official OB 3.0 JSON schema)
- **`Achievement`** (the definition) has: `achievementType`, `creditsAvailable`, `criteria`, `resultDescription`, `alignment`, `fieldOfStudy`, `specialization`, `humanCode`, `version`, `related`, `otherIdentifier`, `inLanguage` and `creator`.
- **`AchievementSubject`** (the learner's claim) has: `creditsEarned`, `term`, `activityStartDate`, `activityEndDate`, `licenseNumber`, `role`, `result`, `source` and `identifier`.
- **`ResultDescription`** has `allowedValue`, `requiredValue`, `requiredLevel`, `rubricCriterionLevel`, `valueMin`/`valueMax` and `resultType`. **`Result`** has `value`, `achievedLevel`, `status` and `resultDescription`. — [OB 3.0 AchievementCredential JSON schema](https://purl.imsglobal.org/spec/ob/v3p0/schema/json/ob_v3p0_achievementcredential_schema.json)
- **achievementType values** include: `Course`, `BachelorDegree`, `MasterDegree`, `Degree`, `Diploma`, `Certificate`, `MicroCredential`, `Competency`, `Assessment`, `Assignment` and `LearningProgram`, among others. Extensions use `ext:`.
- **resultType values:** `GradePointAverage`, `LetterGrade`, `Percent`, `PerformanceLevel`, `PredictedScore`, `RawScore`, `Result`, `RubricCriterion`, `RubricCriterionLevel`, `RubricScore`, `ScaledScore` and `Status`. — [same schema](https://purl.imsglobal.org/spec/ob/v3p0/schema/json/ob_v3p0_achievementcredential_schema.json)
- **OpenBadgeCredential** asserts that a subject met an `Achievement` (formerly BadgeClass). **CLR** bundles many achievement credentials, possibly from several issuers, with associations between them. Both build on the W3C Verifiable Credentials Data Model v2.0. — [OB 3.0 Implementation Guide](https://www.imsglobal.org/spec/ob/v3p0/impl); [CLR 2.0](https://imsglobal.org/spec/clr/v2p0)

### Inferences — where IVU's model differs (be critical)

1. **There are no sections or classes.**
   - IVU's `course_offerings` equals an Ed-Fi CourseOffering: course × term. But OneRoster `class`, LTI `context`, Ed-Fi `Section` and Workday `Course Section` all sit one level lower.
   - Even with "central AI faculty", IVU will need classes for:
     - human tutors or markers;
     - franchise cohorts (the "support centre" franchise type);
     - language of instruction;
     - live-session capacity and timezone;
     - exam sittings at centres.
   - Forum, session and learner-memory scoping is also per class in practice.
   - **Recommendation:**
     - add `sis.sections` (OneRoster `class`) under `course_offerings`;
     - keep `course_enrollments` as the student's *attempt at the offering*, which carries the result, as Ed-Fi's "Section Redux" draft suggests;
     - add effective-dated `section_memberships`, so a student can change section without a new attempt.
2. **Academic sessions are flat and untyped.**
   - `academic_terms(name, starts_on, ends_on, calendar_code)` has no type, no parent and no calendar table.
   - OneRoster needs `type ∈ {schoolYear, semester, term, gradingPeriod}` with parent/children. Banner has "part of term" and Workday has "academic period type".
   - An online university with rolling intakes and 8-week modules inside a 16-week term needs this hierarchy.
   - **Recommendation:**
     - `sis.academic_calendars` (per program level or country);
     - `sis.academic_sessions(calendar_id, parent_id, session_type, code, starts_on, ends_on)`;
     - `sis.session_dates(session_id, kind, at)` for academic calendar events: registration open/close, add/drop, census, withdraw-with-W, last withdrawal, grade submission due, grade release, conferral.
   - **Use a UUID key, not a name**, to avoid the Ed-Fi natural-key trap.
3. **Class roles exist only for students.**
   - OneRoster enrollments carry `role ∈ {student, teacher, proctor, administrator}` with `primary`. LTI and NRPS will ask for a class's teachers and proctors.
   - IVU has no table linking a person to an offering or section as teacher, marker, moderator or proctor. `role_grants` are tenant-wide.
   - **Recommendation:** add `sis.section_staff(section_id, person_id, role, is_primary, valid_from, valid_to)`.
   - Also record the **instructor of record** (a human), because accreditation will ask who is academically accountable when the "faculty" is an AI agent.
4. **No grade schemes or scales.**
   - The standards and Moodle all model the scale separately: Moodle `scale`/`grade_letters` per context, OneRoster `ScoreScales`, PESC `CourseGradeScaleCode`, OB 3.0 `ResultDescription.allowedValue` and `resultType`.
   - IVU stores only `score_x100` and `max_score_x100`, plus `academic_standings.gpa_x100`, with **no defined mapping from score → letter → grade points**.
   - **Recommendation:** add versioned `grade_schemes` / `grade_scheme_versions` / `grade_scheme_bands`:
     - band columns: `min_percent_bp`, `code` (A, B+, P, F, I, W), `grade_points_x100`, `is_passing`, `counts_in_gpa`, `counts_as_attempted`;
     - link the scheme to `program_versions` (default) and `course_versions` (override);
     - store the scheme version used on each course result.
5. **No course-level result.** This is the most serious gap.
   - `grade_revisions` are per *attempt* (one assessment). Nothing records the final course result: letter grade, grade points, credits attempted and earned, pass/fail, withdrawal, incomplete.
   - That record is Ed-Fi `CourseTranscript`, the PESC `Course` row, OB `AchievementSubject.creditsEarned` + `result`, and the Moodle course grade item.
   - Today a transcript and GPA would be recomputed from weighted assessments every time, and would change silently whenever `assessments.weight_bp` changes.
   - **Recommendation:** add append-only `sis.course_result_revisions`, with the same revision and release pattern as `grade_revisions`, holding:
     - `course_enrollment_id`, `grade_scheme_version_id`, `percent_bp`, `grade_code`, `grade_points_x100`;
     - `credits_attempted_x100`, `credits_earned_x100`, `quality_points_x100`;
     - `attempt_result` (pass / fail / withdrawn / incomplete / audit / exempt);
     - `credit_basis` (regular / transfer / recognition_of_prior_learning / exemption);
     - `repeat_code` (counted / replaced / not_counted);
     - `source` (computed / override / appeal), `released_at`.
6. **Credits are integers with no type.**
   - `course_versions.credits int` and `program_versions.total_credits int` cannot hold 7.5 ECTS or 1.5 US semester hours.
   - `credit_framework` sits on the program only, while a course can be reused across programs that use different frameworks.
   - **Recommendation:**
     - `credits_x100` plus `credit_type` (Ed-Fi `CreditType`: ects / us_semester_hour / uk_cats / local) on `course_versions`;
     - a `credit_conversions` reference table for transfers;
     - `creditsAvailable` maps to OB 3.0.
7. **Transcripts are files, not data.**
   - `credentials.credentials(kind=transcript, signed_file_id)` keeps only a signed artefact. PESC, CLR 2.0 and Groningen/EMREX exchanges need the structured record.
   - **Recommendation:** split the credentials module into:
     - `achievements`: the *definitions*, matching OB `Achievement` — `achievement_type`, `credits_available_x100`, `criteria`, `field_of_study`, `version`, `result_descriptions jsonb`, and alignment to `curriculum.outcomes`; one per course version, program version or micro-credential;
     - `awards`: the *conferral fact* — degree, classification or honours, conferral date, final GPA, award authority decision. **Doc 02 lists `credentials.awards`, but doc 03 has no such table. This is an inconsistency to fix**;
     - `issued_credentials`: the signed VC — `achievement_id`, `subject` reference, `credential_status` list index, issuer key ID, signed JSON in S3.
   - The transcript is then *generated* from `course_result_revisions` + `academic_standings` + `awards`.
8. **No external identifiers or sync fields.**
   - OneRoster requires a stable `sourcedId`, `status ∈ {active, tobedeleted}` and `dateLastModified` on every entity, and a `userIds` list.
   - IVU has UUIDs (usable as `sourcedId`) and `updated_at`. But it has **no deletion tombstone** (D7 bans soft deletes) and **no person-identifier table**.
   - **Recommendation:**
     - `core.person_identifiers(person_id, scheme, value_hash or encrypted value, issuer, valid_from)`, for national ID, passport, LTI `sub` per platform, OneRoster `userMasterIdentifier`, ORCID and European Student Identifier;
     - a delta feed from the outbox, which emits `tobedeleted` when an entity reaches a terminal status.
9. **No LTI or interop tables.**
   - The SRS requires LTI 1.3 and AGS, but the model has nothing for them:
     - platform or tool registrations (issuer, client_id, deployment_id, JWKS URL);
     - resource links;
     - the context → section mapping;
     - AGS line items (`resourceId`, `tag`, `scoreMaximum`, `gradesReleased`).
   - **Most important:** `grade_revisions` requires an `attempt_id` from IVU's own `assessment_deliveries`, so **a score from an external LTI tool has nowhere to land**.
   - **Recommendation:** add an `integrations` module (`lti_registrations`, `lti_deployments`, `lti_resource_links`, `lti_line_items`). Map each AGS line item to an `assessment_delivery` of kind `external_tool`, so incoming scores become `grade_revisions` with `source = 'lti'`. Map `gradingProgress` to the revision status.

### Gaps
- I could not get CEDS property-level definitions (credit, unit, grade value qualifier) from ceds.ed.gov in this pass.
- I could not get PESC College Transcript element definitions from the primary XSD or implementation guide. Only secondary implementer pages were found.
- I did not obtain the OneRoster 1.2 Gradebook info model's attribute list (ScoreScale fields).
- I did not obtain the full AGS enum lists for `activityProgress` and `gradingProgress`; only the example values above were seen.
- Groningen Declaration, EMREX and Europass/ELM data models were not researched in this pass (tool budget). This is still an open item for the European transcript exchange requirement.
- I did not verify Ed-Fi's postsecondary-specific extensions. Ed-Fi is mainly K-12, and its HE usage was not confirmed.

---

## 3. SIS concepts (Banner, PeopleSoft, Workday Student) that IVU lacks

### Takeaway
- **Commercial SIS products share a core vocabulary:**
  - term / part of term (Workday: academic period and period type);
  - course definition vs course section;
  - grading basis / grade mode per registration;
  - grading scheme by academic level;
  - holds that block actions;
  - academic history (transcript rows);
  - degree audit built from requirement rules.
- **IVU covers** programs, versions, intakes, enrollments, standings, transfers and clearances.
- **IVU misses** holds, grading basis, grade schemes, sections, waitlists, course equivalencies and cross-listing, rule-based requirements, and an academic-history table for transfer credit.

### Cited Findings
- **Workday course model.** Workday separates the *course definition*, which sets format and grading behaviour including **Allowed Grading Basis**, from the *course section*, which holds schedule, dates and instructor. Section data copies down from the definition. — [Workday Student admin manual: student registration](https://doc.workday.com/workday-education/en-us/course-manuals/student-records-and-advising-for-administrators/student-registration.html); [Workday: organizations and academic foundation](https://doc.workday.com/workday-education/en-us/course-manuals/student-for-administrators/organizations-and-academic-foundation.html) [dates not verified]
- **Grading basis.** Institutions describe it as "the manner in which the course is being graded (i.e. Audit, Credit, Non-Credit, Graded, Pass/Fail)". An *enrollment access and grading policy*, tied to an academic unit and level, decides which courses a student may register in and which **grading scheme** applies. — [Workday Student glossary (GVSU)](https://www.gvsu.edu/workday/workday-student-glossary-36?page=2); [Workday registration manual](https://doc.workday.com/workday-education/en-us/course-manuals/student-records-and-advising-for-administrators/student-registration.html) [dates not verified]
- **Academic periods and requirements.** Academic period types categorise periods within an academic year and drive inherited **date control rules**, including withdrawal dates. Academic requirements (degree audit) are built from eligibility rules for subsets of students. — [Workday advising](https://doc.workday.com/workday-education/en-us/course-manuals/student-records-and-advising-for-administrators/academic-advising.html); [Workday academic records](https://doc.workday.com/workday-education/en-us/course-manuals/student-records-and-advising-for-administrators/academic-records.html); [Miami University Workday terminology](https://miamioh.edu/workday-info/terminology.html) [dates not verified]
- **Banner registration.** Banner's registration form (SFAREGS) carries **part of term** and **grade mode** on each registration, and shows a **holds** indicator. Holds are viewed in SOAHOLD. — [MTSU SFAREGS guide (2024)](https://mtsu.edu/resources/wp-content/uploads/sites/80/2024/08/SFAREGS.pdf); [Tulane Banner reference](https://tulaneu.atlassian.net/wiki/x/FICbNQ) [date not verified]
- **Grade mode semantics.** At UCD, grade mode M is a first attempt and R a repeat or resit, and **R caps the grade point value**. The repeat policy lives in the registration record, not in the grade. — [UCD Registry: Manual Registration in Banner (Dec 2023)](https://www.ucd.ie/registry/t4media/How-to-guide_Manual-Registration_Banner_Dec_23.pdf); [UCD registration statuses (May 2023)](https://www.ucd.ie/registry/t4media/UCD_Registry_Registration_statuses_May2023.pdf)
- **Drop handling.** Dropping through SFAREGS assigns a "CN" status and nulls the final grade, while another form left an "X" grade on the roster table. Drop and withdraw paths that write grade data differently are a known source of inconsistency. — [University of Hawaii: Banner known issues](https://hawaii.edu/its/banner/knownissues/student) [date not verified]

### Inferences: concept-by-concept gap list for IVU

| SIS concept | IVU today | Gap / recommendation |
|---|---|---|
| Term / part of term / period type | `academic_terms` flat | Hierarchical typed `academic_sessions` + `session_dates` (§2.2) |
| Course definition vs section | `course_versions` → `course_offerings` | Add `sections` (§2.1) |
| Grading basis / grade mode (graded, pass/fail, audit, repeat) | absent | `course_versions.allowed_grading_bases`; `course_enrollments.grading_basis` + `repeat_code`, chosen at registration, locked after a session date |
| Grading scheme by level/program | absent | `grade_schemes` (§2.4) |
| Academic history / transcript rows | absent (only per-assessment revisions) | `course_result_revisions` (§2.5) |
| Transfer credit and RPL in the academic record | `admissions.credit_transfer_requests` only | `sis.external_credits(student_id, source_institution, source_course, credits_x100, credit_type, equivalent_course_id, credit_basis, approved_by)`. **Approved transfer credit is part of the academic record and must count in degree audit and transcripts.** An admissions request row is not enough |
| Holds | absent | `sis.holds(student_id, hold_type, blocks text[] {registration, transcript, award, exam_entry, results_release}, source_module, source_ref, placed_by, placed_at, released_at, release_reason)`. Finance places holds through events (no FK). Registration, transcript and award flows check active holds. Today, overdue fees vs result release (CMS-FIN, CMS-AWARD) have no generic mechanism; `graduation_clearances` covers only graduation |
| Waitlists | `course_offerings.capacity` only | `course_enrollments.status` gains `waitlisted` + `waitlist_position` / `waitlisted_at`, or a separate table. This matters for live sessions, centre exam seats and human-tutored sections |
| Cross-listing and equivalency | absent | `curriculum.course_equivalencies(course_id, equivalent_course_id, kind {equivalent, cross_listed, replaces}, valid_from)`. Prereqs and degree audit should resolve through equivalencies, so a new course code does not strand students on old versions |
| Prerequisite logic | `course_prerequisites(course_version_id, required_course_id, min_grade_x100)`, AND-only | Add `group_no` for OR-groups, `kind` (prerequisite / corequisite / anti-requisite), and a grade threshold as a scheme code rather than a raw score |
| Degree audit rules | `program_version_courses(kind core/elective, term_no)` | Rule tree: `program_requirements(program_version_id, parent_id, kind {all_of, n_of, min_credits}, min_count, min_credits_x100, min_grade_code)` + `requirement_courses`; per-student `requirement_exceptions` (substitution or waiver, approved_by). Specialisations, majors and minors as `program_options`. Use Workday-style eligibility rules |
| Academic calendar events | absent | `session_dates` (§2.2). Census and withdrawal dates drive refunds (finance) and W grades |
| Accommodations / extra time | `attempts.deadline_at` "includes extra time", but no source record | `sensitive.accommodations(student_id, kind, value, valid_from, valid_to, approved_by)` + `assessment.deadline_overrides(attempt or delivery, student, new_deadline, reason, approved_by)`, so extra time is auditable and not a silently edited timestamp |
| Incomplete grades, extensions, mitigating circumstances | absent | An `incomplete` result code with an `expires_on` and default lapse grade; `mitigation_claims` linked to `appeals` |
| Program change / intermission | `program_enrollments.status` includes `leave` | An effective-dated `program_enrollment_periods` (or status rows with valid_from/to), because leave has dates that affect fees and visas |

**Also worth noting:**
- **Duplicated student-to-franchise link.** `core.memberships(kind=student)` at a franchise tenant *and* `program_enrollments.delivering_tenant_id` both say "this student belongs to franchise X". It is not listed in 03 §3.2 as a deliberate copy. Either derive the membership from active program enrollments, or document how a transfer updates both atomically.
- **Drop and withdraw writes.** The Banner drop inconsistency is a warning for IVU: a drop or withdraw must write the course result (W, or nothing) through one service path only.

### Gaps
- I found no primary vendor documentation (Ellucian or Oracle) for Banner table semantics (for example SHRTCKN/SHRTCKG academic history) or for PeopleSoft Campus Solutions (`STDNT_ENRL`, `CLASS_TBL`, `TERM_TBL`). Those statements come from my background knowledge and are **not** asserted above. University-hosted guides were used instead.
- I found no Workday Student data dictionary. Object names come from Workday course manuals and university glossaries.

---

## 4. Concrete recommendations: entities, relationships and naming

### Takeaway
- **Keep IVU's strong foundations:**
  - person/PII split;
  - HQ-owned, student-keyed academic data;
  - versioned curriculum;
  - append-only grade revisions;
  - partitioning.
- **Add the academic-record layer the standards assume:**
  - typed sessions;
  - sections;
  - class roles;
  - grade schemes;
  - course results with credits;
  - holds;
  - requirement rules;
  - structured achievements and awards;
  - LTI and identifier tables.
- **Publish a naming crosswalk** instead of renaming tables wholesale.

### Cited Findings
- **OneRoster** expects `academicSessions` (typed, hierarchical), `classes` (in one session, under a course), `enrollments` with roles {student, teacher, proctor, administrator}, and Base fields `sourcedId` / `status` / `dateLastModified`. — [OneRoster 1.2](https://www.imsglobal.org/sites/default/files/spec/oneroster/v1p2/rostering-informationmodel/OneRosterv1p2RosteringService_InfoModelv1p0.html)
- **LTI AGS** expects line items with a stable `resourceId` and `tag`, scores with `gradingProgress`, and a `gradesReleased` flag. — [LTI AGS 2.0](https://www.imsglobal.org/spec/lti-ags/v2p0) [pre-2023]
- **OB 3.0 / CLR 2.0** expect an `Achievement` definition separate from the learner's `AchievementSubject`, with `creditsAvailable`, `creditsEarned`, `term`, and `Result` against a `ResultDescription`. — [OB 3.0 schema](https://purl.imsglobal.org/spec/ob/v3p0/schema/json/ob_v3p0_achievementcredential_schema.json); [CLR 2.0](https://imsglobal.org/spec/clr/v2p0)
- **Ed-Fi** splits course / course offering / section and keeps a course-transcript record with credit type, attempt result, method credit earned and repeat code. — [Ed-Fi T&L](https://docs.ed-fi.org/reference/data-exchange/data-standard/5/model-reference/teaching-and-learning-domain/entities-references-and-descriptors); [Ed-Fi Student Academic Record](https://docs.ed-fi.org/reference/data-exchange/data-standard/model-reference/student-academic-record-domain/entities-references-and-descriptors)
- **Moodle** separates enrolment from role assignment in a context tree, and keeps a course-total item plus a cached `finalgrade`. — [Moodle Access API](https://moodledev.io/docs/apis/subsystems/access); [Moodle Enrol](https://moodledev.io/docs/apis/plugintypes/enrol); [Moodle Grades wiki](https://docs.moodle.org/dev/Grades) [pre-2023]

### Inferences: proposed naming crosswalk (IVU → standards)

Some names in this table were not checked against a source in this pass and come from background knowledge:
- Ed-Fi `StaffSectionAssociation` and `StudentIdentificationCode`;
- PESC `PersonIdentifiers`;
- the LTI NRPS role names.

Check them before they go into an ADR.

| IVU | OneRoster 1.2 | LTI 1.3 | Ed-Fi | PESC | OB 3.0 / CLR |
|---|---|---|---|---|---|
| `core.tenants` (hq…centre) | `org` (type: national/state/local/school/department; extend with `ext:franchise`) | Platform tenant / deployment | EducationOrganization | Institution / Organization | `Profile` (issuer) |
| `sis.academic_sessions` (proposed; today `academic_terms`) | `academicSession` | — | Session / GradingPeriod | `AcademicSession` | `AchievementSubject.term` |
| `curriculum.course_versions` | `course` | — | Course | `Course` (CourseCode) | `Achievement` (type `Course`) |
| `sis.course_offerings` | (no direct match; course + session) | — | CourseOffering | — | — |
| `sis.sections` (proposed) | `class` | `context` | Section | — | — |
| `sis.course_enrollments` | `enrollment` (role=student) | NRPS member (Learner) | StudentSectionAssociation | — | — |
| `sis.section_staff` (proposed) | `enrollment` (role=teacher/proctor/administrator) | NRPS member (Instructor/TA) | StaffSectionAssociation | — | — |
| `assessment.assessment_deliveries` | `lineItem` (gradebook) | AGS `lineitem` | GradebookEntry | — | `Achievement` (type `Assessment`) |
| `assessment.grade_revisions` (released) | `result` | AGS `score` / `result` | StudentGradebookEntry | — | `Result` |
| `sis.course_result_revisions` (proposed) | `result` on the course-total line item | — | CourseTranscript / Grade (final) | `Course` (grade, credit, CourseCreditBasis) | `AchievementSubject.result`, `creditsEarned` |
| `grade_scheme_versions` (proposed) | `scoreScale` | — | GradeType / PerformanceBaseConversion | `CourseGradeScaleCode` | `ResultDescription` |
| `credentials.awards` (proposed in 03) | — | — | StudentAcademicRecord.Diploma | `AcademicAward` | `Achievement` (type `BachelorDegree`, …) |
| `core.person_identifiers` (proposed) | `userIds`, `userMasterIdentifier` | `sub` per issuer | StudentIdentificationCode | `PersonIdentifiers` | `AchievementSubject.identifier` |

### Inferences: further critical points
- **Roles.** Map OneRoster enrollment `role` from section-staff and course-enrollment rows. Do not export IVU's `core.roles` catalog (registrar, centre_manager…) as OneRoster roles: they are system permission roles, not roster roles. Keep the two vocabularies separate, as Moodle keeps enrolment separate from role assignment.
- **Changes to existing columns.**
  - Integers for scores are fine (`*_x100`). But percentages for grade bands should use `_bp` for consistency.
  - **Credits must allow fractions:** use `credits_x100`.
- **Assessment weights and gradebook structure.**
  - `assessments.weight_bp` sits on the definition (course_version), but nothing records drop-lowest, categories, or per-student **excused / exempt** status (Moodle `excluded`, Ed-Fi `SubmissionStatus`).
  - Add `assessment_groups` (category with weight and drop rule) per course version.
  - Add an `exempt`/`excused` flag as its own append-only fact per (delivery, student), like `grade_releases`.
- **Partitioning.** Add hash partitioning by `student_id` for `classroom.progress` and `assessment.attempt_responses` (Open edX lesson). Keep `grade_revisions` and `course_result_revisions` unpartitioned, or partition by student hash, but **never drop by time**: they are permanent records.
- **D11 and lookups.** Many new code lists (grading basis, credit type, credit basis, hold type, session type, achievement type) should be **lookup tables seeded from the standard vocabularies, with an `ext:` prefix for IVU extensions**. This mirrors OneRoster 1.2's extensible enums and OB 3.0's `ext:` pattern, rather than `CHECK` lists. Code lists that partners exchange will grow.

### Gaps
- I have not checked the SRS text itself for which OneRoster profile (rostering only vs gradebook) or which PESC/EMREX exchange is mandatory. That affects priority.
- QTI and xAPI data models were not researched here. The design already routes xAPI to the analytics store, which matches common practice, but that is unverified in this note.

---

### Top 10 recommended changes (summary for the report writer)
1. **`sis.course_result_revisions`** (append-only, released like grades): the course-level final result, with grade code, grade points, credits attempted and earned, attempt result, credit basis, repeat code and scheme version. This is the source for transcripts, GPA and OB `creditsEarned`.
2. **Versioned grade schemes** (`grade_schemes` / `_versions` / `_bands`): percent → code → grade points, with pass and GPA flags. Linked to program and course versions; the version used is stored on each result.
3. **Typed, hierarchical `academic_sessions`** (replacing `academic_terms`), plus `academic_calendars` and `session_dates` (add/drop, census, withdrawal, grade due, release, conferral).
4. **`sis.sections`** (OneRoster class / LTI context) under `course_offerings`, with effective-dated `section_memberships`. `course_enrollments` stays the student's attempt and result holder.
5. **`sis.section_staff`** (teacher / marker / proctor / administrator, primary flag, human instructor of record), and/or a resource scope on `role_grants`. Roles at course or exam level, not tenant-wide only.
6. **`sis.holds`** with typed blocks (registration, transcript, award, exam entry, results), placed by any module through events.
7. **Grading basis and repeat policy on registration**, plus **fractional typed credits** (`credits_x100` + `credit_type` on course versions).
8. **Degree-audit rule tree** (`program_requirements` with all_of / n_of / min_credits), `requirement_exceptions`, `course_equivalencies` / cross-listing, OR-group prerequisites, and **`sis.external_credits`** for approved transfer credit and RPL in the academic record.
9. **Split credentials into `achievements` (OB `Achievement` definitions) / `awards` (conferral, classification) / `issued_credentials` (signed VC with status-list index)**, and generate transcripts from data. Also fix the 02 vs 03 inconsistency on `credentials.awards`.
10. **Interoperability plumbing:**
    - `core.person_identifiers`;
    - an `integrations` module (LTI registrations, deployments, resource links, AGS line items mapped to `assessment_deliveries` of kind `external_tool`, so scores from outside tools land in `grade_revisions`);
    - a OneRoster delta feed with `tobedeleted` tombstones from the outbox.

    Also:
    - hash-partition `classroom.progress` and `attempt_responses` by `student_id`;
    - maintain a projected current-grade table (Moodle `finalgrade` lesson) as a documented deliberate copy.
