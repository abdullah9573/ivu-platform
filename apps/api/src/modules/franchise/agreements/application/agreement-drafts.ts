import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { CreateAgreementVersionRequest, UpdateAgreementVersionRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { termsProblem } from '../domain/agreement-rules.js';
import {
  approvedApplicationOf,
  insertAgreement,
  insertVersion,
  readAgreement,
  readServices,
  replacePrograms,
  replaceServices,
  updateVersionTerms,
} from '../infrastructure/agreement-store.js';
import {
  agreementContext,
  auditAgreement,
  written,
  type AgreementWrite,
  type VersionOutcome,
} from './agreement-access.js';
import { agreementStep, visibleVersion } from './agreement-views.js';

// Drafting agreement versions (Milestone 1 task 20; FMS-02, FMS-05).

/** The programs of a request as the store takes them. */
type ProgramInput = CreateAgreementVersionRequest['programs'];

/**
 * Every program named exists in the curriculum (kind R reference data, read
 * in a transaction of its own, D9); 422 otherwise.
 */
async function assertProgramsExist(
  db: Database,
  context: TransactionContext,
  programs: ProgramInput,
): Promise<void> {
  const programIds = programs.map((program) => program.programId);
  if (programIds.length === 0) return;
  const found = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM curriculum.programs p
           WHERE p.id = ANY (${`{${programIds.join(',')}}`}::uuid[])`,
    );
    return result.rows[0]?.count ?? 0;
  });
  if (found !== new Set(programIds).size) {
    throw new UnprocessableEntityException({ code: 'franchise.program_unknown' });
  }
}

function assertTerms(terms: Parameters<typeof termsProblem>[0]): void {
  const problem = termsProblem(terms);
  if (problem !== null) throw new UnprocessableEntityException({ code: problem });
}

/** Replaces a version's programs with those of the request. */
function savePrograms(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  programs: ProgramInput,
): Promise<void> {
  return replacePrograms(
    tx,
    tenantId,
    versionId,
    programs.map((program) => ({
      programId: program.programId,
      capacity: program.capacity ?? null,
    })),
  );
}

/** The franchise's agreement, created with its first version from the approved application. */
async function agreementFor(
  tx: ContextTransaction,
  tenantId: string,
  createdBy: string,
): Promise<{ id: string }> {
  const agreement = await readAgreement(tx, tenantId, true);
  if (agreement !== undefined) return agreement;
  const applicationId = await approvedApplicationOf(tx, HQ_TENANT_ID, tenantId);
  if (applicationId === undefined) {
    throw new UnprocessableEntityException({ code: 'franchise.agreement_application_invalid' });
  }
  await insertAgreement(tx, { tenantId, applicationId, createdBy });
  return (await readAgreement(tx, tenantId, true))!;
}

/**
 * Starts a draft version: the agreement is created with the first one, from
 * the approved application the franchise tenant came from (FMS-05). One
 * draft at a time.
 */
export async function createAgreementVersion(
  db: Database,
  write: AgreementWrite,
  body: CreateAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const context = agreementContext(caller, tenantId);
  assertTerms(body);
  await assertProgramsExist(db, context, body.programs);
  return agreementStep(
    db,
    write,
    context,
    async (tx) => {
      const agreement = await agreementFor(tx, tenantId, caller.personId);
      const versionId = await insertVersion(tx, {
        tenantId,
        agreementId: agreement.id,
        franchiseType: body.franchiseType,
        effectiveFrom: body.effectiveFrom,
        expiresOn: body.expiresOn,
        renewalNoticeDays: body.renewalNoticeDays,
        preparedBy: caller.personId,
      });
      await savePrograms(tx, tenantId, versionId, body.programs);
      await replaceServices(tx, tenantId, versionId, body.services);
      await auditAgreement(tx, {
        tenantId,
        personId: caller.personId,
        action: 'franchise.agreement_version.created',
        versionId,
        route: write.idempotency.route,
      });
      return written(versionId, 201);
    },
    // The one-draft index: another draft of this agreement is open.
    'franchise.agreement_draft_exists',
  );
}

/** Applies a draft update to the locked version, in the order the triggers need. */
async function applyUpdate(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  body: UpdateAgreementVersionRequest,
): Promise<void> {
  const current = await visibleVersion(tx, tenantId, versionId, true);
  if (current.rowVersion !== body.rowVersion) {
    throw new ConflictException({ code: 'franchise.version_conflict' });
  }
  const terms = {
    franchiseType: body.franchiseType ?? current.franchiseType,
    effectiveFrom: body.effectiveFrom ?? current.effectiveFrom,
    expiresOn: body.expiresOn ?? current.expiresOn,
    renewalNoticeDays: body.renewalNoticeDays ?? current.renewalNoticeDays,
  };
  assertTerms({
    ...terms,
    services: body.services ?? (await readServices(tx, tenantId, versionId)),
  });
  // The triggers check the type against the services after each
  // statement: an online-only type goes after its services are
  // replaced, any other type before a centre service is added.
  const servicesFirst = terms.franchiseType === 'online';
  if (servicesFirst && body.services !== undefined) {
    await replaceServices(tx, tenantId, versionId, body.services);
  }
  if (!(await updateVersionTerms(tx, tenantId, versionId, body.rowVersion, terms))) {
    throw new ConflictException({ code: 'franchise.version_conflict' });
  }
  if (!servicesFirst && body.services !== undefined) {
    await replaceServices(tx, tenantId, versionId, body.services);
  }
  if (body.programs !== undefined) await savePrograms(tx, tenantId, versionId, body.programs);
}

/** Changes a draft's terms, programs or services before evidence and approvals. */
export async function updateAgreementVersion(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: UpdateAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const context = agreementContext(caller, tenantId);
  if (body.programs !== undefined) await assertProgramsExist(db, context, body.programs);
  return agreementStep(db, write, context, async (tx) => {
    await applyUpdate(tx, tenantId, versionId, body);
    await auditAgreement(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.agreement_version.updated',
      versionId,
      route: write.idempotency.route,
    });
    return written(versionId);
  });
}
