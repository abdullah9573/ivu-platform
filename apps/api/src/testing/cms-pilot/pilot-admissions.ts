import { randomUUID } from 'node:crypto';
import { HQ_TENANT_ID } from '../../platform/index.js';
import type { PilotApp } from './pilot-app.js';
import {
  applicantToken,
  call,
  expectCall,
  staffToken,
  type PilotResponse,
  type PilotStaff,
} from './pilot-people.js';
import { fakePdf, sha256Hex, type PilotUpload } from './pilot-storage.js';
import { PILOT_COUNTRY, type PilotWorld } from './pilot-world.js';

// The admissions half of the CMS pilot journey over the API (Milestone 1
// task 68; SRS §20 CMS pilot path; CMS-ADM-01..05): registration, the
// application with its documents, eligibility, identity confirmation, the
// offer and its acceptance. Each step is one helper; the phase specs call
// them in order and assert what each step must prove.

/** A person who registered through the applicant client. */
export interface PilotApplicant {
  readonly subject: string;
  readonly email: string;
  readonly personId: string;
}

/** An application and the documents attached to it. */
export interface PilotApplication {
  readonly id: string;
  readonly applicationNumber: string;
  readonly transcriptDocumentId: string;
}

let birthDays = 0;

/** POST /v1/registrations with a fresh Keycloak subject and a verified email (task 2). */
export async function registerApplicant(pilot: PilotApp, label: string): Promise<PilotApplicant> {
  const subject = randomUUID();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.com`;
  const body = await expectCall<{ personId: string }>(
    201,
    pilot,
    'POST',
    '/v1/registrations',
    await applicantToken(pilot, subject, email),
    { body: { givenName: 'Example', familyName: `Applicant ${label}` } },
  );
  return { subject, email, personId: body.personId };
}

/** The applicant's token (applicant client), also used once they are a student. */
export function tokenOf(pilot: PilotApp, person: PilotApplicant): Promise<string> {
  return applicantToken(pilot, person.subject);
}

/** Uploads a fake PDF as the applicant and lets the worker check it; returns the file id. */
export async function uploadOwnFile(
  pilot: PilotApp,
  token: string,
  purpose: 'admissions.evidence' | 'admissions.identity_document',
  label: string,
): Promise<string> {
  const bytes = fakePdf(label);
  const created = await expectCall<{ file: { id: string }; upload: PilotUpload }>(
    201,
    pilot,
    'POST',
    '/v1/me/files',
    token,
    {
      body: {
        purpose,
        contentType: 'application/pdf',
        sizeBytes: bytes.length,
        sha256: sha256Hex(bytes),
      },
    },
  );
  pilot.storage.receiveUpload(created.upload, bytes);
  await expectCall(200, pilot, 'POST', `/v1/me/files/${created.file.id}/complete`, token);
  // Self uploads live in HQ's tenant until an application uses them (task 6).
  await pilot.verifyFile(HQ_TENANT_ID, created.file.id);
  return created.file.id;
}

/** The complete answers, with a birth date no other applicant of the run has (duplicate check). */
function answers() {
  birthDays += 1;
  const birthDate = new Date(Date.UTC(1990, 0, 1) + birthDays * 86_400_000);
  return {
    countryOfResidence: PILOT_COUNTRY,
    birthDate: birthDate.toISOString().slice(0, 10),
    highestQualification: 'Example secondary diploma',
    alternativeVerification: null,
  };
}

/** Creates the draft, saves the answers and accepts the privacy notice (CMS-ADM-02). */
export async function draftApplication(
  pilot: PilotApp,
  token: string,
  catalogEntryId: string,
): Promise<PilotResponse<{ id: string; rowVersion: number }>> {
  const created = await call<{ id: string; rowVersion: number }>(
    pilot,
    'POST',
    '/v1/me/applications',
    token,
    { body: { catalogEntryId } },
  );
  if (created.status !== 201) return created;
  const base = `/v1/me/applications/${created.body.id}`;
  const saved = await expectCall<{ rowVersion: number }>(200, pilot, 'PATCH', base, token, {
    body: { formAnswers: answers(), rowVersion: created.body.rowVersion },
  });
  const notice = await expectCall<{ noticeVersionId: string }>(
    200,
    pilot,
    'GET',
    `${base}/privacy-notice`,
    token,
  );
  const accepted = await expectCall<{ id: string; rowVersion: number }>(
    200,
    pilot,
    'POST',
    `${base}/privacy-notice`,
    token,
    { body: { noticeVersionId: notice.noticeVersionId, rowVersion: saved.rowVersion } },
  );
  return { status: 201, body: accepted };
}

async function attach(
  pilot: PilotApp,
  token: string,
  applicationId: string,
  kind: 'transcript' | 'english_test' | 'id',
  fileId: string,
): Promise<string> {
  const body = await expectCall<{ documents: { id: string; fileId: string }[] }>(
    200,
    pilot,
    'POST',
    `/v1/me/applications/${applicationId}/documents`,
    token,
    { body: { kind, fileId } },
  );
  return body.documents.find((document) => document.fileId === fileId)!.id;
}

/** Uploads and attaches the transcript, English test and identity document (CMS-ADM-02). */
export async function attachDocuments(
  pilot: PilotApp,
  token: string,
  applicationId: string,
): Promise<string> {
  const transcript = await uploadOwnFile(pilot, token, 'admissions.evidence', 'transcript');
  const english = await uploadOwnFile(pilot, token, 'admissions.evidence', 'english test');
  const identity = await uploadOwnFile(pilot, token, 'admissions.identity_document', 'id');
  const transcriptDocumentId = await attach(pilot, token, applicationId, 'transcript', transcript);
  await attach(pilot, token, applicationId, 'english_test', english);
  await attach(pilot, token, applicationId, 'id', identity);
  return transcriptDocumentId;
}

/** A complete, submitted application of `applicant` on the world's catalog entry. */
export async function submittedApplication(
  pilot: PilotApp,
  world: PilotWorld,
  applicant: PilotApplicant,
): Promise<PilotApplication> {
  const token = await tokenOf(pilot, applicant);
  const draft = await draftApplication(pilot, token, world.catalogEntryId);
  if (draft.status !== 201) throw new Error(`draft refused: ${JSON.stringify(draft.body)}`);
  const transcriptDocumentId = await attachDocuments(pilot, token, draft.body.id);
  const submitted = await expectCall<{ applicationNumber: string }>(
    200,
    pilot,
    'POST',
    `/v1/me/applications/${draft.body.id}/submit`,
    token,
  );
  return {
    id: draft.body.id,
    applicationNumber: submitted.applicationNumber,
    transcriptDocumentId,
  };
}

/** The counsellor records both findings and the rule decides (CMS-ADM-03, OPS-03). */
export async function evaluateEligibility(
  pilot: PilotApp,
  world: PilotWorld,
  application: PilotApplication,
): Promise<{ outcome: string }> {
  const base = `/v1/tenants/${world.franchise}/applications/${application.id}/eligibility`;
  const findings = [
    {
      checkCode: 'academic_entry',
      finding: 'met',
      method: 'document',
      documentId: application.transcriptDocumentId,
    },
    { checkCode: 'english_level', finding: 'met', method: 'video_call', documentId: null },
  ];
  for (const finding of findings) {
    await expectCall(200, pilot, 'POST', `${base}/checks`, await counsellorToken(pilot, world), {
      body: finding,
    });
  }
  return expectCall(200, pilot, 'POST', `${base}/evaluate`, await counsellorToken(pilot, world), {
    body: {},
  });
}

function counsellorToken(pilot: PilotApp, world: PilotWorld): Promise<string> {
  return staffToken(pilot, world.counsellor);
}

/** HQ's admissions officer confirms the applicant's identity by video call (Decisions 51). */
export async function confirmIdentity(
  pilot: PilotApp,
  officer: PilotStaff,
  application: PilotApplication,
): Promise<void> {
  await expectCall(
    200,
    pilot,
    'POST',
    `/v1/applications/${application.id}/identity-confirmations`,
    await staffToken(pilot, officer),
    { body: { method: 'video_call', result: 'confirmed', reasonCode: null, documentId: null } },
  );
}

/** The counsellor issues an unconditional offer; returns its id (CMS-ADM-04). */
export async function issueOffer(
  pilot: PilotApp,
  world: PilotWorld,
  application: PilotApplication,
): Promise<string> {
  const view = await expectCall<{ offers: { id: string; status: string }[] }>(
    200,
    pilot,
    'POST',
    `/v1/tenants/${world.franchise}/applications/${application.id}/offers`,
    await counsellorToken(pilot, world),
    { body: { responseDays: 14, conditions: [] } },
  );
  return view.offers.find((offer) => offer.status === 'issued')!.id;
}

/** The applicant accepts the offer with `key` as the Idempotency-Key (a retry reuses it). */
export async function acceptOffer(
  pilot: PilotApp,
  applicant: PilotApplicant,
  application: PilotApplication,
  offerId: string,
  key: string,
): Promise<PilotResponse<{ applicationStatus: string; offers: { status: string }[] }>> {
  return call(
    pilot,
    'POST',
    `/v1/me/applications/${application.id}/offers/${offerId}/response`,
    await tokenOf(pilot, applicant),
    { key, body: { response: 'accept' } },
  );
}

/** The whole admissions half: registration to an accepted offer (the student is created). */
export async function admittedStudent(
  pilot: PilotApp,
  world: PilotWorld,
  label: string,
): Promise<{ applicant: PilotApplicant; application: PilotApplication }> {
  const applicant = await registerApplicant(pilot, label);
  const application = await submittedApplication(pilot, world, applicant);
  await evaluateEligibility(pilot, world, application);
  await confirmIdentity(pilot, world.hq.admissionsOfficer, application);
  const offerId = await issueOffer(pilot, world, application);
  const accepted = await acceptOffer(
    pilot,
    applicant,
    application,
    offerId,
    `test-${randomUUID()}`,
  );
  if (accepted.status !== 200) throw new Error(`acceptance refused: ${JSON.stringify(accepted)}`);
  return { applicant, application };
}
