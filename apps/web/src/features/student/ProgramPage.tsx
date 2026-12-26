'use client';

import { Banner, EmptyState, StatusChip } from '@/design-system';
import type { AwardDisclosure } from '@/lib/contracts/student';
import { formatDate } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useMyPrograms } from '@/lib/useApi';
import { PROGRAM_STATUS } from './labels';

/**
 * Who awards the qualification and what its recognition is, word for word from the signed program
 * authorization (HEF-03, REG-02, Milestone 1 Decisions 16). The page never writes or rewords it.
 */
export function AwardFacts({ award }: { award: AwardDisclosure }) {
  return (
    <dl className="facts" style={{ maxWidth: '40rem' }}>
      <div>
        <dt>Awarding body</dt>
        <dd>{award.awardingBody}</dd>
      </div>
      {award.qualificationLevel ? (
        <div>
          <dt>Qualification</dt>
          <dd>{award.qualificationLevel}</dd>
        </div>
      ) : null}
      <div className="facts-block">
        <dt>Recognition</dt>
        <dd>{award.recognitionNotes}</dd>
      </div>
    </dl>
  );
}

/** The programmes the student studies (CMS-SIS-01, CMS-SIS-02). */
export function ProgramPage() {
  const q = useMyPrograms();
  return (
    <>
      <h1>Your programme</h1>
      <QueryState q={q}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState title="No programme yet" text="Your programme shows here once you enrol." />
          ) : (
            list.map((p) => (
              <section key={p.id} className="app-group" aria-labelledby={`prog-${p.id}`}>
                <h2 id={`prog-${p.id}`}>{p.programName}</h2>
                <p>
                  <StatusChip tone={PROGRAM_STATUS[p.status].tone}>
                    {PROGRAM_STATUS[p.status].label}
                  </StatusChip>
                </p>
                <dl className="facts" style={{ maxWidth: '40rem' }}>
                  <div>
                    <dt>Programme code</dt>
                    <dd>{p.programCode}</dd>
                  </div>
                  <div>
                    <dt>Cohort</dt>
                    <dd>{p.cohort}</dd>
                  </div>
                  <div>
                    <dt>Curriculum version</dt>
                    <dd>{p.curriculumVersion}</dd>
                  </div>
                  <div>
                    <dt>Started</dt>
                    <dd>{formatDate(`${p.startedOn}T00:00:00Z`, 'UTC')}</dd>
                  </div>
                  {p.completedOn ? (
                    <div>
                      <dt>Completed</dt>
                      <dd>{formatDate(`${p.completedOn}T00:00:00Z`, 'UTC')}</dd>
                    </div>
                  ) : null}
                  {p.enrolledVia ? (
                    <div>
                      <dt>Studying through</dt>
                      <dd>{p.enrolledVia}</dd>
                    </div>
                  ) : null}
                </dl>
                <p className="muted">
                  You keep this curriculum version for the whole programme, even if a newer one is
                  approved later.
                </p>
                {/* Absent means the answer carries no award (the own record), not that none is current. */}
                {p.award === undefined ? null : (
                  <>
                    <h3>Your award</h3>
                    {p.award ? (
                      <AwardFacts award={p.award} />
                    ) : (
                      <Banner tone="warning" title="Your award details are being confirmed.">
                        We show who awards your qualification once its approval is current. Contact
                        support if you have questions.
                      </Banner>
                    )}
                  </>
                )}
              </section>
            ))
          )
        }
      </QueryState>
    </>
  );
}
