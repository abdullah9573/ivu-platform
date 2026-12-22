'use client';

import {
  CatalogDeliveryModeSchema,
  CatalogProgramLevelSchema,
  MAX_PUBLIC_CATALOG_SEARCH_LENGTH,
  PublicCatalogQuerySchema,
  type CatalogDeliveryMode,
  type CatalogProgramLevel,
  type PublicCatalogEntry,
} from '@ivu/contracts';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Banner, Button, EmptyState, Skeleton } from '@/design-system';
import { formatDateTime, formatMinor, formatMonthYear } from '@/lib/format';
import { usePublicCatalog, usePublicCatalogFilters } from '@/lib/useApi';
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

/** Adds or removes one value of a multi-choice filter. */
function toggle<T>(list: readonly T[], value: T, on: boolean): T[] {
  return on ? [...list, value] : list.filter((v) => v !== value);
}

/** A group of checkboxes with a visible legend: one filter of page 04. */
function CheckGroup<T extends string>({
  legend,
  options,
  chosen,
  onChange,
}: {
  legend: string;
  options: readonly { value: T; label: string }[];
  chosen: readonly T[];
  onChange: (next: T[]) => void;
}) {
  return (
    <fieldset className="pp-filter-group">
      <legend>{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className="ivu-check">
          <input
            type="checkbox"
            checked={chosen.includes(o.value)}
            onChange={(e) => onChange(toggle(chosen, o.value, e.target.checked))}
          />
          <span>{o.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

const LEVEL_OPTIONS = CatalogProgramLevelSchema.options.map((value) => ({
  value,
  label: LEVEL_LABEL[value],
}));
const MODE_OPTIONS = CatalogDeliveryModeSchema.options.map((value) => ({
  value,
  label: DELIVERY_LABEL[value],
}));

/**
 * The public programme catalogue ("2. Public site and sign-in", page 04), from the public catalog
 * API of tasks 22 and 22b: keyset pages of at most 20 (here the default of 10), loaded one after
 * another with "Show more programmes". The search words, level, subject, study mode and country
 * are applied by the API before paging, so a loaded page never hides a programme a later page
 * holds. The countries and subjects offered come from the API's filters route: only markets and
 * subjects with a programme the public list shows (SRS section 30). The design's per-option
 * counts are left out: they would cost a gate check of every published entry on each change.
 */
export function ProgrammesPage() {
  const id = useId();
  const [country, setCountry] = useState('');
  const [levels, setLevels] = useState<CatalogProgramLevel[]>([]);
  const [subjects, setSubjects] = useState<string[]>([]);
  const [modes, setModes] = useState<CatalogDeliveryMode[]>([]);
  // What the search box holds, and the search sent (on Search, not on every key).
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [searchError, setSearchError] = useState('');
  const query = usePublicCatalog({ country, levels, subjects, modes, q });
  const options = usePublicCatalogFilters();
  const countries = [
    ...new Set([...(options.data?.countries ?? []), ...(country ? [country] : [])]),
  ].sort((a, b) => countryName(a).localeCompare(countryName(b)));
  const subjectOptions = (options.data?.subjects ?? []).map((s) => ({
    value: s.code,
    label: s.name,
  }));
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];
  const list = useRef<HTMLUListElement>(null);
  const shownBefore = useRef(0);
  const filtered =
    Boolean(country || q) || levels.length > 0 || subjects.length > 0 || modes.length > 0;

  // After "Show more", focus moves to the first new programme, so a keyboard or screen reader user
  // carries on from where the list grew instead of starting again at the top (WCAG 2.4.3).
  useEffect(() => {
    const before = shownBefore.current;
    if (before > 0 && items.length > before)
      list.current?.querySelectorAll<HTMLAnchorElement>('.pp-item h3 a')[before]?.focus();
  }, [items.length]);

  /** Any filter change starts the list again from its first page. */
  const changed =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      shownBefore.current = 0;
      set(value);
    };

  const search = (e: FormEvent) => {
    e.preventDefault();
    const words = typed.trim();
    // The contract's own check, so the message comes before the request (task 22b).
    if (words && !PublicCatalogQuerySchema.shape.q.safeParse(words).success) {
      setSearchError(
        `Use letters and numbers only, up to ${MAX_PUBLIC_CATALOG_SEARCH_LENGTH} characters.`,
      );
      return;
    }
    setSearchError('');
    changed(setQ)(words);
  };

  const clearAll = () => {
    shownBefore.current = 0;
    setCountry('');
    setLevels([]);
    setSubjects([]);
    setModes([]);
    setTyped('');
    setQ('');
    setSearchError('');
  };

  const where = country ? ` for students in ${countryName(country)}` : '';

  return (
    <div className="pp-page">
      <PageHero
        crumbs={[{ label: 'Home', href: '/' }, { label: 'Programmes' }]}
        title="Programmes"
        lead="Every programme shows its length, start date, fees and deadline up front, and its page says who awards it."
      >
        <form className="pp-search" role="search" onSubmit={search} noValidate>
          <label className="ivu-visually-hidden" htmlFor={`${id}-q`}>
            Search programmes
          </label>
          <input
            id={`${id}-q`}
            className="ivu-input"
            type="search"
            value={typed}
            maxLength={MAX_PUBLIC_CATALOG_SEARCH_LENGTH}
            placeholder="Search programmes, for example computer"
            aria-invalid={searchError ? true : undefined}
            aria-describedby={searchError ? `${id}-q-error` : undefined}
            onChange={(e) => setTyped(e.target.value)}
          />
          <Button type="submit">Search</Button>
          {searchError ? (
            <p id={`${id}-q-error`} className="pp-search-error" role="alert">
              {searchError}
            </p>
          ) : null}
        </form>
      </PageHero>
      <div className="pp-wrap pp-catalog">
        <aside className="pp-filters" aria-labelledby={`${id}-heading`}>
          <div className="pp-filters-head">
            <h2 id={`${id}-heading`}>Filter</h2>
            {filtered ? (
              <button type="button" className="pp-clear" onClick={clearAll}>
                Clear all
              </button>
            ) : null}
          </div>
          <CheckGroup
            legend="Level"
            options={LEVEL_OPTIONS}
            chosen={levels}
            onChange={changed(setLevels)}
          />
          {subjectOptions.length > 0 ? (
            <CheckGroup
              legend="Subject"
              options={subjectOptions}
              chosen={subjects}
              onChange={changed(setSubjects)}
            />
          ) : null}
          <CheckGroup
            legend="How you study"
            options={MODE_OPTIONS}
            chosen={modes}
            onChange={changed(setModes)}
          />
          <div className="ivu-field">
            <label className="ivu-label" htmlFor={`${id}-country`}>
              Studying from
            </label>
            <span className="ivu-hint" id={`${id}-country-hint`}>
              Programmes, fees and approvals differ by country.
            </span>
            <select
              id={`${id}-country`}
              className="ivu-input"
              value={country}
              aria-describedby={`${id}-country-hint`}
              onChange={(e) => changed(setCountry)(e.target.value)}
            >
              <option value="">All countries</option>
              {countries.map((c) => (
                <option key={c} value={c}>
                  {countryName(c)}
                </option>
              ))}
            </select>
          </div>
          {options.error && !options.data ? (
            <p className="pp-filter-note">
              We could not load the list of countries and subjects. The other filters still work.
            </p>
          ) : null}
          <p className="pp-filter-note">
            Questions about a programme? Open its page and choose <em>Ask a question</em>. A member
            of our admissions team replies.
          </p>
        </aside>
        <section className="pp-results" aria-labelledby={`${id}-results`}>
          <h2 id={`${id}-results`} className="pp-results-title">
            Programmes{where}
          </h2>
          {query.isLoading ? <Skeleton /> : null}
          {query.error && !query.data ? (
            <Banner tone="danger" title="We could not load the programmes.">
              Refresh the page. If it keeps happening, try again later.
            </Banner>
          ) : null}
          {query.data && items.length === 0 ? (
            <EmptyState
              title="No programmes match"
              text={
                filtered
                  ? 'Try fewer filters or other words, or clear all filters.'
                  : 'No programme is open for applications yet. Please come back later.'
              }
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
          {query.error && query.data ? (
            <Banner tone="danger" title="We could not load more programmes.">
              Try again in a moment.
            </Banner>
          ) : null}
          {query.hasNextPage ? (
            <div>
              <Button
                disabled={query.isFetchingNextPage}
                onClick={() => {
                  shownBefore.current = items.length;
                  void query.fetchNextPage();
                }}
              >
                {query.isFetchingNextPage ? 'Loading more programmes' : 'Show more programmes'}
              </Button>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
