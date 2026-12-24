import type { RoyaltyRule } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, type ContextTransaction } from '../../../../platform/index.js';
import type { RoyaltyTerms } from '../domain/royalty-split.js';

// Reads of finance.royalty_rules (Milestone 2 task 20), always on the HQ
// tenant and under the caller's RLS scope. Money leaves the database as
// text and becomes a string of minor units (contracts) or a bigint (money
// rules), never a JavaScript number (D5).

interface RuleRow extends Record<string, unknown> {
  id: string;
  franchise_tenant_id: string;
  agreement_version_id: string;
  agreement_expires_on: string;
  version_no: number;
  effective_from: string;
  basis: RoyaltyRule['basis'];
  rate_bp: number | null;
  amount_minor: string | null;
  currency: string | null;
  rounding_mode: RoyaltyRule['roundingMode'];
  collection_party: RoyaltyRule['collectionParty'];
  status: RoyaltyRule['status'];
  proposed_by: string;
  decided_by: string | null;
}

const RULE_COLUMNS = sql`r.id::text, r.franchise_tenant_id::text, r.agreement_version_id::text,
  r.agreement_expires_on::text, r.version_no, r.effective_from::text, r.basis, r.rate_bp, r.amount_minor::text, r.currency,
  r.rounding_mode, r.collection_party, r.status, r.proposed_by::text, r.decided_by::text`;

function toRule(row: RuleRow): RoyaltyRule {
  return {
    id: row.id,
    franchiseTenantId: row.franchise_tenant_id,
    agreementVersionId: row.agreement_version_id,
    agreementExpiresOn: row.agreement_expires_on,
    versionNo: row.version_no,
    effectiveFrom: row.effective_from,
    basis: row.basis,
    rateBp: row.rate_bp,
    amountMinor: row.amount_minor,
    currency: row.currency,
    roundingMode: row.rounding_mode,
    collectionParty: row.collection_party,
    status: row.status,
    proposedBy: row.proposed_by,
    decidedBy: row.decided_by,
  };
}

/** One rule version on the HQ tenant, or undefined when not visible. */
export async function selectRoyaltyRule(
  tx: ContextTransaction,
  ruleId: string,
): Promise<RoyaltyRule | undefined> {
  const result = await tx.execute<RuleRow>(
    sql`SELECT ${RULE_COLUMNS} FROM finance.royalty_rules r
         WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${ruleId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRule(row);
}

/** Up to `limit` rule versions of a franchise after the cursor id, in id order. */
export async function selectRoyaltyRules(
  tx: ContextTransaction,
  franchiseTenantId: string,
  after: string | null,
  limit: number,
): Promise<RoyaltyRule[]> {
  const result = await tx.execute<RuleRow>(
    sql`SELECT ${RULE_COLUMNS} FROM finance.royalty_rules r
         WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid
           AND r.franchise_tenant_id = ${franchiseTenantId}::uuid
           AND (${after}::uuid IS NULL OR r.id > ${after}::uuid)
         ORDER BY r.id
         LIMIT ${limit}`,
  );
  return result.rows.map(toRule);
}

/** The approved terms in force for a franchise on a day, with their ids. */
export interface RoyaltyTermsInForce extends RoyaltyTerms {
  readonly ruleId: string;
  readonly agreementVersionId: string;
}

interface InForceRow extends Record<string, unknown> {
  rule_id: string;
  agreement_version_id: string;
  basis: RoyaltyTerms['basis'];
  rate_bp: number | null;
  amount_minor: string | null;
  currency: string | null;
  rounding_mode: RoyaltyTerms['roundingMode'];
  collection_party: RoyaltyTerms['collectionParty'];
}

/**
 * The approved royalty terms of a franchise in force on a civil day
 * (finance.royalty_rule_in_force()), or null, also after the last day of
 * the rule's agreement version: there is no default, so a settlement or
 * royalty invoice without terms must be refused (tasks 22, 46).
 */
export async function royaltyTermsInForce(
  tx: ContextTransaction,
  franchiseTenantId: string,
  on: string,
): Promise<RoyaltyTermsInForce | null> {
  const result = await tx.execute<InForceRow>(
    sql`SELECT f.rule_id::text, f.agreement_version_id::text, f.basis, f.rate_bp,
               f.amount_minor::text, f.currency, f.rounding_mode, f.collection_party
          FROM finance.royalty_rule_in_force(${franchiseTenantId}::uuid, ${on}::date) f`,
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    ruleId: row.rule_id,
    agreementVersionId: row.agreement_version_id,
    basis: row.basis,
    rateBp: row.rate_bp,
    amountMinor: row.amount_minor === null ? null : BigInt(row.amount_minor),
    currency: row.currency,
    roundingMode: row.rounding_mode,
    collectionParty: row.collection_party,
  };
}
