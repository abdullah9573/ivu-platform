import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { GrantTerritoryRightRequest } from '@ivu/contracts';
import type { Database } from '../../../../platform/index.js';
import { defaultRightPeriod } from '../domain/agreement-rules.js';
import { deleteRight, insertRight } from '../infrastructure/agreement-store.js';
import {
  agreementContext,
  auditAgreement,
  written,
  type AgreementWrite,
  type VersionOutcome,
} from './agreement-access.js';
import { agreementStep, visibleVersion } from './agreement-views.js';

// Territory rights on a draft version (Milestone 1 task 20; FMS-03).

/**
 * Grants a territory right on a draft: by default for the whole term. The
 * database refuses an exclusive overlap with another franchise (FMS-03).
 */
export async function grantTerritoryRight(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: GrantTerritoryRightRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  return agreementStep(
    db,
    write,
    agreementContext(caller, tenantId),
    async (tx) => {
      const version = await visibleVersion(tx, tenantId, versionId);
      const term = defaultRightPeriod(version.effectiveFrom, version.expiresOn);
      const validFrom = body.validFrom ?? term.validFrom;
      const validTo = body.validTo ?? term.validTo;
      if (Date.parse(validTo) <= Date.parse(validFrom)) {
        throw new UnprocessableEntityException({
          code: 'franchise.territory_right_outside_term',
        });
      }
      await insertRight(tx, {
        tenantId,
        versionId,
        territoryId: body.territoryId,
        exclusivity: body.exclusivity,
        onlineRecruitmentRule: body.onlineRecruitmentRule,
        validFrom,
        validTo,
        createdBy: caller.personId,
      });
      await auditAgreement(tx, {
        tenantId,
        personId: caller.personId,
        action: 'franchise.territory_right.granted',
        versionId,
        route: write.idempotency.route,
      });
      return written(versionId, 201);
    },
    'franchise.territory_conflict',
  );
}

/** Removes a territory right from a draft without signed evidence or approvals. */
export async function removeTerritoryRight(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  rightId: string,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  return agreementStep(db, write, agreementContext(caller, tenantId), async (tx) => {
    await visibleVersion(tx, tenantId, versionId);
    if (!(await deleteRight(tx, tenantId, versionId, rightId))) {
      throw new NotFoundException();
    }
    await auditAgreement(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.territory_right.removed',
      versionId,
      route: write.idempotency.route,
    });
    return written(versionId);
  });
}
