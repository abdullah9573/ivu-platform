import type {
  CourseEnrolmentStatus,
  HoldBlocks,
  InvoiceState,
  ProgramEnrollmentStatus,
} from '@/lib/contracts/student';

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** How an invoice's state reads. The state itself comes from the server. */
export const INVOICE_STATE: Record<InvoiceState, { label: string; tone: Tone }> = {
  unpaid: { label: 'Due', tone: 'warning' },
  'part-paid': { label: 'Part paid', tone: 'warning' },
  paid: { label: 'Paid', tone: 'success' },
  overdue: { label: 'Overdue', tone: 'danger' },
  credited: { label: 'Credited', tone: 'neutral' },
};

/** How a course enrollment's status reads. A withdrawal stays on the record as W. */
export const COURSE_STATUS: Record<CourseEnrolmentStatus, { label: string; tone: Tone }> = {
  enrolled: { label: 'Enrolled', tone: 'success' },
  dropped: { label: 'Dropped', tone: 'neutral' },
  withdrawn: { label: 'Withdrawn (W)', tone: 'neutral' },
  completed: { label: 'Completed', tone: 'success' },
};

/** How a program enrollment's status reads. */
export const PROGRAM_STATUS: Record<ProgramEnrollmentStatus, { label: string; tone: Tone }> = {
  active: { label: 'Studying', tone: 'success' },
  completed: { label: 'Completed', tone: 'success' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral' },
  transferred_out: { label: 'Transferred', tone: 'neutral' },
  dismissed: { label: 'Ended', tone: 'neutral' },
};

/** What each kind of block stops, in plain words. */
const BLOCK_LABEL: Record<keyof HoldBlocks, string> = {
  registration: 'Choosing new courses',
  examEntry: 'Entering exams',
  award: 'Receiving your award',
  officialTranscript: 'Getting an official transcript',
};

/** The things a hold stops, as plain words, in a fixed order. */
export const blockedBy = (blocks: HoldBlocks): string[] =>
  (Object.keys(BLOCK_LABEL) as (keyof HoldBlocks)[])
    .filter((k) => blocks[k])
    .map((k) => BLOCK_LABEL[k]);

/** Said wherever holds or arrears show (FINF-07, FMS-08, REG-06). */
export const RECORDS_STAY_OPEN =
  'A hold never stops you seeing the grades and records you have already earned, or your essential learning.';

/**
 * The rule for holds, word for word on the holds page (owner decision 2026-12-21; FINF-07, FMS-08,
 * REG-06).
 */
export const HOLD_RULE =
  'No fees or administrative hold stops you seeing your earned records, getting an unofficial transcript, or having your results released. Only the registrar can withhold an official transcript or your award, by hand and with a recorded reason.';
