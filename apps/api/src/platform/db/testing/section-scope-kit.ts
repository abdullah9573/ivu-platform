import { sql, type SQL } from 'drizzle-orm';
import type { DatabaseClients } from '../clients.js';
import { LOGIN_ROLES, type LoginRole } from '../roles.js';
import { blindWriteViolations, probe, probeContext, rowCount } from './cross-tenant-kit.js';
import { createTestClients, type TestDatabase } from './test-database.js';

// Section mode of the cross-tenant kit for kind C tables (Milestone 2 task
// 13; database design D2, D4; data model 2.19.1). Classmates from several
// tenants share a section, so the wall is the section: for every login role
// and every named caller the kit reads the table and reports a row the
// caller must not see. What a caller may see is given by the test, not read
// from app.scope_sections or app.scope_students, so a broken view cannot
// hide a leak: a row is allowed when its section is one of the caller's
// sections or its student is one of the caller's students.
//
// It also probes that nothing is visible without a context, that blind
// updates and deletes touch no more rows than the caller reads, that a
// caller cannot insert into a section outside its scope or as another
// person, and that each reader caller sees something (else the probe proves
// nothing). Every probe is rolled back; an empty result means the wall holds.

const QUALIFIED_NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const COLUMN_NAME = /^[a-z_][a-z0-9_]*$/;
/** A person no caller is: the author of the impersonation probe. */
const IMPOSTOR = '00000000-0000-7000-8000-0000000000ff';

/** One caller of the probe and what the wall lets them see. */
export interface SectionScopeCaller {
  /** A name for the findings, for example `member` or `franchise staff`. */
  readonly name: string;
  /** The acting person (self scope and section rosters), or null for tenant scope only. */
  readonly personId: string | null;
  /** The caller's tenants (empty for a student's self scope). */
  readonly tenantIds: readonly string[];
  /** Sections the caller studies in or staffs now. */
  readonly sections: readonly string[];
  /** Students whose rows the caller may see outside those sections (self, linked students). */
  readonly students: readonly string[];
  /** For readers: the caller must see at least one row (the probe proves something). */
  readonly mustSee: boolean;
  /** A section outside `sections` the insert probe writes into (refused). */
  readonly foreignSection?: string;
}

/** Options of {@link checkSectionScopeIsolation}. */
export interface SectionScopeKitOptions {
  readonly database: TestDatabase;
  /** Schema-qualified table, for example `classroom.posts`. */
  readonly table: string;
  /** The section column; defaults to `section_id`. */
  readonly sectionColumn?: string;
  /** The column holding the row's student (the author of a post). */
  readonly studentColumn: string;
  readonly callers: readonly SectionScopeCaller[];
  /** Roles to probe; defaults to every D17 login role. */
  readonly roles?: readonly LoginRole[];
  /** Roles whose `mustSee` callers must see rows. */
  readonly readers?: readonly LoginRole[];
  /** A column set to a constant by the blind update probe. */
  readonly updateColumn: string;
  readonly updateValue: SQL;
  /** Builds an INSERT of one row into a section as an author. */
  readonly insertProbe?: (sectionId: string, authorId: string) => SQL;
}

interface VisibleRow {
  readonly section: string;
  readonly student: string;
}

function checkOptions(options: SectionScopeKitOptions): void {
  if (!QUALIFIED_NAME.test(options.table)) throw new Error('table must be schema.table');
  for (const column of [options.sectionColumn, options.studentColumn, options.updateColumn]) {
    if (column !== undefined && !COLUMN_NAME.test(column)) {
      throw new Error('column names are lower-case identifiers');
    }
  }
  for (const caller of options.callers) {
    if (caller.foreignSection !== undefined && caller.sections.includes(caller.foreignSection)) {
      throw new Error(`${caller.name}: the foreign section must be outside the caller's sections`);
    }
  }
}

/** Findings of one caller's read: rows outside the wall, or nothing seen by a reader. */
function readFindings(
  caller: SectionScopeCaller,
  rows: readonly VisibleRow[],
  isReader: boolean,
): string[] {
  const findings: string[] = [];
  const outside = rows.filter(
    (row) => !caller.sections.includes(row.section) && !caller.students.includes(row.student),
  );
  if (outside.length > 0) {
    findings.push(`reads ${outside.length} row(s) outside its sections and its students`);
  }
  if (isReader && caller.mustSee && rows.length === 0) {
    findings.push('cannot read rows in its scope, so the probe proves nothing');
  }
  return findings;
}

/** Findings of the insert probes: into a foreign section, and as another person. */
async function insertFindings(
  clients: DatabaseClients,
  caller: SectionScopeCaller,
  insertProbe: (sectionId: string, authorId: string) => SQL,
): Promise<string[]> {
  if (caller.personId === null) return [];
  const context = probeContext(caller.tenantIds, caller.personId);
  const findings: string[] = [];
  if (caller.foreignSection !== undefined) {
    const foreign = await probe(clients, context, (tx) =>
      tx.execute(insertProbe(caller.foreignSection!, caller.personId!)),
    );
    if (foreign.kind === 'ok') findings.push('inserts a row into a section outside its scope');
    if (foreign.kind === 'error') findings.push(`insert failed with ${foreign.code}, not 42501`);
  }
  const own = caller.sections[0];
  if (own !== undefined) {
    const impersonated = await probe(clients, context, (tx) =>
      tx.execute(insertProbe(own, IMPOSTOR)),
    );
    if (impersonated.kind === 'ok') findings.push('inserts a row as another person');
  }
  return findings;
}

/** Runs every probe of one caller for one role. */
async function callerFindings(
  clients: DatabaseClients,
  caller: SectionScopeCaller,
  options: SectionScopeKitOptions,
  isReader: boolean,
): Promise<string[]> {
  const table = sql.raw(options.table);
  const section = sql.identifier(options.sectionColumn ?? 'section_id');
  const student = sql.identifier(options.studentColumn);
  const context = probeContext(caller.tenantIds, caller.personId);
  const read = await probe(clients, context, async (tx) => {
    const result = await tx.execute<{ section: string; student: string }>(
      sql`SELECT ${section}::text AS section, ${student}::text AS student FROM ${table}`,
    );
    return result.rows;
  });
  const findings = read.kind === 'error' ? [`read failed with ${read.code}`] : [];
  const rows = read.kind === 'ok' ? (read.value as VisibleRow[]) : [];
  findings.push(...readFindings(caller, rows, isReader));
  findings.push(
    ...(await blindWriteViolations(
      clients,
      context,
      table,
      sql.identifier(options.updateColumn),
      options.updateValue,
      rows.length,
    )),
  );
  if (options.insertProbe !== undefined) {
    findings.push(...(await insertFindings(clients, caller, options.insertProbe)));
  }
  return findings;
}

/** No row is visible, updatable or deletable without any context (fails closed). */
async function noContextFindings(
  clients: DatabaseClients,
  options: SectionScopeKitOptions,
): Promise<string[]> {
  const table = sql.raw(options.table);
  const read = await probe(clients, probeContext([]), async (tx) =>
    rowCount(await tx.execute(sql`SELECT 1 FROM ${table}`)),
  );
  if (read.kind === 'ok' && read.value !== 0) return ['reads rows with no context'];
  return read.kind === 'error' ? [`read without context failed with ${read.code}`] : [];
}

/**
 * Section mode of the kit: for every login role, the callers' reads stay
 * inside their sections and students, writes stay inside the wall, and
 * nothing is visible without a context. Returns the violations found.
 */
export async function checkSectionScopeIsolation(
  options: SectionScopeKitOptions,
): Promise<string[]> {
  checkOptions(options);
  const violations: string[] = [];
  for (const role of options.roles ?? LOGIN_ROLES) {
    const clients = createTestClients(role, options.database);
    const isReader = options.readers?.includes(role) === true;
    try {
      for (const message of await noContextFindings(clients, options)) {
        violations.push(`${role} on ${options.table}: ${message}`);
      }
      for (const caller of options.callers) {
        for (const message of await callerFindings(clients, caller, options, isReader)) {
          violations.push(`${role} on ${options.table} (${caller.name}): ${message}`);
        }
      }
    } finally {
      await clients.close();
    }
  }
  return violations;
}
