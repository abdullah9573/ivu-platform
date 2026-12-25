import * as z from 'zod';
import { CurrencyCodeSchema } from '../common/money.js';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Royalty rules and the revenue split of a franchise (Milestone 2 task 20;
// FINF-01, FINF-02; decision log 2026-12-17 on the net-receipts basis). An
// HQ finance officer proposes a version of a franchise's royalty terms under
// one of its signed agreement versions, effective tomorrow or later; an HQ
// finance approver approves or rejects it after a fresh step-up, never the
// proposer. An approved version never changes: a change is a new version
// from a later day, so settlements and invoices keep their terms.
//
// Money is minor units as a string of digits plus a currency code.

const UUID = z.uuid();
/** A civil date, `YYYY-MM-DD`. */
const DateSchema = z.iso.date();
/** A positive amount in minor units (at most 15 digits, as the ledger takes). */
const PositiveMinorSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,14}$/, 'positive minor units, as a string');
/** A share in basis points (10000 = 100 %). */
const RateBpSchema = z.number().int().min(0).max(10000);

/**
 * What the royalty is computed on: net receipts (cash collected less the
 * tax inside it, refunds and lost chargebacks; the default), recognised
 * revenue, an amount per counted student, or a fixed amount per period.
 */
export const RoyaltyBasisSchema = z.enum([
  'net_receipts',
  'recognised_revenue',
  'per_student',
  'fixed',
]);
/** Who collects tuition from students (FINF-02 "collection party"). */
export const CollectionPartySchema = z.enum(['hq', 'franchise']);
/** How the royalty is rounded to minor units, once on the period total. */
export const RoyaltyRoundingModeSchema = z.enum(['half_up', 'half_even']);

/** Path of a franchise's royalty rules. */
export const RoyaltyRulesParamsSchema = z.strictObject({ franchiseTenantId: UUID });
/** Path of the routes on one royalty rule version. */
export const RoyaltyRuleParamsSchema = z.strictObject({ ruleId: UUID });

const RATE_BASES = new Set(['net_receipts', 'recognised_revenue']);

/**
 * Body of POST /v1/royalty-rules/{franchiseTenantId}/versions. The two rate
 * bases take `rateBp` and no amount; `per_student` and `fixed` take an
 * amount and no rate. Values come from finance (Q-10).
 */
export const ProposeRoyaltyRuleRequestSchema = z
  .strictObject({
    agreementVersionId: UUID,
    effectiveFrom: DateSchema,
    basis: RoyaltyBasisSchema.default('net_receipts'),
    rateBp: RateBpSchema.optional(),
    amountMinor: PositiveMinorSchema.optional(),
    currency: CurrencyCodeSchema.optional(),
    roundingMode: RoyaltyRoundingModeSchema.default('half_up'),
    collectionParty: CollectionPartySchema,
  })
  .refine(
    (body) =>
      RATE_BASES.has(body.basis)
        ? body.rateBp !== undefined && body.amountMinor === undefined && body.currency === undefined
        : body.rateBp === undefined &&
          body.amountMinor !== undefined &&
          body.currency !== undefined,
    { message: 'a rate basis takes rateBp only; an amount basis takes amountMinor and currency' },
  );

/** Body of POST /v1/royalty-rule-versions/{ruleId}/decision. */
export const DecideRoyaltyRuleRequestSchema = z.strictObject({
  action: z.enum(['approve', 'reject']),
});

/** One version of a franchise's royalty terms. */
export const RoyaltyRuleSchema = z.strictObject({
  id: UUID,
  franchiseTenantId: UUID,
  agreementVersionId: UUID,
  /** The agreement version's last day; the rule is not in force after it. */
  agreementExpiresOn: DateSchema,
  versionNo: z.number().int().min(1),
  effectiveFrom: DateSchema,
  basis: RoyaltyBasisSchema,
  rateBp: RateBpSchema.nullable(),
  amountMinor: PositiveMinorSchema.nullable(),
  currency: CurrencyCodeSchema.nullable(),
  roundingMode: RoyaltyRoundingModeSchema,
  collectionParty: CollectionPartySchema,
  status: z.enum(['proposed', 'approved', 'rejected']),
  proposedBy: UUID,
  decidedBy: UUID.nullable(),
});

/** Query of GET /v1/royalty-rules/{franchiseTenantId}/versions. */
export const ListRoyaltyRulesQuerySchema = PageQuerySchema;

/** One page of a franchise's royalty rule versions, in id order. */
export const RoyaltyRulePageSchema = pageSchema(RoyaltyRuleSchema);

/** What the royalty is computed on. */
export type RoyaltyBasis = z.infer<typeof RoyaltyBasisSchema>;
/** Who collects tuition from students. */
export type CollectionParty = z.infer<typeof CollectionPartySchema>;
/** How the royalty is rounded. */
export type RoyaltyRoundingMode = z.infer<typeof RoyaltyRoundingModeSchema>;
/** Path of a franchise's royalty rules. */
export type RoyaltyRulesParams = z.infer<typeof RoyaltyRulesParamsSchema>;
/** Path of one royalty rule version. */
export type RoyaltyRuleParams = z.infer<typeof RoyaltyRuleParamsSchema>;
/** Body of a royalty rule proposal (defaults applied). */
export type ProposeRoyaltyRuleRequest = z.infer<typeof ProposeRoyaltyRuleRequestSchema>;
/** Body of a royalty rule decision. */
export type DecideRoyaltyRuleRequest = z.infer<typeof DecideRoyaltyRuleRequestSchema>;
/** One royalty rule version. */
export type RoyaltyRule = z.infer<typeof RoyaltyRuleSchema>;
/** Query of the royalty rule list. */
export type ListRoyaltyRulesQuery = z.infer<typeof ListRoyaltyRulesQuerySchema>;
/** One page of royalty rule versions. */
export type RoyaltyRulePage = z.infer<typeof RoyaltyRulePageSchema>;
