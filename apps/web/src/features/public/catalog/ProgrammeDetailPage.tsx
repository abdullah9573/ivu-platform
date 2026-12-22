'use client';

import type { PublicCatalogEntryDetail } from '@ivu/contracts';
import { Banner, Button } from '@/design-system';
import { formatDateTime, formatDayMonth, formatMinor, formatTableDate } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { usePublicCatalogEntry } from '@/lib/useApi';
import {
  canApply,
  CLOSED_REASON,
  countryName,
  CRITERION_LABEL,
  DEADLINE_LABEL,
  DELIVERY_LABEL,
  formatCredits,
  formatDuration,
  LEVEL_LABEL,
  tuitionOf,
} from './labels';
import { PageHero } from './PageHero';

/** The sections of the page, in the order of pages 05 and 06, for the "On this page" links. */
const SECTIONS = [
  { id: 'study', label: 'What you study' },
  { id: 'learn', label: 'How you learn' },
  { id: 'entry', label: 'Entry requirements' },
  { id: 'fees', label: 'Fees' },
  { id: 'award', label: 'Who awards it' },
  { id: 'dates', label: 'Key dates' },
  { id: 'apply', label: 'How to apply' },
] as const;

/** A section of the page: the heading on the left, the content on the right (page 05). */
function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="pp-section" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title}</h2>
      <div className="pp-section-body">{children}</div>
    </section>
  );
}

/** The courses grouped by the session the programme recommends, then the ones with no session. */
function courseGroups(courses: PublicCatalogEntryDetail['courses']) {
  const groups = new Map<string, PublicCatalogEntryDetail['courses']>();
  const sorted = [...courses].sort(
    (a, b) => (a.recommendedSessionNo ?? 999) - (b.recommendedSessionNo ?? 999),
  );
  for (const c of sorted) {
    const name =
      c.recommendedSessionNo === null ? 'Any session' : `Session ${c.recommendedSessionNo}`;
    groups.set(name, [...(groups.get(name) ?? []), c]);
  }
  return [...groups.entries()];
}

function WhatYouStudy({ p }: { p: PublicCatalogEntryDetail }) {
  return (
    <Section id="study" title="What you study">
      <p>
        {formatCredits(p.totalCreditsX100, p.creditType)} in total, over{' '}
        {formatDuration(p.durationMonths).toLowerCase()}.
      </p>
      {p.courses.length > 0 ? (
        <div className="pp-courses">
          {courseGroups(p.courses).map(([name, list]) => (
            <div key={name}>
              <h3>{name}</h3>
              <ul>
                {list.map((c) => (
                  <li key={c.code}>
                    <span>{c.title}</span>
                    <span className="pp-course-meta">
                      {c.code}
                      {c.kind === 'elective' ? ' · Option' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
      {p.outcomes.length > 0 ? (
        <>
          <h3 className="pp-subhead">What you will be able to do</h3>
          <ul className="pp-bullets">
            {p.outcomes.map((o) => (
              <li key={o.code}>{o.description}</li>
            ))}
          </ul>
        </>
      ) : null}
    </Section>
  );
}

function HowYouLearn({ p }: { p: PublicCatalogEntryDetail }) {
  return (
    <Section id="learn" title="How you learn">
      <p>
        Live classes are taught online by an AI professor, which explains the approved course
        material and answers questions as you ask them. Between classes you practise with an AI
        tutor. People at IVU stay in charge of your results.
      </p>
      <div className="pp-pillars">
        <div className="pp-pillar" data-kind="ai">
          <h3>AI teaches</h3>
          <p>Live classes, practice and quick feedback, at any hour. Always labelled as AI.</p>
        </div>
        <div className="pp-pillar" data-kind="human">
          <h3>People decide</h3>
          <p>IVU academics review and release every grade. An AI never makes the final decision.</p>
        </div>
        {p.deliveryMode === 'online' ? null : (
          <div className="pp-pillar" data-kind="centre">
            <h3>Centres support</h3>
            <p>Study rooms and help from staff at an approved IVU centre near you.</p>
          </div>
        )}
      </div>
    </Section>
  );
}

function EntryRequirements({ p }: { p: PublicCatalogEntryDetail }) {
  const rows = [...p.entryCriteria].sort((a, b) => a.position - b.position);
  return (
    <Section id="entry" title="Entry requirements">
      <p>We look at your whole application. These are the usual requirements.</p>
      {rows.length > 0 ? (
        <table className="pp-table">
          <caption>Entry requirements for students in {countryName(p.countryCode)}</caption>
          <thead>
            <tr>
              <th scope="col">Requirement</th>
              <th scope="col">What we ask for</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.position}>
                <th scope="row">{CRITERION_LABEL[c.kind]}</th>
                <td>{c.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <p className="pp-note">
        Studied in another country? An admissions officer compares your qualifications through our
        equivalence process.
      </p>
    </Section>
  );
}

function Fees({ p }: { p: PublicCatalogEntryDetail }) {
  const currencies = [...new Set(p.fees.map((f) => f.currency))];
  return (
    <Section id="fees" title="Fees">
      <p>
        Fees for students in <strong>{countryName(p.countryCode)}</strong>, from the fee schedule
        approved for this programme.
      </p>
      {p.fees.length > 0 ? (
        <dl className="pp-fees">
          {p.fees.map((f) => (
            <div key={f.code}>
              <dt>{f.description}</dt>
              <dd>{f.amountMinor === '0' ? 'Free' : formatMinor(f.amountMinor, f.currency)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p>The fees for this intake are not published yet.</p>
      )}
      {currencies.length > 0 ? (
        <p className="pp-note">Prices are in {currencies.join(' and ')}.</p>
      ) : null}
    </Section>
  );
}

/**
 * The awarding body and recognition notes, word for word from the catalog API, which copies them
 * from the signed programme authorization (HEF-03, Decisions 16). Nothing about recognition is
 * ever written into this page: without the API's text the page says only that none is shown.
 */
function WhoAwardsIt({ p }: { p: PublicCatalogEntryDetail }) {
  return (
    <Section id="award" title="Who awards it">
      {p.recognition ? (
        <>
          <dl className="pp-award">
            <div>
              <dt>Awarding body</dt>
              <dd>{p.recognition.awardingBody}</dd>
            </div>
            <div>
              <dt>Recognition notes</dt>
              <dd className="pp-award-notes">{p.recognition.recognitionNotes}</dd>
            </div>
          </dl>
          <p className="pp-note">
            Shown exactly as written in this programme&apos;s approval for{' '}
            {countryName(p.countryCode)}. Read it before you pay.
          </p>
        </>
      ) : (
        <p>
          The awarding body and recognition notes are shown only while this programme is approved
          for applications in {countryName(p.countryCode)}. They are not shown now.
        </p>
      )}
    </Section>
  );
}

function KeyDates({ p }: { p: PublicCatalogEntryDetail }) {
  return (
    <Section id="dates" title="Key dates">
      <table className="pp-table">
        <caption>{p.intake.sessionName} intake</caption>
        <tbody>
          <tr>
            <th scope="row">Applications close</th>
            <td>{formatDateTime(p.intake.applicationDeadline)}</td>
          </tr>
          <tr>
            <th scope="row">First session starts</th>
            <td>{formatTableDate(p.intake.startsOn)}</td>
          </tr>
          {p.deadlines.map((d) => (
            <tr key={`${d.kind}-${d.at}`}>
              <th scope="row">{DEADLINE_LABEL[d.kind]}</th>
              <td>{formatDateTime(d.at)}</td>
            </tr>
          ))}
          <tr>
            <th scope="row">First session ends</th>
            <td>{formatTableDate(p.intake.endsOn)}</td>
          </tr>
        </tbody>
      </table>
    </Section>
  );
}

const STEPS = [
  { title: 'Choose your programme and intake', text: 'You are here.' },
  {
    title: 'Apply online',
    text: 'Create your account, answer a few questions and upload your certificates.',
  },
  {
    title: 'A person checks your application',
    text: 'An admissions officer reviews it. An AI never decides on your application.',
  },
  { title: 'Get your decision', text: 'By email and on your applications page.' },
];

function HowToApply({ p }: { p: PublicCatalogEntryDetail }) {
  const ask = `/enquire?entry=${encodeURIComponent(p.id)}`;
  return (
    <Section id="apply" title="How to apply">
      {canApply(p) ? (
        <>
          <ol className="pp-steps">
            {STEPS.map((s, i) => (
              <li key={s.title}>
                <span className="pp-step-no" aria-hidden="true">
                  {i + 1}
                </span>
                <div>
                  <h3>{s.title}</h3>
                  <p>{s.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <p>
            Apply by <strong>{formatDateTime(p.intake.applicationDeadline)}</strong>. You do not pay
            anything to apply.
          </p>
          <div className="pp-actions">
            <Button variant="primary" size="lg" href={`/apply/${p.id}`}>
              Start my application
            </Button>
            <a href={ask}>Ask a question about this programme</a>
          </div>
        </>
      ) : (
        <>
          <Banner tone="info" title="This programme is not open for applications.">
            {p.closedReason
              ? CLOSED_REASON[p.closedReason]
              : CLOSED_REASON.authorization_not_current}
          </Banner>
          <div className="pp-actions">
            <a href="/programmes">See the programmes that are open</a>
            <a href={ask}>Ask a question about this programme</a>
          </div>
        </>
      )}
    </Section>
  );
}

/** The programme page itself, once the entry has loaded. */
function ProgrammeDetail({ p }: { p: PublicCatalogEntryDetail }) {
  const tuition = tuitionOf(p);
  const open = canApply(p);
  return (
    <div className="pp-page">
      <PageHero
        crumbs={[
          { label: 'Home', href: '/' },
          { label: 'Programmes', href: '/programmes' },
          { label: p.title },
        ]}
        eyebrow={`${LEVEL_LABEL[p.program.level]} · ${p.program.code}`}
        title={p.title}
        lead={
          open
            ? `Open for applications for the ${p.intake.sessionName} intake, for students in ${countryName(p.countryCode)}.`
            : `Not open for applications. ${p.closedReason ? CLOSED_REASON[p.closedReason] : CLOSED_REASON.authorization_not_current}`
        }
      >
        <dl className="pp-facts">
          <div>
            <dt>Length</dt>
            <dd>{formatDuration(p.durationMonths)}</dd>
          </div>
          <div>
            <dt>Starts</dt>
            <dd>{formatTableDate(p.intake.startsOn)}</dd>
          </div>
          <div>
            <dt>Study</dt>
            <dd>
              {DELIVERY_LABEL[p.deliveryMode]}, for students in {countryName(p.countryCode)}
            </dd>
          </div>
          {tuition ? (
            <div>
              <dt>Tuition</dt>
              <dd>
                {formatMinor(tuition.amountMinor, tuition.currency)}{' '}
                <span className="pp-fee-note">{tuition.description.toLowerCase()}</span>
              </dd>
            </div>
          ) : null}
        </dl>
      </PageHero>
      <nav className="pp-subnav" aria-label="On this page">
        <ul className="pp-wrap">
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <a href={`#${s.id}`}>{s.label}</a>
            </li>
          ))}
        </ul>
      </nav>
      <div className="pp-wrap pp-sections">
        <WhatYouStudy p={p} />
        <HowYouLearn p={p} />
        <EntryRequirements p={p} />
        <Fees p={p} />
        <WhoAwardsIt p={p} />
        <KeyDates p={p} />
        <HowToApply p={p} />
        <p className="pp-version">
          Catalogue version {p.catalogVersion}, in effect from {formatDayMonth(p.effectiveFrom)}{' '}
          {p.effectiveFrom.slice(0, 4)}.
        </p>
      </div>
    </div>
  );
}

/**
 * One programme ("2. Public site and sign-in", pages 05 and 06), from the public catalog API of
 * task 22. "Start my application" shows only for an entry that is open and has an approved
 * authorization (Decisions 16); any other entry says it is not open, and why.
 */
export function ProgrammeDetailPage() {
  const { id = '' } = useParams();
  const q = usePublicCatalogEntry(id);
  return (
    <div className="pp-state">
      <QueryState q={q}>{(p) => <ProgrammeDetail p={p} />}</QueryState>
    </div>
  );
}
