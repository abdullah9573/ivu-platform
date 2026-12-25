import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { ProposeRoyaltyRuleRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type IdempotencyRequest,
} from '../../platform/index.js';
import { signedAgreementFor } from '../../platform/db/testing/agreement-fixtures.js';
import { checkCrossTenantIsolation } from '../../platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  registerFakePerson,
} from '../../platform/db/testing/identity-fixtures.js';
import { createTestClients } from '../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import { decideRoyaltyRule, proposeRoyaltyRule } from './royalties/application/royalty-rules.js';
import { royaltySplit } from './royalties/domain/royalty-split.js';
import { royaltyTermsInForce } from './royalties/infrastructure/royalty-rule-store.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// Royalty rules against the real database (Milestone 2 task 20 "Done
// when"; FINF-01, FINF-02; AGENTS.md section 4 "Money is exact", "Retries
// are safe", "Tenant walls", "History that matters is append-only"). A rule
// is proposed by an HQ finance officer and approved by an HQ finance
// approver; nobody else may do either, in the route's code or the database;
// an approved rule never changes, so a later version leaves the terms of
// earlier days as they were; the stored terms give the SRS illustration.
// Rates and amounts are fake samples (Q-10: finance sends the real ones).
// scratch_royalty_rules is used only by this file.

const DB = 'scratch_royalty_rules';
const day = (offset: number): string =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: unknown };
      return { status: error.getStatus(), code: body.code };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

/** The SQLSTATE or the fixed `finance.*` code of a refused statement. */
function refusalOf(error: Error): string | undefined {
  const cause = (error.cause ?? error) as { code?: string; message?: string };
  return /^(finance\.[a-z_]+):/.exec(cause.message ?? '')?.[1] ?? cause.code;
}

describe('royalty rules (M2-20, FINF-01, FINF-02)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let runbookA: string;
  let runbookB: string;

  function idem(): IdempotencyRequest {
    const key = `test-${randomUUID()}`;
    return {
      key,
      route: 'POST /v1/royalty-rules/{franchiseTenantId}/versions',
      requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: key }),
    };
  }

  /** An HQ write; HQ roles inherit down, so the scope holds the franchise too. */
  function hq(personId: string, franchise: string): FinanceWriteRequest {
    return {
      caller: { personId, tenantIds: [HQ_TENANT_ID, franchise] },
      tenantId: HQ_TENANT_ID,
      idempotency: idem(),
    };
  }

  function asApi<T>(
    personId: string,
    tenantIds: readonly string[],
    work: (tx: ContextTransaction) => Promise<T>,
  ): Promise<T> {
    return withTransactionContext(api.writer, { tenantIds, personId, scopeAll: false }, work);
  }

  /** A person with an approved grant of `roleCode` on `tenantId` (bootstrap runbook). */
  async function staff(tenantId: string, roleCode: string): Promise<string> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(roleCode));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [tenantId, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: runbookA,
      approvedBy: runbookB,
    });
    return person.personId;
  }

  /** A franchise with a signed agreement running to `expiresOn` (default: the end of 2099). */
  async function franchise(
    expiresOn?: string,
  ): Promise<{ readonly tenantId: string; readonly versionId: string }> {
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${randomUUID().slice(0, 6)}`,
    );
    const versionId = await signedAgreementFor(DB, tenantId, {
      programVersionIds: [],
      ...(expiresOn === undefined ? {} : { expiresOn }),
    });
    return { tenantId, versionId };
  }

  async function auditCount(targetId: string, action: string): Promise<number> {
    const { rows } = await sealer.writerPool.query(
      `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND target_id = $2 AND action = $3`,
      [HQ_TENANT_ID, targetId, action],
    );
    return rows.length;
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    runbookA = (await registerFakePerson(api, keyStore, fakeEmail('runbook-a'))).personId;
    runbookB = (await registerFakePerson(api, keyStore, fakeEmail('runbook-b'))).personId;
  }, 120_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close()]);
  });

  it('needs an HQ finance officer to propose and a different HQ finance approver to approve', async () => {
    const { tenantId, versionId } = await franchise();
    const officer = await staff(HQ_TENANT_ID, 'hq_finance_officer');
    const approver = await staff(HQ_TENANT_ID, 'hq_finance_approver');
    // The franchise's own officer holds finance.fee.manage, but only there.
    const localOfficer = await staff(tenantId, 'finance_officer');
    const body: ProposeRoyaltyRuleRequest = {
      agreementVersionId: versionId,
      effectiveFrom: day(2),
      basis: 'net_receipts',
      rateBp: 1000,
      roundingMode: 'half_up',
      collectionParty: 'hq',
    };

    expect(
      await problemOf(proposeRoyaltyRule(api.writer, hq(approver, tenantId), tenantId, body)),
    ).toEqual({ status: 403, code: 'finance.royalty_rules_permission' });
    // The database refuses it even when a route bug hands over HQ scope.
    expect(
      await problemOf(proposeRoyaltyRule(api.writer, hq(localOfficer, tenantId), tenantId, body)),
    ).toEqual({ status: 403, code: 'finance.royalty_rules_permission' });
    for (const wrong of [
      { effectiveFrom: day(0) },
      { agreementVersionId: randomUUID() },
      { effectiveFrom: '2100-01-01' },
    ]) {
      const { status, code } = await problemOf(
        proposeRoyaltyRule(api.writer, hq(officer, tenantId), tenantId, { ...body, ...wrong }),
      );
      expect(status).toBe(422);
      expect(['finance.royalty_rule_backdated', 'finance.royalty_agreement_invalid']).toContain(
        code,
      );
    }
    // A rate and an amount together: the database refuses it too.
    expect(
      await asApi(officer, [HQ_TENANT_ID, tenantId], (tx) =>
        tx.execute(
          sql`INSERT INTO finance.royalty_rules (tenant_id, franchise_tenant_id,
                agreement_version_id, agreement_expires_on, effective_from, basis, rate_bp,
                amount_minor, currency, collection_party)
              VALUES (${HQ_TENANT_ID}::uuid, ${tenantId}::uuid, ${versionId}::uuid,
                      DATE '2099-12-31', ${day(2)}::date, 'net_receipts', 1000, 5000, 'XTS',
                      'hq')`,
        ),
      ).then(() => 'inserted', refusalOf),
    ).toBe('23514');

    const request = hq(officer, tenantId);
    const proposed = await proposeRoyaltyRule(api.writer, request, tenantId, body);
    expect(proposed.rule).toMatchObject({
      franchiseTenantId: tenantId,
      agreementVersionId: versionId,
      versionNo: 1,
      basis: 'net_receipts',
      rateBp: 1000,
      amountMinor: null,
      status: 'proposed',
      proposedBy: officer,
    });
    // A retried request returns the same rule (SRS §19).
    const replay = await proposeRoyaltyRule(api.writer, request, tenantId, body);
    expect(replay.rule.id).toBe(proposed.rule.id);
    expect(
      await problemOf(proposeRoyaltyRule(api.writer, hq(officer, tenantId), tenantId, body)),
    ).toEqual({ status: 409, code: 'finance.royalty_rule_pending' });

    expect(
      await problemOf(
        decideRoyaltyRule(api.writer, hq(officer, tenantId), proposed.rule.id, 'approve'),
      ),
    ).toEqual({ status: 403, code: 'finance.royalty_rules_permission' });
    const approved = await decideRoyaltyRule(
      api.writer,
      hq(approver, tenantId),
      proposed.rule.id,
      'approve',
    );
    expect(approved.rule).toMatchObject({ status: 'approved', decidedBy: approver });
    expect(
      await problemOf(
        decideRoyaltyRule(api.writer, hq(approver, tenantId), proposed.rule.id, 'reject'),
      ),
    ).toEqual({ status: 409, code: 'finance.royalty_rule_decided' });
    expect(await auditCount(proposed.rule.id, 'finance.royalty_rule.proposed')).toBe(1);
    expect(await auditCount(proposed.rule.id, 'finance.royalty_rule.approved')).toBe(1);
  });

  it('never changes an approved rule, so earlier days keep their terms (FINF-01)', async () => {
    // The agreement ends in 60 days: no terms are in force after that.
    const { tenantId, versionId } = await franchise(day(60));
    const officer = await staff(HQ_TENANT_ID, 'hq_finance_officer');
    const approver = await staff(HQ_TENANT_ID, 'hq_finance_approver');
    const scope = [HQ_TENANT_ID, tenantId];
    const approve = async (body: ProposeRoyaltyRuleRequest): Promise<string> => {
      const proposed = await proposeRoyaltyRule(api.writer, hq(officer, tenantId), tenantId, body);
      await decideRoyaltyRule(api.writer, hq(approver, tenantId), proposed.rule.id, 'approve');
      return proposed.rule.id;
    };
    const first = await approve({
      agreementVersionId: versionId,
      effectiveFrom: day(2),
      basis: 'net_receipts',
      rateBp: 1000,
      roundingMode: 'half_up',
      collectionParty: 'hq',
    });

    // Only the status column may be written, and only forward.
    for (const change of [
      sql`UPDATE finance.royalty_rules r SET rate_bp = 500 WHERE r.id = ${first}::uuid`,
      sql`UPDATE finance.royalty_rules r SET status = 'proposed' WHERE r.id = ${first}::uuid`,
      sql`DELETE FROM finance.royalty_rules r WHERE r.id = ${first}::uuid`,
    ]) {
      const refusal = await asApi(approver, scope, (tx) => tx.execute(change)).then(
        () => 'changed',
        refusalOf,
      );
      expect(['42501', 'finance.status_step_invalid']).toContain(refusal);
    }

    // A later version with another rate and the franchise collecting.
    const second = await approve({
      agreementVersionId: versionId,
      effectiveFrom: day(30),
      basis: 'per_student',
      amountMinor: '5000',
      currency: 'XTS',
      roundingMode: 'half_up',
      collectionParty: 'franchise',
    });
    const inForce = (on: string) =>
      asApi(approver, scope, (tx) => royaltyTermsInForce(tx, tenantId, on));
    expect(await inForce(day(1))).toBeNull();
    const early = await inForce(day(29));
    expect(early).toMatchObject({ ruleId: first, basis: 'net_receipts', rateBp: 1000 });
    expect(await inForce(day(30))).toMatchObject({
      ruleId: second,
      basis: 'per_student',
      amountMinor: 5000n,
      currency: 'XTS',
      collectionParty: 'franchise',
    });
    // In force up to the agreement's last day, and never after it.
    expect(await inForce(day(60))).toMatchObject({ ruleId: second, agreementVersionId: versionId });
    expect(await inForce(day(61))).toBeNull();

    // The stored terms give the SRS illustration: 1,000 less a 100 refund,
    // 10% royalty = 90, franchise share 810.
    expect(
      royaltySplit(early!, {
        eligibleBaseMinor: 1000n - 100n,
        studentCount: 0,
        currency: 'XTS',
      }),
    ).toEqual({
      eligibleBaseMinor: 900n,
      royaltyMinor: 90n,
      franchiseShareMinor: 810n,
      owedBy: 'hq',
      owedMinor: 810n,
    });
  });

  it('keeps each franchise to its own royalty rules for every login role (TEN-01)', async () => {
    const officer = await staff(HQ_TENANT_ID, 'hq_finance_officer');
    const franchises = [await franchise(), await franchise()];
    for (const { tenantId, versionId } of franchises) {
      await proposeRoyaltyRule(api.writer, hq(officer, tenantId), tenantId, {
        agreementVersionId: versionId,
        effectiveFrom: day(5),
        basis: 'fixed',
        amountMinor: '20000',
        currency: 'XTS',
        roundingMode: 'half_up',
        collectionParty: 'hq',
      });
    }
    const violations = await checkCrossTenantIsolation({
      database: DB,
      table: 'finance.royalty_rules',
      tenantColumn: 'franchise_tenant_id',
      own: franchises[0]!.tenantId,
      other: franchises[1]!.tenantId,
      readers: ['app_api'],
      updateColumn: 'status',
    });
    expect(violations).toEqual([]);
  });
});
