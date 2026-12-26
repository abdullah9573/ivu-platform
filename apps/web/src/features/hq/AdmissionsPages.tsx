'use client';

import { HubPage } from './shared';

/** Admissions: the hub of the exception and duplicate-person queues (task 43). */
export function AdmissionsHub() {
  return (
    <HubPage
      title="Admissions"
      intro="Decisions only headquarters may take. A franchise can never override them."
      links={[
        {
          href: '/hq/admissions/exceptions',
          label: 'Eligibility exceptions',
          text: 'Applicants the entry rule did not pass, sent by a counsellor for your decision.',
        },
        {
          href: '/hq/admissions/duplicates',
          label: 'Possible duplicate persons',
          text: 'New applicants who may already be in the record. Decide whether they are one person.',
        },
        {
          href: '/hq/admissions/identity',
          label: 'Identity checks',
          text: "Record how an applicant's identity was checked. An offer needs it.",
        },
      ]}
    />
  );
}

export { DuplicatesPage } from './DuplicatesPage';
export { ExceptionsPage } from './ExceptionsPage';
