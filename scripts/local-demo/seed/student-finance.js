// Phase 7 of the demo seed: the admitted student's course registration and
// their first invoice, through the API (CMS-SIS-03, CMS-FIN-01; as in
// apps/api/src/testing/cms-pilot/pilot-records.ts and pilot-finance.ts).
// North's finance officer drafts the fee schedule, HQ's finance approver
// approves it (a second person), and the officer issues the invoice.
import { openBook } from './finance-book.js';
import { PEOPLE } from './people.js';
import { DEMO_IDS } from './world-reference.js';

const TUITION_MINOR = '90000';
const FEES_CODE = 'demo-fees';

/**
 * The student's own record (GET /v1/students/me).
 * @param {import('./context.js').SeedContext} ctx The context.
 * @returns {Promise<any>} The record.
 */
function ownRecord(ctx) {
  return ctx.api.get(PEOPLE.student, '/v1/students/me');
}

/**
 * The registrar registers the student in the EX101 offering, once.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} offeringId The offering.
 * @returns {Promise<void>}
 */
export async function courseEnrolment(ctx, offeringId) {
  const record = await ownRecord(ctx);
  const registration = await ctx.api.get(
    PEOPLE.registrar,
    `/v1/students/${record.studentId}/registration`,
  );
  const registered = registration.courseEnrollments.some(
    (/** @type {any} */ e) => e.courseOfferingId === offeringId && e.status !== 'dropped',
  );
  if (!registered) {
    await ctx.api.post(PEOPLE.registrar, `/v1/students/${record.studentId}/course-enrollments`, {
      programEnrollmentId: record.enrollments[0].id,
      courseOfferingId: offeringId,
    });
  }
  // The ID opens the record from the registrar's Student records page (no search route yet).
  ctx.log(`student ${record.studentNumber} (ID ${record.studentId}) is registered in EX101`);
}

/**
 * The approved fee schedule version of North (draft, submit, HQ approval).
 * The version create and the approval use fixed idempotency keys, so a
 * repeated run within a day replays them instead of adding versions.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @returns {Promise<{ versionId: string, tuitionItemId: string }>} The version and its tuition item.
 */
async function approvedFees(ctx) {
  const base = `/v1/tenants/${DEMO_IDS.north}`;
  const officer = PEOPLE.finance;
  const page = await ctx.api.get(officer, `${base}/fee-schedules?limit=100`);
  const schedule =
    page.items.find((/** @type {any} */ s) => s.code === FEES_CODE) ??
    (await ctx.api.post(officer, `${base}/fee-schedules`, {
      code: FEES_CODE,
      name: 'Example demo fees',
    }));
  const today = new Date().toISOString().slice(0, 10);
  const { body: version } = await ctx.api.call(
    officer,
    'POST',
    `${base}/fee-schedules/${schedule.id}/versions`,
    {
      key: `demo-fee-version-${schedule.id}`,
      body: {
        effectiveFrom: `${today.slice(0, 7)}-01`,
        currency: 'XTS',
        items: [
          {
            code: 'tuition',
            description: 'Example tuition, one term',
            kind: 'tuition',
            amountMinor: TUITION_MINOR,
          },
        ],
        installmentPlans: [],
      },
    },
  );
  const current = await ctx.api.get(officer, `${base}/fee-schedule-versions/${version.id}`);
  if (current.status === 'draft') {
    await ctx.api.post(officer, `${base}/fee-schedule-versions/${version.id}/submit`);
  }
  if (current.status !== 'approved') {
    await ctx.api.post(
      PEOPLE.hqFinanceApprover,
      `${base}/fee-schedule-versions/${version.id}/approve`,
    );
  }
  return { versionId: version.id, tuitionItemId: version.items[0].id };
}

/**
 * North's issued tuition invoice to the student, once.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @returns {Promise<void>}
 */
export async function studentInvoice(ctx) {
  const officer = PEOPLE.finance;
  const base = `/v1/tenants/${DEMO_IDS.north}/invoices`;
  const studentId = ctx.ids.student;
  const invoices = await ctx.api.get(officer, `${base}?limit=100&studentPersonId=${studentId}`);
  if (invoices.items.some((/** @type {any} */ i) => i.status === 'issued')) return;
  await openBook(ctx, DEMO_IDS.north, officer);
  const fees = await approvedFees(ctx);
  const today = new Date().toISOString().slice(0, 10);
  const draft =
    invoices.items.find((/** @type {any} */ i) => i.status === 'draft') ??
    (await ctx.api.post(officer, base, {
      studentPersonId: studentId,
      feeTenantId: DEMO_IDS.north,
      feeScheduleVersionId: fees.versionId,
      dueOn: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
      lines: [{ feeItemId: fees.tuitionItemId }],
      billTo: { legalName: 'Example Student' },
    }));
  const issued = await ctx.api.post(officer, `${base}/${draft.id}/issue`, { issuedOn: today });
  ctx.log(`invoice ${issued.invoiceNumber} issued to the student`);
}
