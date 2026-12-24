import { createHash } from 'node:crypto';
import type { LetterFacts } from '@ivu/contracts';

// The canonical digest of an enrolment letter's facts (Milestone 1 task
// 58). It must equal sis.letter_facts_sha256() of migration 20261230300200
// byte for byte: the same version tag, the same order, newlines between
// the values, whole numbers in decimal, dates as YYYY-MM-DD, UTF-8. The
// database recomputes it from the record when the letter is issued, so a
// letter is issued only if it states what the record holds then.

/** The version tag that starts the canonical text. */
export const LETTER_FACTS_VERSION = 'ivu-enrolment-letter-v1';

/** The canonical text of the facts of one letter. */
export function letterFactsText(letterId: string, facts: LetterFacts): string {
  return [
    LETTER_FACTS_VERSION,
    letterId,
    facts.studentNumber,
    facts.programCode,
    facts.programName,
    String(facts.programVersionNo),
    facts.qualificationLevel,
    facts.awardingBody,
    facts.deliveryMode,
    facts.startedOn,
    String(facts.durationMonths),
    facts.issuedOn,
  ].join('\n');
}

/** SHA-256 of the canonical text. */
export function letterFactsDigest(letterId: string, facts: LetterFacts): Buffer {
  return createHash('sha256').update(letterFactsText(letterId, facts), 'utf8').digest();
}
