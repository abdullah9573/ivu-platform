import type { EligibilityReasonCode, ExceptionRequestReason } from '@ivu/contracts';

// Plain words for the admissions codes the HQ queues show (screen plan FE-6; CMS-ADM-03).
// The API sends codes only, never free text (SEC-08), so the screen names each one.

/** What the entry rule said, and why. */
export const RULE_RESULT: Readonly<Record<EligibilityReasonCode, string>> = {
  all_checks_met: 'All checks met',
  checks_not_met: 'Checks not met',
  checks_borderline: 'Borderline',
  borderline_result: 'Borderline result',
  equivalent_experience: 'Equivalent experience',
  alternative_evidence: 'Alternative evidence',
  other_circumstances: 'Other circumstances',
  meets_program_intent: 'Meets the programme intent',
  does_not_meet_criteria: 'Does not meet the criteria',
  insufficient_evidence: 'Not enough evidence',
  appeal_upheld: 'Appeal upheld',
};

/** Why the counsellor asked for an exception. */
export const REQUEST_REASON: Readonly<Record<ExceptionRequestReason, string>> = {
  borderline_result: 'Borderline result',
  equivalent_experience: 'Equivalent experience',
  alternative_evidence: 'Alternative evidence',
  other_circumstances: 'Other circumstances',
};

/** A short reference for an ID the screen cannot name (IDs only, data model 2.2). */
export function shortRef(id: string): string {
  return id.replace(/-/g, '').slice(-8).toUpperCase();
}
