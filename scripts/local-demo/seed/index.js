// `pnpm seed:demo`: fake demo data for the local stack, created through the
// real API as the demo people (docs/runbooks/local-demo.md). Safe to run
// again: every step first looks for what it would create. Needs the stack
// from `pnpm demo:up`. Local development only.
import { academicYear, catalogEntry } from './academic.js';
import { applicants } from './admissions.js';
import { bootstrapHqGrants, HQ_TENANT_ID, registerPeople } from './bootstrap.js';
import { createContext, readyToSignIn, waitForPermission, waitForTenant } from './context.js';
import { leads, renewalCase } from './leads-renewal.js';
import { activateFranchise } from './lifecycle.js';
import { HQ_BOOTSTRAP, PEOPLE } from './people.js';
import { providerAccount } from './payments.js';
import { provisionStaff } from './staff.js';
import { courseEnrolment, studentInvoice } from './student-finance.js';
import { DEMO_IDS, demoCountry, demoTenants } from './world-reference.js';
import { franchiseReadiness, trainingChecks } from './world-readiness.js';

const ctx = await createContext();
const started = Date.now();

// 1. People who register themselves, and the HQ bootstrap runbook.
await registerPeople(ctx);
await bootstrapHqGrants(ctx);
for (const holder of HQ_BOOTSTRAP) await readyToSignIn(ctx, holder);
await waitForPermission(ctx, PEOPLE.hqAdmin, HQ_TENANT_ID, 'core.membership.manage');
ctx.log('HQ bootstrap holders can sign in with their security key');

// 2. The demo country, the tenants and the franchise preconditions.
await demoCountry(ctx.env);
await demoTenants(ctx.env, HQ_TENANT_ID, ctx.ids.operatorA);
await franchiseReadiness(ctx.env, HQ_TENANT_ID);
for (const id of [DEMO_IDS.north, DEMO_IDS.south, DEMO_IDS.centre]) {
  await waitForTenant(ctx, PEOPLE.hqAdmin, id);
}
ctx.log('demo country XD, franchises North and South, centre under North');

// 3. Staff through the admin routes, then the franchises go live.
await provisionStaff(ctx, () => true);
await trainingChecks(ctx.env, DEMO_IDS.north);
await trainingChecks(ctx.env, DEMO_IDS.south);
await activateFranchise(ctx, DEMO_IDS.north);
await activateFranchise(ctx, DEMO_IDS.south);
ctx.log('franchises North and South are active');

// 4. The academic year, the catalog entry and the applicants.
const year = await academicYear(ctx);
const entryId = await catalogEntry(ctx, year.intakeId);
await applicants(ctx, entryId);

// 5. The student's course and invoice, North's fake payment account, North's leads, South's
// renewal.
await courseEnrolment(ctx, year.offeringId);
await studentInvoice(ctx);
await providerAccount(ctx, DEMO_IDS.north, 'XTS');
await leads(ctx, entryId);
await renewalCase(ctx);

ctx.log(`done in ${Math.round((Date.now() - started) / 1000)} s`);
