import { randomUUID } from 'node:crypto';
import { HQ_TENANT_ID } from './platform/index.js';
import { createNetworkTenant } from './platform/db/testing/identity-fixtures.js';
import {
  acceptOffer,
  attachDocuments,
  confirmIdentity,
  draftApplication,
  evaluateEligibility,
  issueOffer,
  registerApplicant,
  submittedApplication,
  tokenOf,
  type PilotApplicant,
  type PilotApplication,
} from './testing/cms-pilot/pilot-admissions.js';
import { startPilotApp, type PilotApp } from './testing/cms-pilot/pilot-app.js';
import { studentRows } from './testing/cms-pilot/pilot-owner.js';
import { applicantToken, call, staffMember, staffToken } from './testing/cms-pilot/pilot-people.js';
import { blockPilotCountry, pilotWorld, type PilotWorld } from './testing/cms-pilot/pilot-world.js';

// The CMS pilot journey, phase 1: admissions over the API (Milestone 1 task
// 68; SRS §20 CMS pilot path; CMS-ADM-01..05, REG-01, TEN-01). One
// applicant goes from the public catalog to an accepted offer, which creates
// their student record once; then the denial drills: an unapproved country
// and a cross-tenant probe. The tests run in order and share the journey.

const DB = 'scratch_cms_pilot_admissions';

let pilot: PilotApp;
let world: PilotWorld;
let applicant: PilotApplicant;
let application: PilotApplication;
let offerId: string;

/** The step: shows the published programme in the public catalog (CMS-ADM-01) */
async function showsPublishedProgramme(): Promise<void> {
  const page = await call<{ items: Record<string, unknown>[] }>(
    pilot,
    'GET',
    '/v1/public/catalog?country=XP',
    undefined,
  );
  expect(page.status).toBe(200);
  const entry = page.body.items.find((item) => item.id === world.catalogEntryId);
  // The SRS check: the catalog version and its effective date on the public
  // portal (fixture EX-CERT v2); recognition is exactly the authorization's
  // two texts (HEF-03), nothing more.
  expect(entry).toMatchObject({
    tenantId: world.franchise,
    catalogVersion: 2,
    effectiveFrom: '2027-09-01',
    openForApplications: true,
    fees: [],
  });
  expect(entry!.recognition).toEqual({
    awardingBody: 'Imperial Virtual University',
    recognitionNotes: 'Example note',
  });
}

/** The step: registers the applicant once (registration) */
async function registersApplicantOnce(): Promise<void> {
  applicant = await registerApplicant(pilot, 'pilot-a');
  const again = await call<{ personId: string }>(
    pilot,
    'POST',
    '/v1/registrations',
    await applicantToken(pilot, applicant.subject, applicant.email),
    { body: { givenName: 'Example', familyName: 'Applicant pilot-a' } },
  );
  expect(again.body.personId).toBe(applicant.personId);
}

/** The step: refuses an incomplete application, then accepts it with its documents (CMS-ADM-02) */
async function submitsWithDocuments(): Promise<void> {
  const token = await tokenOf(pilot, applicant);
  const draft = await draftApplication(pilot, token, world.catalogEntryId);
  expect(draft.status).toBe(201);
  const early = await call(pilot, 'POST', `/v1/me/applications/${draft.body.id}/submit`, token);
  expect(early).toMatchObject({
    status: 422,
    body: { code: 'admissions.application_incomplete' },
  });

  const transcriptDocumentId = await attachDocuments(pilot, token, draft.body.id);
  const submitted = await call<{ status: string; applicationNumber: string }>(
    pilot,
    'POST',
    `/v1/me/applications/${draft.body.id}/submit`,
    token,
  );
  expect(submitted.status).toBe(200);
  expect(submitted.body.status).toBe('submitted');
  application = {
    id: draft.body.id,
    applicationNumber: submitted.body.applicationNumber,
    transcriptDocumentId,
  };
}

/** The step: decides eligibility by the rule and holds the offer until identity is confirmed (CMS-ADM-03) */
async function decidesEligibility(): Promise<void> {
  const view = await evaluateEligibility(pilot, world, application);
  expect(view.outcome).toBe('eligible');
  const blocked = await call(
    pilot,
    'POST',
    `/v1/tenants/${world.franchise}/applications/${application.id}/offers`,
    await staffToken(pilot, world.counsellor),
    { body: { responseDays: 14, conditions: [] } },
  );
  expect(blocked).toMatchObject({ status: 409, body: { code: 'admissions.offer_blocked' } });
  await confirmIdentity(pilot, world.hq.admissionsOfficer, application);
  offerId = await issueOffer(pilot, world, application);
}

/** The step: accepts the offer once: a retry replays the first answer and creates no second student (CMS-ADM-04, CMS-ADM-05) */
async function acceptsOfferOnce(): Promise<void> {
  const acceptKey = `test-${randomUUID()}`;
  const first = await acceptOffer(pilot, applicant, application, offerId, acceptKey);
  expect(first.status).toBe(200);
  expect(first.body.applicationStatus).toBe('accepted');
  const retry = await acceptOffer(pilot, applicant, application, offerId, acceptKey);
  expect(retry).toEqual(first);
  const other = await acceptOffer(pilot, applicant, application, offerId, `test-${randomUUID()}`);
  expect(other).toMatchObject({ status: 409, body: { code: 'admissions.offer_not_open' } });

  const record = await call<{ studentId: string; enrollments: { status: string }[] }>(
    pilot,
    'GET',
    '/v1/students/me',
    await tokenOf(pilot, applicant),
  );
  expect(record.status).toBe(200);
  expect(record.body.studentId).toBe(applicant.personId);
  expect(record.body.enrollments.map((enrollment) => enrollment.status)).toEqual(['active']);
  expect(await studentRows(pilot, applicant.personId)).toBe(1);
}

/** The step: answers 404 to another franchise and another applicant (cross-tenant probe, TEN-01) */
async function refusesCrossTenantProbes(): Promise<void> {
  const otherFranchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example B');
  const otherCounsellor = await staffMember(pilot, otherFranchise, 'counsellor');
  await pilot.syncGrants();
  const token = await staffToken(pilot, otherCounsellor);
  const probes = [
    `/v1/tenants/${world.franchise}/applications/${application.id}`,
    `/v1/tenants/${otherFranchise}/applications/${application.id}`,
  ];
  for (const url of probes) {
    expect((await call(pilot, 'GET', url, token)).status).toBe(404);
  }
  const stranger = await registerApplicant(pilot, 'pilot-stranger');
  const read = await call(
    pilot,
    'GET',
    `/v1/me/applications/${application.id}`,
    await tokenOf(pilot, stranger),
  );
  expect(read.status).toBe(404);
}

/** The step: refuses a new application once the country is no longer approved (REG-01) */
async function refusesUnapprovedCountry(): Promise<void> {
  await blockPilotCountry(pilot);
  const late = await registerApplicant(pilot, 'pilot-late');
  const draft = await draftApplication(pilot, await tokenOf(pilot, late), world.catalogEntryId);
  expect(draft).toMatchObject({ status: 409, body: { code: 'admissions.country_not_open' } });
  await expect(submittedApplication(pilot, world, late)).rejects.toThrow(/draft refused/);
}

describe('CMS pilot journey: admissions (M1-68)', () => {
  beforeAll(async () => {
    pilot = await startPilotApp(DB);
    world = await pilotWorld(pilot);
  }, 240_000);

  afterAll(async () => {
    await pilot?.close();
  });

  it('shows the published programme in the public catalog (CMS-ADM-01)', showsPublishedProgramme);

  it('registers the applicant once (registration)', registersApplicantOnce);

  it(
    'refuses an incomplete application, then accepts it with its documents (CMS-ADM-02)',
    submitsWithDocuments,
  );

  it(
    'decides eligibility by the rule and holds the offer until identity is confirmed (CMS-ADM-03)',
    decidesEligibility,
  );

  it(
    'accepts the offer once: a retry replays the first answer and creates no second student (CMS-ADM-04, CMS-ADM-05)',
    acceptsOfferOnce,
  );

  it(
    'answers 404 to another franchise and another applicant (cross-tenant probe, TEN-01)',
    refusesCrossTenantProbes,
  );

  it(
    'refuses a new application once the country is no longer approved (REG-01)',
    refusesUnapprovedCountry,
  );
});
