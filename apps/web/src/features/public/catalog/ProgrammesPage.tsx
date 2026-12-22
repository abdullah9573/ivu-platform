'use client';

import type { PublicCatalogEntry } from '@ivu/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { Banner, Button, EmptyState, Skeleton } from '@/design-system';
import { formatDateTime, formatMinor, formatMonthYear } from '@/lib/format';
import { usePublicCatalog } from '@/lib/useApi';
import {
  CLOSED_REASON,
  canApply,
  countryName,
  DELIVERY_LABEL,
  formatDuration,
  LEVEL_LABEL,
  tuitionOf,
} from './labels';
import { PageHero } from './PageHero';

/** One programme of the list, laid out as a row of page 04: title, what it is, then the facts. */
function ProgrammeRow({ entry }: { entry: PublicCatalogEntry }) {
  const tuition = tuitionOf(entry);
  const open = canApply(entry);
  return (
    <li className="pp-item">
      <div className="pp-item-main">
        <h3>
          <a href={`/programmes/${entry.id}`}>{entry.title}</a>
        </h3>
        <p className="pp-item-meta">
          {LEVEL_LABEL[entry.program.level]} · {DELIVERY_LABEL[entry.deliveryMode]} · For students
          in {countryName(entry.countryCode)}
        </p>
        {open ? null : (
          <p className="pp-closed">
            <strong>Not open for applications.</strong>{' '}
            {entry.closedReason
              ? CLOSED_REASON[entry.closedReason]
              : CLOSED_REASON.authorization_not_current}
          </p>
        )}
      </div>
      <dl className="pp-item-facts">
        <div>
          <dt>Length</dt>
          <dd>{formatDuration(entry.durationMonths)}</dd>
        </div>
        <div>
          <dt>Starts</dt>
          <dd>{formatMonthYear(entry.intake.startsOn)}</dd>
        </div>
        {tuition ? (
          <div>
            <dt>Tuition</dt>
            <dd>
              {formatMinor(tuition.amountMinor, tuition.currency)}
              <span className="pp-fee-note"> {tuition.description.toLowerCase()}</span>
            </dd>
          </div>
        ) : null}
        {open ? (
          <div>
            <dt>Apply by</dt>
            <dd>{formatDateTime(entry.intake.applicationDeadline)}</dd>
          </div>
        ) : null}
      </dl>
    </li>
  );
}

/**
 * The public programme catalogue ("2. Public site and sign-in", page 04), from the public catalog
 * API of task 22: keyset pages of at most 20 (here the default of 10), loaded one after another
 * with "Show more programmes". The API filters by the student's country only; the design's level,
 * subject, study-mode and text search filters wait for the API (TODO(M1-22b)), because filtering
 * one loaded page in the browser would hide programmes on the pages not loaded yet.
 */
export function ProgrammesPage() {
  const countryId = useId();
  const [country, setCountry] = useState('');
  const q = usePublicCatalog(country);
  // The countries offered are only those with published programmes on the pages loaded so far,
  // so the filter never names a market IVU has not opened (SRS section 30).
  // TODO(M1-22b): take the full list of markets from the API.
  const all = usePublicCatalog('');
  const countries = [
    ...new Set([
      ...(all.data?.pages.flatMap((p) => p.items.map((e) => e.countryCode)) ?? []),
      ...(country ? [country] : []),
    ]),
  ].sort((a, b) => countryName(a).localeCompare(countryName(b)));
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const list = useRef<HTMLUListElement>(null);
  const shownBefore = useRef(0);

  // After "Show more", focus moves to the first new programme, so a keyboard or screen reader user
  // carries on from where the list grew instead of starting again at the top (WCAG 2.4.3).
  useEffect(() => {
    const before = shownBefore.current;
    if (before > 0 && items.length > before)
      list.current?.querySelectorAll<HTMLAnchorElement>('.pp-item h3 a')[before]?.focus();
  }, [items.length]);

  const where = country ? ` for students in ${countryName(country)}` : '';

  return (
    <div className="pp-page">
      <PageHero
        crumbs={[{ label: 'Home', href: '/' }, { label: 'Programmes' }]}
        title="Programmes"
        lead="Every programme shows its length, start date, fees and deadline up front, and its page says who awards it."
      />
      <div className="pp-wrap pp-catalog">
        <aside className="pp-filters" aria-labelledby={`${countryId}-heading`}>
          <h2 id={`${countryId}-heading`}>Filter</h2>
          <div className="ivu-field">
            <label className="ivu-label" htmlFor={countryId}>
              Studying from
            </label>
            <span className="ivu-hint" id={`${countryId}-hint`}>
              Programmes, fees and approvals differ by country.
            </span>
            <select
              id={countryId}
              className="ivu-input"
              value={country}
              aria-describedby={`${countryId}-hint`}
              onChange={(e) => {
                shownBefore.current = 0;
                setCountry(e.target.value);
              }}
            >
              <option value="">All countries</option>
              {countries.map((c) => (
                <option key={c} value={c}>
                  {countryName(c)}
                </option>
              ))}
            </select>
          </div>
          <p className="pp-filter-note">
            Questions about a programme? Open its page and choose <em>Ask a question</em>. A member
            of our admissions team replies.
          </p>
        </aside>
        <section className="pp-results" aria-labelledby={`${countryId}-results`}>
          <h2 id={`${countryId}-results`} className="pp-results-title">
            Programmes{where}
          </h2>
          {q.isLoading ? <Skeleton /> : null}
          {q.error && !q.data ? (
            <Banner tone="danger" title="We could not load the programmes.">
              Refresh the page. If it keeps happening, try again later.
            </Banner>
          ) : null}
          {q.data && items.length === 0 ? (
            <EmptyState
              title="No programmes to show"
              text="No programme is open to students from this country yet. Choose another country, or all countries."
            />
          ) : null}
          {items.length > 0 ? (
            <ul ref={list} className="pp-list">
              {items.map((e) => (
                <ProgrammeRow key={e.id} entry={e} />
              ))}
            </ul>
          ) : null}
          <p className="pp-count" role="status">
            {items.length > 0
              ? `Showing ${items.length} programme${items.length === 1 ? '' : 's'}${where}.`
              : ''}
          </p>
          {q.error && q.data ? (
            <Banner tone="danger" title="We could not load more programmes.">
              Try again in a moment.
            </Banner>
          ) : null}
          {q.hasNextPage ? (
            <div>
              <Button
                disabled={q.isFetchingNextPage}
                onClick={() => {
                  shownBefore.current = items.length;
                  void q.fetchNextPage();
                }}
              >
                {q.isFetchingNextPage ? 'Loading more programmes' : 'Show more programmes'}
              </Button>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
