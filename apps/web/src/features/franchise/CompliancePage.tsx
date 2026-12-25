'use client';

import { StatusChip } from '@/design-system';
import { formatDate } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useFranchiseLaterPhase } from '@/lib/useApi';
import { LockedButton, PageHead } from './ui';

/**
 * Compliance and contract (SRS OPS-11, FMS-06), laid out as screen design 07 page 06: the
 * quarterly audit checklist, staff training and the agreement. The feature is later-phase: the
 * page renders only in mock mode under the sample-data banner of LaterPhaseGate, and every upload
 * is locked (Decisions 22, 23). The safeguarding report form (task 47) stays reachable from here.
 */
export function CompliancePage() {
  const q = useFranchiseLaterPhase(true);
  return (
    <QueryState q={q}>
      {({ compliance: c }) => (
        <>
          <PageHead
            title="Compliance and contract"
            sub="What IVU needs from your centre, and the terms you agreed."
          />
          <div className="split">
            <div>
              <section className="check-box" aria-labelledby="audit-title">
                <header>
                  <h2 id="audit-title">{c.audit.title}</h2>
                  <StatusChip tone="warning">
                    {`Due ${formatDate(c.audit.due)} · ${c.audit.done} of ${c.audit.total} done`}
                  </StatusChip>
                </header>
                <ul>
                  {c.audit.items.map((i) => (
                    <li key={i.title}>
                      <span>
                        <StatusChip tone={i.done ? 'success' : 'warning'}>
                          {i.done ? 'Done' : 'To do'}
                        </StatusChip>{' '}
                        <strong>{i.title}</strong>
                        <br />
                        <span className="muted">{i.note}</span>
                      </span>
                      {i.done ? (
                        <span className="muted">View comes later</span>
                      ) : (
                        <LockedButton>Upload</LockedButton>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
              <section className="app-group">
                <h2>Staff training</h2>
                <dl className="facts">
                  {c.training.map((t) => (
                    <div key={t.name}>
                      <dt>
                        <strong>{t.name}</strong>
                        <br />
                        {t.role}
                      </dt>
                      <dd>
                        <StatusChip tone={t.tone}>{t.status}</StatusChip>
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
              <nav aria-label="Related pages" className="row related-links">
                <a href="/franchise/quality/safeguarding">Report a safeguarding concern</a>
              </nav>
            </div>
            <aside className="split-aside">
              <section className="app-group">
                <h2>My agreement</h2>
                <dl className="facts">
                  {c.agreement.map((f) => (
                    <div key={f.label}>
                      <dt>{f.label}</dt>
                      <dd>{f.value}</dd>
                    </div>
                  ))}
                </dl>
                <span className="muted">Download signed agreement (PDF) comes later</span>
              </section>
              <div className="side-note">
                <h3>If something is late</h3>
                <p>
                  IVU may pause new enrolments until it is fixed. Current students always keep their
                  classes, grades and records.
                </p>
              </div>
            </aside>
          </div>
        </>
      )}
    </QueryState>
  );
}
