import { ConflictException, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { withTransactionContext, type Database } from '../../../../platform/index.js';
import {
  DELIVERY_MODES,
  checkEnrollmentGate,
  type DeliveryMode,
} from '../../../compliance/index.js';
import { structureContext } from '../../academic-structure/application/structure-access.js';
import { enrollmentGateRequest } from '../../students/domain/student-rules.js';
import type { TransferWrite } from './transfer-access.js';

// The enrollment gate of a transfer (Milestone 1 task 16 and 30; HEF-01;
// milestone rule "Enrollment only through the gate"): activity `enrol` for
// the receiving franchise, run at the request and again at the approval,
// each only for a new key. A refusal is audited by the gate.

function isDeliveryMode(value: string): value is DeliveryMode {
  return (DELIVERY_MODES as readonly string[]).includes(value);
}

/**
 * The enrollment gate for the receiving franchise (task 16, activity
 * `enrol`): the program version and the authorization's country and mode
 * of the student's program enrollment. A refusal is audited by the gate
 * (HEF-01 "deny and log") and answers 409 with its code; on success the
 * authorization that allows it is returned.
 */
export async function receivingGate(
  db: Database,
  request: TransferWrite,
  programEnrollmentId: string,
  toTenantId: string,
): Promise<string> {
  const context = structureContext(request.caller);
  const facts = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      program_version_id: string;
      country_code: string;
      delivery_mode: string;
    }>(
      sql`SELECT f.program_version_id::text, f.country_code, f.delivery_mode
            FROM sis.transfer_gate_facts(${programEnrollmentId}::uuid) f`,
    );
    return result.rows[0];
  });
  if (facts === undefined) throw new NotFoundException();
  if (!isDeliveryMode(facts.delivery_mode)) {
    throw new ConflictException({ code: 'sis.gate_required' });
  }
  const decision = await checkEnrollmentGate(
    db,
    { context, actor: { type: 'person', id: request.caller.personId } },
    enrollmentGateRequest({
      tenantId: toTenantId,
      programVersionId: facts.program_version_id,
      countryCode: facts.country_code,
      deliveryMode: facts.delivery_mode,
    }),
  );
  if (!decision.allowed) throw new ConflictException({ code: decision.reasonCode });
  return decision.programAuthorizationId;
}
