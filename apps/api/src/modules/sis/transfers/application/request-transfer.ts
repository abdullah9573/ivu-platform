import { type RequestTransferRequest, type Transfer } from '@ivu/contracts';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, type Database } from '../../../../platform/index.js';
import { structureContext } from '../../academic-structure/application/structure-access.js';
import { isReplay, mapped, type TransferChange, type TransferWrite } from './transfer-access.js';
import { receivingGate } from './transfer-gate.js';
import { hqWrite } from './transfer-writes.js';

// Requesting a student transfer (Milestone 1 task 30; OPS-06; owner
// decision 2026-12-19): the HQ registrar, for an active program
// enrollment, to another franchise, through the enrollment gate.

/**
 * The registrar requests a transfer of an active program enrollment to
 * another franchise: the gate for the receiving franchise first (a new key
 * only), then the definer, which also refuses the registrar's own record.
 */
export function requestTransfer(
  db: Database,
  request: TransferWrite,
  body: RequestTransferRequest,
): Promise<TransferChange<Transfer>> {
  return mapped(async () => {
    if (!(await isReplay(db, structureContext(request.caller), request, HQ_TENANT_ID))) {
      await receivingGate(db, request, body.programEnrollmentId, body.toTenantId);
    }
    return hqWrite(db, request, 201, async (tx, correlationId) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT sis.request_transfer(${body.programEnrollmentId}::uuid,
                                        ${body.toTenantId}::uuid,
                                        ${correlationId}::uuid)::text AS id`,
      );
      const id = result.rows[0]?.id;
      if (id === undefined) throw new NotFoundException();
      return id;
    });
  });
}
