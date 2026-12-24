import { NotFoundException } from '@nestjs/common';
import { withTransactionContext, type Database } from '../../../../platform/index.js';
import { insertCentreRequest } from '../infrastructure/agreement-store.js';
import { agreementProblem } from './agreement-access.js';

// A franchise's request for a centre (Milestone 1 task 20; FMS-02: "an
// online-only franchise cannot schedule a physical centre without
// approval"). The database refuses the request unless the franchise's
// current signed agreement is not online-only and permits the
// `centre_operations` service; the approval is a new agreement version of
// another type. Deciding a request and creating the centre tenant come with
// learning centres (Phase 4, OPS-04), with the HTTP route and its
// role-catalog permission for franchise staff (sensitive reference data,
// owner approval); until then the module and its tests call this function.

/** A franchise staff member in their own tenant scope. */
export interface CentreRequestCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** Files a centre request for the franchise and returns its id. */
export async function submitCentreRequest(
  db: Database,
  caller: CentreRequestCaller,
  tenantId: string,
  request: { readonly proposedName: string; readonly countryCode: string },
): Promise<string> {
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  try {
    return await withTransactionContext(
      db,
      { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false },
      (tx) =>
        insertCentreRequest(tx, {
          tenantId,
          proposedName: request.proposedName,
          countryCode: request.countryCode,
          requestedBy: caller.personId,
        }),
    );
  } catch (error) {
    throw agreementProblem(error);
  }
}
