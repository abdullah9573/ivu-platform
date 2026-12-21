'use client';

import { Button, EmptyState, TextField } from '@/design-system';
import { safeHref } from '@/lib/safeHref';
import { useViewer } from '@/features/auth/useViewer';
import { navFor, portalOfPath } from '@/features/auth/portals';
import { useLocation, useNavigate, useQueryParams } from '@/lib/router';
import { useCourses, useEvents } from '@/lib/useApi';

interface Hit {
  label: string;
  href: string;
  kind: string;
}

function Results({ term, hits }: { term: string; hits: Hit[] }) {
  if (hits.length === 0)
    return <EmptyState title="Nothing found" text={`Try a shorter word than "${term}".`} />;
  return (
    <ul className="schedule">
      {hits.map((h) => (
        <li key={`${h.kind}-${h.href}-${h.label}`}>
          <span className="muted">{h.kind}</span>
          <a href={safeHref(h.href)}>{h.label}</a>
        </li>
      ))}
    </ul>
  );
}

const matching = (hits: Hit[], term: string) =>
  hits.filter((h) => h.label.toLowerCase().includes(term.toLowerCase()));

function StudentResults({ term, pages }: { term: string; pages: Hit[] }) {
  const courses = useCourses();
  const events = useEvents();
  const hits = [
    ...pages,
    ...(courses.data ?? []).map((c) => ({
      label: `${c.code} ${c.title}`,
      href: `/app/courses/${c.id}`,
      kind: 'Course',
    })),
    ...(events.data ?? []).map((e) => ({ label: e.title, href: e.href, kind: e.kind })),
  ];
  return <Results term={term} hits={matching(hits, term)} />;
}

/** Searches what this person may open. Record search comes with the API. */
export function SearchPage() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const params = useQueryParams();
  const viewer = useViewer();
  const term = (params.get('q') ?? '').trim();
  const portal = portalOfPath(pathname);
  const pages = navFor(portal, viewer.permissions).map((n) => ({
    label: n.label,
    href: n.href,
    kind: 'Page',
  }));
  return (
    <>
      <h1>Search results</h1>
      {/* The page has its own box: the top bar's box is hidden on narrow screens, where the top
          bar links here instead (Design README, Layout: search on every page). */}
      <form
        role="search"
        className="search-form"
        onSubmit={(e) => {
          e.preventDefault();
          const q = String(new FormData(e.currentTarget).get('q') ?? '').trim();
          navigate(q ? `${pathname}?q=${encodeURIComponent(q)}` : pathname);
        }}
      >
        <TextField label="Search for" name="q" type="search" defaultValue={term} key={term} />
        <Button type="submit">Search</Button>
      </form>
      {!term ? (
        <EmptyState title="Type a word to search" text="Use the search box above." />
      ) : portal === 'student' ? (
        <StudentResults term={term} pages={pages} />
      ) : (
        <Results term={term} hits={matching(pages, term)} />
      )}
    </>
  );
}
