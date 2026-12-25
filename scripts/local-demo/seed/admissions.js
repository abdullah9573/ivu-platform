// Phase 6 of the demo seed: applicants at different stages, through the
// same routes the applicant pages and the staff screens use (CMS-ADM-02..05,
// as in apps/api/src/testing/cms-pilot/pilot-admissions.ts). Each applicant
// is taken from wherever their application is now to their target stage:
// draft, submitted, offer (eligibility decided by the rule, identity
// confirmed by HQ's admissions officer, offer issued by the counsellor) or
// student (offer accepted, which creates the student record once).
import { uploadOwnFile } from './files.js';
import { APPLICANTS, PEOPLE } from './people.js';
import { DEMO_COUNTRY, DEMO_IDS } from './world-reference.js';

const ORDER = ['registered', 'draft', 'submitted', 'offer', 'student'];

/**
 * True when the applicant's target stage is at or past `stage`.
 * @param {(typeof APPLICANTS)[number]} applicant The applicant.
 * @param {string} stage A stage.
 * @returns {boolean} Whether the target reaches it.
 */
const reaches = (applicant, stage) => ORDER.indexOf(applicant.stage) >= ORDER.indexOf(stage);

/**
 * The applicant's application for the entry, creating the draft (answers
 * and privacy notice) when there is none.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {(typeof APPLICANTS)[number]} applicant The applicant.
 * @param {string} entryId The catalog entry.
 * @param {number} index Their position (a unique fake birth date).
 * @returns {Promise<any>} The application.
 */
async function application(ctx, applicant, entryId, index) {
  const page = await ctx.api.get(applicant, '/v1/me/applications?limit=100');
  const found = page.items.find((/** @type {any} */ a) => a.catalogEntryId === entryId);
  if (found) return ctx.api.get(applicant, `/v1/me/applications/${found.id}`);
  const created = await ctx.api.post(applicant, '/v1/me/applications', { catalogEntryId: entryId });
  const base = `/v1/me/applications/${created.id}`;
  const saved = (
    await ctx.api.call(applicant, 'PATCH', base, {
      body: {
        formAnswers: {
          countryOfResidence: DEMO_COUNTRY,
          birthDate: `199${index}-0${index + 1}-1${index}`,
          highestQualification: 'Example secondary diploma',
          alternativeVerification: null,
        },
        rowVersion: created.rowVersion,
      },
    })
  ).body;
  const notice = await ctx.api.get(applicant, `${base}/privacy-notice`);
  await ctx.api.post(applicant, `${base}/privacy-notice`, {
    noticeVersionId: notice.noticeVersionId,
    rowVersion: saved.rowVersion,
  });
  return ctx.api.get(applicant, base);
}

/**
 * Uploads and attaches the transcript, English test and identity document,
 * then submits.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {(typeof APPLICANTS)[number]} applicant The applicant.
 * @param {any} app The draft application.
 * @returns {Promise<void>}
 */
async function submit(ctx, applicant, app) {
  const base = `/v1/me/applications/${app.id}`;
  const documents = [
    ['transcript', 'admissions.evidence'],
    ['english_test', 'admissions.evidence'],
    ['id', 'admissions.identity_document'],
  ];
  for (const [kind, purpose] of documents) {
    if (app.documents.some((/** @type {any} */ d) => d.kind === kind)) continue;
    const fileId = await uploadOwnFile(ctx, applicant, /** @type {any} */ (purpose), kind);
    await ctx.api.post(applicant, `${base}/documents`, { kind, fileId });
  }
  await ctx.api.post(applicant, `${base}/submit`);
}

/**
 * Eligibility by the rule, identity confirmation and the offer.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {(typeof APPLICANTS)[number]} applicant The applicant.
 * @param {string} applicationId The submitted application.
 * @returns {Promise<void>}
 */
async function makeOffer(ctx, applicant, applicationId) {
  const base = `/v1/tenants/${DEMO_IDS.north}/applications/${applicationId}`;
  let view = await ctx.api.get(PEOPLE.counsellor, `${base}/eligibility`);
  if (view.outcome === 'pending') {
    const own = await ctx.api.get(applicant, `/v1/me/applications/${applicationId}`);
    const transcript = own.documents.find((/** @type {any} */ d) => d.kind === 'transcript');
    const findings = [
      {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'document',
        documentId: transcript.id,
      },
      { checkCode: 'english_level', finding: 'met', method: 'video_call', documentId: null },
    ];
    for (const finding of findings) {
      if (view.checks.some((/** @type {any} */ c) => c.checkCode === finding.checkCode)) continue;
      await ctx.api.post(PEOPLE.counsellor, `${base}/eligibility/checks`, finding);
    }
    view = await ctx.api.post(PEOPLE.counsellor, `${base}/eligibility/evaluate`, {});
  }
  if (!view.identityConfirmations.some((/** @type {any} */ c) => c.result === 'confirmed')) {
    await ctx.api.post(
      PEOPLE.admissions,
      `/v1/applications/${applicationId}/identity-confirmations`,
      {
        method: 'video_call',
        result: 'confirmed',
        reasonCode: null,
        documentId: null,
      },
    );
  }
  await ctx.api.post(PEOPLE.counsellor, `${base}/offers`, { responseDays: 30, conditions: [] });
}

/**
 * Takes every demo applicant to their stage.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} entryId North's published catalog entry.
 * @returns {Promise<void>}
 */
export async function applicants(ctx, entryId) {
  for (const [index, applicant] of APPLICANTS.entries()) {
    if (!reaches(applicant, 'draft')) continue;
    let app = await application(ctx, applicant, entryId, index);
    if (reaches(applicant, 'submitted') && app.status === 'draft') {
      await submit(ctx, applicant, app);
      app = await ctx.api.get(applicant, `/v1/me/applications/${app.id}`);
    }
    if (reaches(applicant, 'offer') && ['submitted', 'under_review'].includes(app.status)) {
      await makeOffer(ctx, applicant, app.id);
      app = await ctx.api.get(applicant, `/v1/me/applications/${app.id}`);
    }
    if (reaches(applicant, 'student') && app.status === 'offer_made') {
      const offers = await ctx.api.get(applicant, `/v1/me/applications/${app.id}/offers`);
      const offer = (offers.items ?? offers.offers ?? offers).find(
        (/** @type {any} */ o) => o.status === 'issued',
      );
      await ctx.api.post(applicant, `/v1/me/applications/${app.id}/offers/${offer.id}/response`, {
        response: 'accept',
      });
    }
  }
  ctx.log(`applicants: ${APPLICANTS.map((a) => `${a.email} (${a.stage})`).join(', ')}`);
}
