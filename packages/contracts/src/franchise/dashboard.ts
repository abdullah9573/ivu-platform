import * as z from 'zod';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';
import { TenantStatusSchema } from '../tenancy/tenants.js';
import { AgreementStatusSchema, TerritoryExclusivitySchema } from './agreements.js';

// The franchise dashboard (Milestone 1 task 34; SRS OPS-01 "Show territory,
// contract status, enrollment funnel, active learners, fees, royalties,
// compliance, support tickets and service metrics scoped to authorized
// entities", §27 `GET /v1/franchises/{id}/dashboard`). One read for the
// centre portal's dashboard (task 41, screen design 07 page 01): the
// header, "Up next", the figure tiles, "Students this month", the monthly
// statement and "At the centre this week".
//
// Every figure is the franchise's own: read in the caller's server-side
// scope narrowed to the franchise in the path, through each module's own
// interface (no cross-schema joins, D9). Counts only, never a person:
// safeguarding cases, sensitive helpdesk cases, complaints and appeals are
// never counted. Months and weeks are civil dates in the franchise's time
// zone (D7). Money is minor units as a string of digits per currency, never
// a number (D5). Later-phase parts of the design (royalties and the
// franchise's share, FINF, Phase 2; satisfaction and quality, OPS-11,
// Phase 2; centre events and rooms, OPS-04, Phase 4; exam sessions, Phase
// 3) are not in this response: the portal shows them as "coming later".

const UUID = z.uuid();
const CIVIL_DATE = z.iso.date();
const INSTANT = z.iso.datetime({ offset: true });
const MONTH = z.string().regex(/^[0-9]{4}-(?:0[1-9]|1[0-2])$/);
const COUNT = z.number().int().min(0);

/** Path of the dashboard: the franchise tenant. */
export const FranchiseDashboardParamsSchema = z.strictObject({ tenantId: UUID });

/** The franchise's agreement as the header shows it ("Active · contract to Jun 2028"). */
export const DashboardContractSchema = z.strictObject({
  status: AgreementStatusSchema,
  /** The signed version in force today; null before the first signature. */
  effectiveFrom: CIVIL_DATE.nullable(),
  expiresOn: CIVIL_DATE.nullable(),
  /** From this day the renewal is due (FMS-06 renewal notice). */
  renewalNoticeOn: CIVIL_DATE.nullable(),
});

/** One territory right in force now (FMS-03). */
export const DashboardTerritorySchema = z.strictObject({
  countryCode: z.string(),
  areaCode: z.string(),
  name: z.string(),
  exclusivity: TerritoryExclusivitySchema,
});

/**
 * What needs the franchise's attention, as codes the portal words itself:
 * a staff member without a current passed training (OPS-05), a staff check
 * that expires within 30 days or has expired, a reopened onboarding
 * checklist item (FMS-07), the agreement's renewal notice day reached
 * (FMS-06), support tickets past a time limit (OPS-09).
 */
export const DashboardAttentionCodeSchema = z.enum([
  'staff_training_missing',
  'staff_checks_expired',
  'staff_checks_expiring',
  'onboarding_tasks_reopened',
  'contract_renewal_due',
  'tickets_past_time_limit',
]);

/** One "Up next" item; the list is ordered, the first is the one to show. */
export const DashboardAttentionSchema = z.strictObject({
  code: DashboardAttentionCodeSchema,
  count: COUNT,
  /** The earliest day it is due, when it has one. */
  dueOn: CIVIL_DATE.nullable(),
});

/** The figure tiles. */
export const DashboardFiguresSchema = z.strictObject({
  /** Active program enrollments made through the franchise, of students linked to it now. */
  activeLearners: COUNT,
  /** Active learners now minus those active at the start of the month; may be negative. */
  activeLearnersChange: z.number().int(),
  /** Program enrollments made through the franchise this month. */
  newEnrolments: COUNT,
  /** Open non-sensitive support tickets the franchise handles. */
  openTickets: COUNT,
  /** Of those, past their first-response or resolution time limit (OPS-09). */
  ticketsPastTimeLimit: COUNT,
});

/** "Students this month": each stage counted on the day it happened this month. */
export const DashboardFunnelSchema = z.strictObject({
  /** Leads recorded this month (OPS-02). */
  enquiries: COUNT,
  /** Applications submitted this month and handled by the franchise. */
  applied: COUNT,
  /** Offers IVU issued this month for the franchise's applicants (CMS-ADM-04). */
  offers: COUNT,
  /** Program enrollments made through the franchise this month (CMS-ADM-05). */
  enrolled: COUNT,
});

/** One currency of the statement. */
export const DashboardStatementTotalSchema = z.strictObject({
  currency: CurrencyCodeSchema,
  /** Issued invoices dated in the month: lines plus taxes. */
  invoicedMinor: MinorUnitsSchema,
  /** Issued credit notes dated in the month: lines plus taxes. */
  creditedMinor: MinorUnitsSchema,
  /** Succeeded payments dated in the month. */
  collectedMinor: MinorUnitsSchema,
  /** Succeeded refunds dated in the month (CMS-FIN-03, task 54). */
  refundedMinor: MinorUnitsSchema,
});

/**
 * Last month's statement of the franchise's own book (CMS-FIN-06 figures,
 * OPS-01 "fees"). Royalties and the franchise's share are Phase 2
 * settlements (FINF-01..07). Tuition HQ collects into its own book for the
 * franchise's students (Q-8) is not in it yet (task 66).
 */
export const DashboardStatementSchema = z.strictObject({
  month: MONTH,
  /** Whose book the totals are from. */
  book: z.literal('franchise'),
  /** One entry per currency with any amount; empty when nothing happened. */
  totals: z.array(DashboardStatementTotalSchema).max(20),
});

/** What happens at the franchise in the next seven days. */
export const DashboardWeekEventCodeSchema = z.enum([
  /** The franchise's students whose program starts that day. */
  'students_start',
  /** Offers to the franchise's applicants whose reply is due that day. */
  'offer_replies_due',
  /** Current staff checks that expire that day (OPS-05). */
  'staff_checks_expire',
]);

/** One day's event, counted. */
export const DashboardWeekEventSchema = z.strictObject({
  date: CIVIL_DATE,
  code: DashboardWeekEventCodeSchema,
  count: z.number().int().min(1),
});

/** Response of GET /v1/franchises/{tenantId}/dashboard. */
export const FranchiseDashboardSchema = z.strictObject({
  tenantId: UUID,
  name: z.string(),
  status: TenantStatusSchema,
  /** The franchise's time zone: every month, week and date below is a civil date in it. */
  timezone: z.string(),
  asOf: INSTANT,
  /** The month the figures and the funnel count. */
  month: MONTH,
  contract: DashboardContractSchema.nullable(),
  territories: z.array(DashboardTerritorySchema).max(200),
  upNext: z.array(DashboardAttentionSchema).max(DashboardAttentionCodeSchema.options.length),
  figures: DashboardFiguresSchema,
  funnel: DashboardFunnelSchema,
  statement: DashboardStatementSchema,
  thisWeek: z.array(DashboardWeekEventSchema).max(21),
});

/** The franchise dashboard. */
export type FranchiseDashboard = z.infer<typeof FranchiseDashboardSchema>;
/** One "Up next" item. */
export type DashboardAttention = z.infer<typeof DashboardAttentionSchema>;
/** An "Up next" code. */
export type DashboardAttentionCode = z.infer<typeof DashboardAttentionCodeSchema>;
/** One territory right in force now. */
export type DashboardTerritory = z.infer<typeof DashboardTerritorySchema>;
/** One currency of the statement. */
export type DashboardStatementTotal = z.infer<typeof DashboardStatementTotalSchema>;
/** One day's event. */
export type DashboardWeekEvent = z.infer<typeof DashboardWeekEventSchema>;
/** A week event code. */
export type DashboardWeekEventCode = z.infer<typeof DashboardWeekEventCodeSchema>;
