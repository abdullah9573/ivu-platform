import type {
  CourseOffering,
  CreateCourseOfferingRequest,
  CreateSectionRequest,
  Section,
  UpdateCapacityRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction, Database } from '../../../../platform/index.js';
import { StructureError } from '../domain/structure-rules.js';
import { courseVersionStatus } from '../infrastructure/curriculum-versions.js';
import {
  auditStructureWrite,
  iso,
  notFound,
  resourceIdOf,
  structureContext,
  structureProblem,
  structureRead,
  structureRefusalsMapped,
  structureWrite,
  type StructureCaller,
  type StructureWriteRequest,
} from './structure-access.js';
import { sessionRow, type PageRequest, type StructureOutcome } from './academic-structure.js';

// Course offerings and their sections in the registrar's academic structure
// (Milestone 1 task 22; data model 2.7; CMS-SIS-03), split from
// academic-structure.ts (size rule SIZE-1). Same rules as the rest of the
// structure: HQ-owned, one idempotent transaction with its audit event.

// ---------------------------------------------------------------------------
// Course offerings
// ---------------------------------------------------------------------------

interface OfferingRow extends Record<string, unknown> {
  id: string;
  course_version_id: string;
  session_id: string;
  delivery_mode: CourseOffering['deliveryMode'];
  capacity: number | null;
  row_version: number;
  created_at_ms: number;
}

const OFFERING_COLUMNS = sql`o.id::text, o.course_version_id::text, o.session_id::text,
  o.delivery_mode, o.capacity, o.row_version,
  (extract(epoch FROM o.created_at) * 1000)::float8 AS created_at_ms`;

function toOffering(row: OfferingRow): CourseOffering {
  return {
    id: row.id,
    courseVersionId: row.course_version_id,
    sessionId: row.session_id,
    deliveryMode: row.delivery_mode,
    capacity: row.capacity,
    rowVersion: row.row_version,
    createdAt: iso(row.created_at_ms),
  };
}

async function offeringRow(
  tx: ContextTransaction,
  id: string,
): Promise<CourseOffering | undefined> {
  const result = await tx.execute<OfferingRow>(
    sql`SELECT ${OFFERING_COLUMNS} FROM sis.course_offerings o WHERE o.id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toOffering(row);
}

/** Offers an approved course version in a session (404 for an unknown session). */
export async function createOffering(
  db: Database,
  request: StructureWriteRequest,
  sessionId: string,
  body: CreateCourseOfferingRequest,
): Promise<StructureOutcome<CourseOffering>> {
  const status = await structureRefusalsMapped(() =>
    courseVersionStatus(db, structureContext(request.caller), body.courseVersionId),
  );
  if (status === undefined)
    throw structureProblem(new StructureError('sis.course_version_unknown'));
  if (status !== 'approved')
    throw structureProblem(new StructureError('sis.course_version_retired'));
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'sis.course_offering' },
    async (tx) => {
      if ((await sessionRow(tx, sessionId)) === undefined) throw notFound();
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO sis.course_offerings (course_version_id, session_id, delivery_mode, capacity)
            VALUES (${body.courseVersionId}::uuid, ${sessionId}::uuid, ${body.deliveryMode},
                    ${body.capacity ?? null})
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditStructureWrite(tx, request, {
        action: 'sis.course_offering.created',
        targetType: 'sis.course_offering',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  const offering = await structureRead(db, request.caller, (tx) =>
    offeringRow(tx, resourceIdOf(outcome)),
  );
  if (offering === undefined) throw notFound();
  return { outcome, value: offering };
}

/** One page of a session's offerings, in id order. */
export function listOfferings(
  db: Database,
  caller: StructureCaller,
  sessionId: string,
  page: PageRequest,
): Promise<CourseOffering[]> {
  return structureRead(db, caller, async (tx) => {
    if ((await sessionRow(tx, sessionId)) === undefined) throw notFound();
    const result = await tx.execute<OfferingRow>(
      sql`SELECT ${OFFERING_COLUMNS} FROM sis.course_offerings o
           WHERE o.session_id = ${sessionId}::uuid
             AND (${page.afterId ?? null}::uuid IS NULL OR o.id > ${page.afterId ?? null}::uuid)
           ORDER BY o.id LIMIT ${page.limit + 1}`,
    );
    return result.rows.map(toOffering);
  });
}

/** Changes an offering's capacity, at the row version the caller read. */
export async function updateOfferingCapacity(
  db: Database,
  request: StructureWriteRequest,
  offeringId: string,
  body: UpdateCapacityRequest,
): Promise<StructureOutcome<CourseOffering>> {
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'sis.course_offering' },
    async (tx) => {
      if ((await offeringRow(tx, offeringId)) === undefined) throw notFound();
      const updated = await tx.execute<{ id: string }>(
        sql`UPDATE sis.course_offerings SET capacity = ${body.capacity}
             WHERE id = ${offeringId}::uuid AND row_version = ${body.rowVersion}
            RETURNING id::text`,
      );
      if (updated.rows.length === 0) throw new StructureError('sis.version_conflict');
      await auditStructureWrite(tx, request, {
        action: 'sis.course_offering.updated',
        targetType: 'sis.course_offering',
        targetId: offeringId,
      });
      return { id: offeringId, value: undefined };
    },
  );
  const offering = await structureRead(db, request.caller, (tx) => offeringRow(tx, offeringId));
  if (offering === undefined) throw notFound();
  return { outcome, value: offering };
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

interface SectionRow extends Record<string, unknown> {
  id: string;
  course_offering_id: string;
  code: string;
  language: string;
  timezone: string;
  capacity: number | null;
  row_version: number;
  created_at_ms: number;
}

const SECTION_COLUMNS = sql`x.id::text, x.course_offering_id::text, x.code, x.language,
  x.timezone, x.capacity, x.row_version,
  (extract(epoch FROM x.created_at) * 1000)::float8 AS created_at_ms`;

function toSection(row: SectionRow): Section {
  return {
    id: row.id,
    courseOfferingId: row.course_offering_id,
    code: row.code,
    language: row.language,
    timezone: row.timezone,
    capacity: row.capacity,
    rowVersion: row.row_version,
    createdAt: iso(row.created_at_ms),
  };
}

async function sectionRow(tx: ContextTransaction, id: string): Promise<Section | undefined> {
  const result = await tx.execute<SectionRow>(
    sql`SELECT ${SECTION_COLUMNS} FROM sis.sections x WHERE x.id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toSection(row);
}

/** Adds a section to an offering (404 for an unknown offering). */
export async function createSection(
  db: Database,
  request: StructureWriteRequest,
  offeringId: string,
  body: CreateSectionRequest,
): Promise<StructureOutcome<Section>> {
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'sis.section' },
    async (tx) => {
      if ((await offeringRow(tx, offeringId)) === undefined) throw notFound();
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO sis.sections (course_offering_id, code, language, timezone, capacity)
            VALUES (${offeringId}::uuid, ${body.code}, ${body.language}, ${body.timezone},
                    ${body.capacity ?? null})
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditStructureWrite(tx, request, {
        action: 'sis.section.created',
        targetType: 'sis.section',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  const section = await structureRead(db, request.caller, (tx) =>
    sectionRow(tx, resourceIdOf(outcome)),
  );
  if (section === undefined) throw notFound();
  return { outcome, value: section };
}

/** One page of an offering's sections, in id order. */
export function listSections(
  db: Database,
  caller: StructureCaller,
  offeringId: string,
  page: PageRequest,
): Promise<Section[]> {
  return structureRead(db, caller, async (tx) => {
    if ((await offeringRow(tx, offeringId)) === undefined) throw notFound();
    const result = await tx.execute<SectionRow>(
      sql`SELECT ${SECTION_COLUMNS} FROM sis.sections x
           WHERE x.course_offering_id = ${offeringId}::uuid
             AND (${page.afterId ?? null}::uuid IS NULL OR x.id > ${page.afterId ?? null}::uuid)
           ORDER BY x.id LIMIT ${page.limit + 1}`,
    );
    return result.rows.map(toSection);
  });
}

/** Changes a section's capacity, at the row version the caller read. */
export async function updateSectionCapacity(
  db: Database,
  request: StructureWriteRequest,
  sectionId: string,
  body: UpdateCapacityRequest,
): Promise<StructureOutcome<Section>> {
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'sis.section' },
    async (tx) => {
      if ((await sectionRow(tx, sectionId)) === undefined) throw notFound();
      const updated = await tx.execute<{ id: string }>(
        sql`UPDATE sis.sections SET capacity = ${body.capacity}
             WHERE id = ${sectionId}::uuid AND row_version = ${body.rowVersion}
            RETURNING id::text`,
      );
      if (updated.rows.length === 0) throw new StructureError('sis.version_conflict');
      await auditStructureWrite(tx, request, {
        action: 'sis.section.updated',
        targetType: 'sis.section',
        targetId: sectionId,
      });
      return { id: sectionId, value: undefined };
    },
  );
  const section = await structureRead(db, request.caller, (tx) => sectionRow(tx, sectionId));
  if (section === undefined) throw notFound();
  return { outcome, value: section };
}
