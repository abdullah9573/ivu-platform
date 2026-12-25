import type { CreateIntakeRequest, Intake, UpdateIntakeRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction, Database } from '../../../../platform/index.js';
import { StructureError } from '../domain/structure-rules.js';
import { programVersionStatus } from '../infrastructure/curriculum-versions.js';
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
import type { PageRequest, StructureOutcome } from './academic-structure.js';

// Intakes of the registrar's academic structure (Milestone 1 task 22; data
// model 2.7; CMS-SIS-03, CMS-ADM-01), split from academic-structure.ts
// (size rule SIZE-1): a program version starting in a session, with its
// application deadline and capacity. Same rules as the rest of the
// structure: HQ-owned, one idempotent transaction with its audit event.

// ---------------------------------------------------------------------------
// Intakes
// ---------------------------------------------------------------------------

interface IntakeRow extends Record<string, unknown> {
  id: string;
  program_version_id: string;
  session_id: string;
  deadline_ms: number;
  capacity: number | null;
  row_version: number;
  created_at_ms: number;
}

const INTAKE_COLUMNS = sql`i.id::text, i.program_version_id::text, i.session_id::text,
  (extract(epoch FROM i.application_deadline) * 1000)::float8 AS deadline_ms, i.capacity,
  i.row_version, (extract(epoch FROM i.created_at) * 1000)::float8 AS created_at_ms`;

function toIntake(row: IntakeRow): Intake {
  return {
    id: row.id,
    programVersionId: row.program_version_id,
    sessionId: row.session_id,
    applicationDeadline: iso(row.deadline_ms),
    capacity: row.capacity,
    rowVersion: row.row_version,
    createdAt: iso(row.created_at_ms),
  };
}

async function intakeRow(tx: ContextTransaction, id: string): Promise<Intake | undefined> {
  const result = await tx.execute<IntakeRow>(
    sql`SELECT ${INTAKE_COLUMNS} FROM sis.intakes i WHERE i.id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toIntake(row);
}

/**
 * Creates an intake of an approved program version in a session. A retired
 * version takes no new intake (CMS-SIS-02: its cohorts keep it).
 */
export async function createIntake(
  db: Database,
  request: StructureWriteRequest,
  body: CreateIntakeRequest,
): Promise<StructureOutcome<Intake>> {
  const status = await structureRefusalsMapped(() =>
    programVersionStatus(db, structureContext(request.caller), body.programVersionId),
  );
  if (status === undefined)
    throw structureProblem(new StructureError('sis.program_version_unknown'));
  if (status !== 'approved')
    throw structureProblem(new StructureError('sis.program_version_retired'));
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'sis.intake' },
    async (tx) => {
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO sis.intakes (program_version_id, session_id, application_deadline, capacity)
            VALUES (${body.programVersionId}::uuid, ${body.sessionId}::uuid,
                    ${body.applicationDeadline}::timestamptz, ${body.capacity ?? null})
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditStructureWrite(tx, request, {
        action: 'sis.intake.created',
        targetType: 'sis.intake',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  return { outcome, value: await readIntake(db, request.caller, resourceIdOf(outcome)) };
}

/** Changes an intake's deadline or capacity, at the row version the caller read. */
export async function updateIntake(
  db: Database,
  request: StructureWriteRequest,
  intakeId: string,
  body: UpdateIntakeRequest,
): Promise<StructureOutcome<Intake>> {
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'sis.intake' },
    async (tx) => {
      const current = await intakeRow(tx, intakeId);
      if (current === undefined) throw notFound();
      const deadline = body.applicationDeadline ?? current.applicationDeadline;
      const capacity = body.capacity === undefined ? current.capacity : body.capacity;
      const updated = await tx.execute<{ id: string }>(
        sql`UPDATE sis.intakes
               SET application_deadline = ${deadline}::timestamptz, capacity = ${capacity}
             WHERE id = ${intakeId}::uuid AND row_version = ${body.rowVersion}
            RETURNING id::text`,
      );
      if (updated.rows.length === 0) throw new StructureError('sis.version_conflict');
      await auditStructureWrite(tx, request, {
        action: 'sis.intake.updated',
        targetType: 'sis.intake',
        targetId: intakeId,
      });
      return { id: intakeId, value: undefined };
    },
  );
  return { outcome, value: await readIntake(db, request.caller, intakeId) };
}

/** One intake (404 when unknown). */
export async function readIntake(
  db: Database,
  caller: StructureCaller,
  intakeId: string,
): Promise<Intake> {
  const intake = await structureRead(db, caller, (tx) => intakeRow(tx, intakeId));
  if (intake === undefined) throw notFound();
  return intake;
}

/** One page of intakes, optionally of one session or program version, in id order. */
export function listIntakes(
  db: Database,
  caller: StructureCaller,
  page: PageRequest & { readonly sessionId?: string; readonly programVersionId?: string },
): Promise<Intake[]> {
  return structureRead(db, caller, async (tx) => {
    const result = await tx.execute<IntakeRow>(
      sql`SELECT ${INTAKE_COLUMNS} FROM sis.intakes i
           WHERE (${page.sessionId ?? null}::uuid IS NULL
                  OR i.session_id = ${page.sessionId ?? null}::uuid)
             AND (${page.programVersionId ?? null}::uuid IS NULL
                  OR i.program_version_id = ${page.programVersionId ?? null}::uuid)
             AND (${page.afterId ?? null}::uuid IS NULL OR i.id > ${page.afterId ?? null}::uuid)
           ORDER BY i.id LIMIT ${page.limit + 1}`,
    );
    return result.rows.map(toIntake);
  });
}
