import type { OwnLetter, TicketKind, TicketStatus, TicketTopic } from '@ivu/contracts';

// Plain words for the codes of the self-service contracts (Design principle 5: a status is a
// word). Codes stay codes on the wire.

/** The kinds of request a student or applicant opens themselves. */
export const KINDS: { value: Exclude<TicketKind, 'appeal'>; label: string }[] = [
  { value: 'support', label: 'A question or a problem' },
  { value: 'accessibility', label: 'An accessibility need' },
  { value: 'complaint', label: 'A complaint' },
  { value: 'counselling_referral', label: 'Talk to a counsellor' },
];

/** Topics, by code. */
export const TOPIC: Record<TicketTopic, string> = {
  account_access: 'Signing in and my account',
  application: 'My application',
  fees_and_payments: 'Fees and payments',
  technical: 'Something does not work',
  learning: 'My courses and learning',
  other: 'Something else',
  application_process: 'The application process',
  learning_materials: 'Learning materials',
  assessment_arrangements: 'Exam and assessment arrangements',
  assistive_technology: 'Assistive technology',
  physical_access: 'Access to a centre',
  service: 'The service I received',
  staff_conduct: 'How a member of staff behaved',
  teaching: 'Teaching',
  fees_and_refunds: 'Fees and refunds',
  discrimination: 'Discrimination',
  complaint_outcome: 'The outcome of my complaint',
  wellbeing: 'My wellbeing',
  academic_stress: 'Study pressure',
  personal: 'Something personal',
};

/** Ticket statuses. */
export const TICKET_STATUS: Record<TicketStatus, [string, 'info' | 'warning' | 'neutral']> = {
  open: ['Waiting for a reply', 'warning'],
  in_progress: ['Being handled', 'info'],
  closed: ['Closed', 'neutral'],
};

/** Letter purposes. */
export const PURPOSES: { value: OwnLetter['purpose']; label: string }[] = [
  { value: 'visa', label: 'A visa application' },
  { value: 'employment', label: 'An employer' },
  { value: 'banking', label: 'A bank' },
  { value: 'education', label: 'Another school or university' },
  { value: 'other', label: 'Something else' },
];

/** Letter statuses. */
export const LETTER_STATUS: Record<
  OwnLetter['status'],
  [string, 'info' | 'success' | 'danger' | 'neutral']
> = {
  requested: ['Asked for', 'info'],
  issued: ['Issued', 'success'],
  rejected: ['Not issued', 'danger'],
  revoked: ['Withdrawn by the registrar', 'neutral'],
};
