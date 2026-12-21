import type { ProblemField } from '@/lib/errors';
import type {
  ApplicationStatus,
  DocumentKind,
  FileRejectionReason,
  OfferStatus,
} from './contracts';

/**
 * Why the server refused a step, by the problem's fixed code. The server decides; the screen only
 * says it in plain words (REG-01, REG-02, HEF-01: enrolment is blocked for a country, programme or
 * franchise that is not approved; task 24: applicants under 18 are refused with a clear message).
 * TODO(M1-40): switch to contract when task 24 lands (the codes are the web app's proposal).
 */
export const REFUSALS: Record<string, { title: string; text: string }> = {
  'admissions.country_not_approved': {
    title: 'We cannot enrol students who live in your country.',
    text: 'IVU does not enrol students who live in this country at the moment. Your draft is kept. Contact admissions if you have a question.',
  },
  'admissions.program_not_authorized': {
    title: 'This programme is not open where you live.',
    text: 'IVU does not offer this programme where you live at the moment. Choose another programme, or contact admissions. Your draft is kept.',
  },
  'admissions.franchise_not_active': {
    title: 'The centre for your application cannot enrol students right now.',
    text: 'It cannot take new students at the moment. Your draft is kept. Contact admissions to ask about another centre.',
  },
  'admissions.applicant_under_18': {
    title: 'You must be 18 or older to apply.',
    text: 'We cannot accept applications from people under 18 yet. Check your date of birth if it is wrong.',
  },
  'admissions.application_exists': {
    title: 'You have already applied for this intake.',
    text: 'Follow it, reply to an offer or appeal a decision on your applications page.',
  },
  'admissions.intake_closed': {
    title: 'This intake is closed.',
    text: 'Choose another programme or a later intake.',
  },
  'admissions.offer_not_open': {
    title: 'This offer can no longer be answered.',
    text: 'It may have expired or been answered already. Go to your applications to see where it is.',
  },
  'admissions.appeal_not_open': {
    title: 'This decision cannot be appealed now.',
    text: 'You may have appealed already. Go to your applications to see where it is.',
  },
  'privacy.notice_outdated': {
    title: 'The privacy notice has changed.',
    text: 'Refresh the page, read the new notice and give your consent again.',
  },
};

/**
 * Shown for a refusal whose code the screen does not know and that names no field: it may be an
 * enrolment block, so it never asks the person to change their answers.
 */
export const UNKNOWN_REFUSAL = {
  title: 'We cannot accept this application right now.',
  text: 'Your draft is kept. Contact admissions and they will tell you why.',
};

/** The refusal for a problem code, or undefined when the code is not a known refusal. */
export const refusalFor = (code: string | undefined) => (code ? REFUSALS[code] : undefined);

/** Where a refused field lives on the form: its step and the id of its control. */
export interface FieldPlace {
  step: number;
  fieldId: string;
  message: string;
}

/** The form fields of the apply page, by the server's field path. */
export const APPLY_FIELDS: Record<string, { step: number; fieldId: string; message: string }> = {
  'formAnswers.countryOfResidence': {
    step: 1,
    fieldId: 'apply-country',
    message: 'Choose the country you live in.',
  },
  'formAnswers.birthDate': {
    step: 1,
    fieldId: 'apply-birth-date',
    message: 'Enter your date of birth, like 2004-05-06.',
  },
  'formAnswers.highestQualification': {
    step: 1,
    fieldId: 'apply-qualification',
    message: 'Enter the highest qualification you have finished.',
  },
  documents: {
    step: 2,
    fieldId: 'apply-document-file',
    message:
      'Add at least one document that has passed the check, or choose another way to verify.',
  },
  consent: {
    step: 2,
    fieldId: 'apply-consent',
    message: 'Give your permission so we can process your application.',
  },
};

/** The message for a refused field: a scan still running reads differently from a missing one. */
export function applyFieldError(field: ProblemField): FieldPlace | undefined {
  const place = APPLY_FIELDS[field.path];
  if (!place) return undefined;
  if (field.path === 'documents' && field.code === 'upload_unfinished')
    return { ...place, message: 'An upload did not finish. Remove it and upload the file again.' };
  if (field.path === 'documents' && field.code === 'scan_pending')
    return { ...place, message: 'Wait until every document has passed the virus check.' };
  if (field.code === 'too_big')
    return { ...place, message: 'This answer is too long. Shorten it.' };
  return place;
}

/** Status of an application, as a word and a tone (Design principle 5). */
export const STATUS: Record<
  ApplicationStatus,
  { label: string; tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }
> = {
  draft: { label: 'Draft', tone: 'neutral' },
  submitted: { label: 'Received', tone: 'info' },
  under_review: { label: 'Being reviewed', tone: 'info' },
  waitlisted: { label: 'On the waiting list', tone: 'warning' },
  offer_made: { label: 'Offer made', tone: 'success' },
  accepted: { label: 'Offer accepted', tone: 'success' },
  declined: { label: 'Offer declined', tone: 'neutral' },
  rejected: { label: 'Not offered a place', tone: 'danger' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral' },
};

/** A history event in words. */
export const EVENT_TITLES: Record<string, string> = {
  draft: 'Draft started',
  submitted: 'Application received',
  under_review: 'Review started',
  waitlisted: 'Placed on the waiting list by the admissions team',
  offer_made: 'Offer made',
  accepted: 'You accepted the offer',
  declined: 'You declined the offer',
  rejected: 'Decision: not offered a place',
  withdrawn: 'Application closed',
  appeal_submitted: 'Appeal received',
  appeal_decided: 'Appeal decided',
};

/** The outcome of a decided appeal, in words (CMS-ADM-04). */
export const APPEAL_OUTCOME: Record<'upheld' | 'rejected', string> = {
  upheld: 'Your appeal was upheld: the decision is changed.',
  rejected: 'Your appeal was not upheld: the decision stays.',
};

/** An offer's status in words. */
export const OFFER_STATUS: Record<OfferStatus, string> = {
  issued: 'Waiting for your reply',
  accepted: 'You accepted this offer',
  declined: 'You declined this offer',
  expired: 'This offer has expired',
  withdrawn: 'This offer was withdrawn',
};

/** What each kind of document is, in words. */
export const DOCUMENT_KINDS: Record<DocumentKind, string> = {
  id: 'Identity document',
  transcript: 'Certificate or transcript',
  english_test: 'English test result',
  other: 'Other document',
};

/** Why a file was not accepted, in words that say what to do. */
export const REJECTIONS: Record<FileRejectionReason, string> = {
  infected: 'Our virus check found a problem in this file. Remove it and upload a clean copy.',
  scan_failed: 'We could not check this file. Remove it and upload it again.',
  type_mismatch:
    'This file is not the type its name says. Save it as PDF, PNG or JPEG and try again.',
  size_mismatch: 'The upload did not finish. Remove it and upload it again.',
  checksum_mismatch: 'The upload did not finish. Remove it and upload it again.',
  object_missing: 'The upload did not finish. Remove it and upload it again.',
};
