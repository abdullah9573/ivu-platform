// Phase 5 of the demo seed: HQ's academic structure and the franchise's
// catalog entry, through the API (CMS-ADM-01, CMS-SIS-03). The registrar
// builds a calendar, a term, the program's intake, opens course registration
// and offers EX101; North's counsellor drafts the catalog entry and North's
// franchise admin publishes it. Each step looks for its record first.
import { PEOPLE } from './people.js';
import { COURSE_VERSION, DEMO_COUNTRY, DEMO_IDS, PROGRAM_VERSION } from './world-reference.js';

const DAY_MS = 86_400_000;
const CALENDAR = 'DEMO-CAL';
const TERM = 'T2027A';

/**
 * An ISO instant `days` from now.
 * @param {number} days Days (negative: in the past).
 * @returns {string} The instant.
 */
const daysFromNow = (days) => new Date(Date.now() + days * DAY_MS).toISOString();

/**
 * The first item of a page that matches, or the result of `create`.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {import('./people.js').DemoPerson} person Who reads and creates.
 * @param {string} listPath The list route (with its query).
 * @param {(item: any) => boolean} match What to look for.
 * @param {() => Promise<any>} create How to create it.
 * @returns {Promise<any>} The item.
 */
export async function findOrCreate(ctx, person, listPath, match, create) {
  const page = await ctx.api.get(person, listPath);
  return page.items.find(match) ?? (await create());
}

/**
 * Calendar, term, intake, registration dates and the EX101 offering.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @returns {Promise<{ sessionId: string, intakeId: string, offeringId: string }>} Their ids.
 */
export async function academicYear(ctx) {
  const registrar = PEOPLE.registrar;
  const calendar = await findOrCreate(
    ctx,
    registrar,
    '/v1/academic-calendars?limit=100',
    (c) => c.code === CALENDAR,
    () =>
      ctx.api.post(registrar, '/v1/academic-calendars', {
        code: CALENDAR,
        name: 'Example demo calendar',
      }),
  );
  const session = await findOrCreate(
    ctx,
    registrar,
    `/v1/academic-calendars/${calendar.id}/sessions?limit=100`,
    (s) => s.code === TERM,
    () =>
      ctx.api.post(registrar, `/v1/academic-calendars/${calendar.id}/sessions`, {
        sessionType: 'term',
        code: TERM,
        name: 'Example demo term 2027',
        startsOn: '2027-02-01',
        endsOn: '2027-06-30',
        timezone: 'UTC',
      }),
  );
  const intake = await findOrCreate(
    ctx,
    registrar,
    `/v1/intakes?limit=100&sessionId=${session.id}&programVersionId=${PROGRAM_VERSION}`,
    () => true,
    () =>
      ctx.api.post(registrar, '/v1/intakes', {
        programVersionId: PROGRAM_VERSION,
        sessionId: session.id,
        applicationDeadline: '2027-01-25T00:00:00Z',
      }),
  );
  await registrationDates(ctx, session.id);
  const offering = await findOrCreate(
    ctx,
    registrar,
    `/v1/academic-sessions/${session.id}/course-offerings?limit=100`,
    (o) => o.courseVersionId === COURSE_VERSION,
    () =>
      ctx.api.post(registrar, `/v1/academic-sessions/${session.id}/course-offerings`, {
        courseVersionId: COURSE_VERSION,
        deliveryMode: 'async',
      }),
  );
  ctx.log('academic calendar, term T2027A, intake and EX101 offering');
  return { sessionId: session.id, intakeId: intake.id, offeringId: offering.id };
}

/**
 * Opens course registration now, with add and drop deadlines ahead, unless
 * the term already has its key dates.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} sessionId The term.
 * @returns {Promise<void>}
 */
async function registrationDates(ctx, sessionId) {
  const session = await ctx.api.get(PEOPLE.registrar, `/v1/academic-sessions/${sessionId}`);
  if (JSON.stringify(session).includes('registration_open')) return;
  const dates = [
    ['registration_open', daysFromNow(-10)],
    ['add_deadline', daysFromNow(30)],
    ['drop_deadline', daysFromNow(40)],
  ];
  for (const [kind, at] of dates) {
    await ctx.api.call(
      PEOPLE.registrar,
      'PUT',
      `/v1/academic-sessions/${sessionId}/dates/${kind}`,
      {
        body: { at },
      },
    );
  }
}

/**
 * North's published catalog entry for the intake.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} intakeId The intake.
 * @returns {Promise<string>} The entry id.
 */
export async function catalogEntry(ctx, intakeId) {
  const base = `/v1/tenants/${DEMO_IDS.north}/catalog-entries`;
  const entry = await findOrCreate(
    ctx,
    PEOPLE.counsellor,
    `${base}?limit=100`,
    (e) => e.intakeId === intakeId && ['draft', 'published'].includes(e.status),
    () =>
      ctx.api.post(PEOPLE.counsellor, base, {
        intakeId,
        countryCode: DEMO_COUNTRY,
        deliveryMode: 'online',
        publishedFrom: new Date(Date.now() - 60_000).toISOString(),
      }),
  );
  if (entry.status !== 'published') {
    await ctx.api.post(PEOPLE.franchiseAdmin, `${base}/${entry.id}/publish`, {
      rowVersion: entry.rowVersion,
    });
  }
  ctx.log('North publishes the programme in the catalog');
  return entry.id;
}
