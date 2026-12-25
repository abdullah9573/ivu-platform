// Phase 8 of the demo seed: North's leads and South's renewal case, through
// the API (CMS-ADM-01 leads, FMS-07 renewal). North's counsellor records
// three leads with paper consent and moves two of them on; director A opens
// the renewal case of South, whose agreement ends on 2027-03-31.
import { PEOPLE } from './people.js';
import { DEMO_IDS } from './world-reference.js';

/** The published lead-contact notice of the fixtures (refdata/fixtures/privacy.json). */
const LEAD_NOTICE_VERSION = '019b2a03-0000-7000-8000-000000000202';

const LEADS = [
  { familyName: 'Lead One', steps: [] },
  { familyName: 'Lead Two', steps: ['contacted'] },
  { familyName: 'Lead Three', steps: ['contacted', 'qualified'] },
];

/**
 * North's three demo leads, created and moved on when missing.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} entryId North's published catalog entry.
 * @returns {Promise<void>}
 */
export async function leads(ctx, entryId) {
  const base = `/v1/tenants/${DEMO_IDS.north}/leads`;
  const counsellor = PEOPLE.counsellor;
  const page = await ctx.api.get(counsellor, `${base}?limit=100`);
  for (const [index, lead] of LEADS.entries()) {
    if (page.items.some((/** @type {any} */ l) => l.displayName.includes(lead.familyName)))
      continue;
    const created = await ctx.api.post(counsellor, base, {
      givenName: 'Example',
      familyName: lead.familyName,
      email: `lead.${index + 1}@example.com`,
      catalogEntryId: entryId,
      campaignSource: 'spring_fair_2027',
      consent: { noticeVersionId: LEAD_NOTICE_VERSION, method: 'paper' },
    });
    for (const step of lead.steps) {
      const body =
        step === 'contacted'
          ? { method: 'phone', contactedAt: new Date(Date.now() + 1000).toISOString() }
          : undefined;
      if (step === 'contacted') await new Promise((resolve) => setTimeout(resolve, 1500));
      await ctx.api.post(counsellor, `${base}/${created.id}/${step}`, body);
    }
  }
  ctx.log('North has three leads (new, contacted, qualified)');
}

/**
 * South's open renewal case, once.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @returns {Promise<void>}
 */
export async function renewalCase(ctx) {
  const base = `/v1/franchises/${DEMO_IDS.south}/renewal`;
  const view = await ctx.api.get(PEOPLE.directorA, base);
  if (view.case === null) await ctx.api.post(PEOPLE.directorA, base, {});
  ctx.log('South has an open renewal case');
}
