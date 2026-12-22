'use client';

import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useAuth } from '@/features/auth/AuthContext';
import { canOpen } from '@/features/auth/portals';
import { useViewer } from '@/features/auth/useViewer';
import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { ApiError, type Viewer } from '@/lib/api';
import { QueryState } from '@/lib/QueryState';
import { PageHead } from '@/layouts/Screen';

/**
 * A headquarters query: its cache belongs to the viewer's tenant, so a switch never shows another
 * tenant's rows, and it is not retried on a refusal (a 404 stays a 404).
 */
export function useHqQuery<T>(key: string, load: (viewer: Viewer) => Promise<T>, enabled = true) {
  const viewer = useViewer();
  return useQuery({
    queryKey: ['hq', key, viewer.tenantId],
    queryFn: () => load(viewer),
    enabled,
    retry: (count, e) => !(e instanceof ApiError && e.status < 500) && count < 2,
  });
}

/**
 * Loading and error states of a headquarters page. A 404, which is also how the API answers for
 * anything outside the caller's scope, shows the plain "not found" page and never hints that the
 * record exists (data model 4.3, CONTRIBUTING.md section 4).
 */
export function HqQueryState<T>({
  q,
  children,
}: {
  q: { data?: T; isLoading: boolean; error: unknown };
  children: (data: T) => ReactNode;
}) {
  if (q.error instanceof ApiError && q.error.status === 404) return <NotFoundPage />;
  return <QueryState q={q}>{children}</QueryState>;
}

/** True when the signed-in person may open this headquarters page (the menu's own rule). */
export function useMayOpen(): (href: string) => boolean {
  const { tenantFor } = useAuth();
  const granted = tenantFor('hq')?.permissions ?? [];
  return (href) => canOpen(href, 'hq', granted);
}

/** One page a hub links to. */
export interface HubLink {
  href: string;
  label: string;
  text: string;
}

/**
 * A short hub page: the operations pages of one area that this person may open, each with one
 * line on what it is for (Design principle 3, "show less, then let people open more"). A link the
 * person's permissions do not open is not shown.
 */
export function HubPage({
  title,
  intro,
  links,
}: {
  title: string;
  intro: string;
  links: HubLink[];
}) {
  const mayOpen = useMayOpen();
  const shown = links.filter((l) => mayOpen(l.href));
  return (
    <>
      <PageHead title={title} meta={intro} />
      <section className="app-group" aria-label={title}>
        <ul className="hub-links">
          {shown.map((l) => (
            <li key={l.href}>
              <a href={l.href}>{l.label}</a>
              <p className="muted">{l.text}</p>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
