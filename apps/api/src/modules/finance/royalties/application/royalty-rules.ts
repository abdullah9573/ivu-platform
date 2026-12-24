import type {
  ListRoyaltyRulesQuery,
  ProposeRoyaltyRuleRequest,
  RoyaltyRule,
  RoyaltyRulePage,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  decodeIdCursor,
  pageOf,
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { signedAgreementTerm } from '../../../franchise/index.js';
import {
  auditFinanceWrite,
  financeContext,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { RoyaltyError } from '../domain/royalty-error.js';
import { royaltyTermsValid } from '../domain/royalty-split.js';
import { selectRoyaltyRule, selectRoyaltyRules } from '../infrastructure/royalty-rule-store.js';
import {
  royaltyProblem,
  royaltyRead,
  royaltyRefusalsMapped,
  royaltyWrite,
} from './royalty-access.js';

// The royalty rules of a franchise (Milestone 2 task 20; FINF-01, FINF-02;
// decision log 2026-12-17 and 2026-12-25). Each version is a row on the HQ
// tenant keyed by the franchise and tied to one of its signed agreement
// versions: an HQ finance officer (`finance.fee.manage` on HQ) proposes it,
// effective tomorrow or later and inside the agreement's term, and an HQ
// finance approver (`finance.fee.approve` on HQ) approves or rejects it
// after a fresh step-up, never the proposer (the guard checks the codes and
// the two people again). An approved version never changes.

/** Reads one rule version on the HQ tenant (404 when not visible). */
export async function readRoyaltyRule(
  db: Database,
  caller: FinanceCaller,
  ruleId: string,
): Promise<RoyaltyRule> {
  const rule = await royaltyRead(db, caller, (tx) => selectRoyaltyRule(tx, ruleId));
  if (rule === undefined) throw royaltyProblem(new RoyaltyError('finance.royalty_rule_not_found'));
  return rule;
}

/** One page of a franchise's rule versions, in id order. */
export async function listRoyaltyRules(
  db: Database,
  caller: FinanceCaller,
  franchiseTenantId: string,
  query: ListRoyaltyRulesQuery,
): Promise<RoyaltyRulePage> {
  const after = query.cursor === undefined ? null : decodeIdCursor(query.cursor);
  const rules = await royaltyRead(db, caller, (tx) =>
    selectRoyaltyRules(tx, franchiseTenantId, after, query.limit + 1),
  );
  return pageOf(rules, query.limit);
}

/** A proposed, decided or replayed rule version. */
export interface RoyaltyRuleOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly rule: RoyaltyRule;
}

/**
 * Refuses terms that do not fit their basis, and an agreement version that
 * is not a signed version of the franchise or whose term does not hold the
 * first day; answers the term's last day, which the rule keeps (it is not in
 * force after it). The agreement is read from franchise in a transaction of
 * its own and the caller's scope (D9).
 */
async function checkProposal(
  db: Database,
  caller: FinanceCaller,
  franchiseTenantId: string,
  body: ProposeRoyaltyRuleRequest,
): Promise<string> {
  const terms = {
    basis: body.basis,
    rateBp: body.rateBp ?? null,
    amountMinor: body.amountMinor === undefined ? null : BigInt(body.amountMinor),
    currency: body.currency ?? null,
    roundingMode: body.roundingMode,
    collectionParty: body.collectionParty,
  };
  if (!royaltyTermsValid(terms)) throw new RoyaltyError('finance.royalty_terms_invalid');
  const term = await withTransactionContext(db, financeContext(caller), (tx) =>
    signedAgreementTerm(tx, franchiseTenantId, body.agreementVersionId),
  );
  if (
    term === null ||
    body.effectiveFrom < term.effectiveFrom ||
    body.effectiveFrom > term.expiresOn
  ) {
    throw new RoyaltyError('finance.royalty_agreement_invalid');
  }
  return term.expiresOn;
}

/**
 * Proposes a new version of a franchise's royalty terms (the request's book
 * is the HQ tenant). The guard refuses a caller without `finance.fee.manage`
 * on HQ, a backdated version and a rule for HQ itself; one open proposal
 * per franchise.
 */
export async function proposeRoyaltyRule(
  db: Database,
  request: FinanceWriteRequest,
  franchiseTenantId: string,
  body: ProposeRoyaltyRuleRequest,
): Promise<RoyaltyRuleOutcome> {
  const agreementExpiresOn = await royaltyRefusalsMapped(() =>
    checkProposal(db, request.caller, franchiseTenantId, body),
  );
  const outcome = await royaltyWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.royalty_rule' },
    async (tx) => {
      // One open proposal per franchise (the unique index is the backstop).
      const open = await tx.execute<{ one: number }>(
        sql`SELECT 1 AS one FROM finance.royalty_rules r
             WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid
               AND r.franchise_tenant_id = ${franchiseTenantId}::uuid AND r.status = 'proposed'`,
      );
      if (open.rows.length > 0) throw new RoyaltyError('finance.royalty_rule_pending');
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.royalty_rules
                (tenant_id, franchise_tenant_id, agreement_version_id, agreement_expires_on,
                 effective_from, basis, rate_bp, amount_minor, currency, rounding_mode,
                 collection_party)
              VALUES (${HQ_TENANT_ID}::uuid, ${franchiseTenantId}::uuid,
                      ${body.agreementVersionId}::uuid, ${agreementExpiresOn}::date,
                      ${body.effectiveFrom}::date,
                      ${body.basis}, ${body.rateBp ?? null}::integer,
                      ${body.amountMinor ?? null}::bigint, ${body.currency ?? null}::text,
                      ${body.roundingMode}, ${body.collectionParty})
              RETURNING id::text AS id`,
      );
      const ruleId = inserted.rows[0]!.id;
      await auditFinanceWrite(tx, request, {
        action: 'finance.royalty_rule.proposed',
        targetType: 'finance.royalty_rule',
        targetId: ruleId,
      });
      return { id: ruleId, value: undefined };
    },
  );
  return { outcome, rule: await readRoyaltyRule(db, request.caller, resourceIdOf(outcome)) };
}

/**
 * Approves or rejects a proposed rule version: an HQ finance approver after
 * a fresh step-up; the guard refuses the proposer, a caller without
 * `finance.fee.approve` on HQ and an approval on or after its first day.
 */
export async function decideRoyaltyRule(
  db: Database,
  request: FinanceWriteRequest,
  ruleId: string,
  action: 'approve' | 'reject',
): Promise<RoyaltyRuleOutcome> {
  const outcome = await royaltyWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.royalty_rule' },
    async (tx) => {
      const row = (
        await tx.execute<{ status: string }>(
          sql`SELECT r.status FROM finance.royalty_rules r
               WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${ruleId}::uuid
               FOR UPDATE`,
        )
      ).rows[0];
      if (row === undefined) throw new RoyaltyError('finance.royalty_rule_not_found');
      if (row.status !== 'proposed') throw new RoyaltyError('finance.royalty_rule_decided');
      const status = action === 'approve' ? 'approved' : 'rejected';
      await tx.execute(
        sql`UPDATE finance.royalty_rules r SET status = ${status}
             WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${ruleId}::uuid`,
      );
      await auditFinanceWrite(tx, request, {
        action: `finance.royalty_rule.${status}`,
        targetType: 'finance.royalty_rule',
        targetId: ruleId,
      });
      return { id: ruleId, value: undefined };
    },
  );
  return { outcome, rule: await readRoyaltyRule(db, request.caller, resourceIdOf(outcome)) };
}
