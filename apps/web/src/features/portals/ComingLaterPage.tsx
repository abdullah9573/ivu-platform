'use client';

import { EmptyState } from '@/design-system';
import { PageHead } from '@/layouts/Screen';

/** A menu page of the screen designs whose feature is not built yet. */
interface ComingLater {
  title: string;
  /** One line on what the page will hold, in the design's words. */
  meta: string;
  /** Where to go meanwhile, when the pilot already has a way. */
  meanwhile?: { text: string; label: string; href: string };
}

/**
 * Menu items the screen designs show (owner decision 2026-12-22, menus) whose feature is not built
 * yet. Each page says so plainly and loads nothing, so it never shows invented records or offers an
 * action (Decisions 23). The same text shows in and outside mock mode.
 */
export const COMING_LATER: Readonly<Record<string, ComingLater>> = {
  '/app/assignments': {
    title: 'Assignments and exams',
    meta: 'Everything due, across all your courses, in one list.',
    meanwhile: {
      text: 'Until then, each course lists its own assignments.',
      label: 'Go to my courses',
      href: '/app/courses',
    },
  },
  '/staff/courses': {
    title: 'My courses',
    meta: 'The courses you teach, their AI professor and the lessons waiting for your approval.',
  },
  '/staff/awards': {
    title: 'Awards and graduation',
    meta: 'Students who completed their programme, checked before the academic board confers them.',
  },
  '/staff/curriculum': {
    title: 'Curriculum versions',
    meta: 'Programme versions waiting for review and approval by the academic board.',
  },
  '/staff/applications': {
    title: 'Applications',
    meta: 'Applications that need a person, such as a certificate equivalence check.',
  },
  '/staff/website': {
    title: 'Website editor',
    meta: 'The public pages of programmes, with changes approved before they go live.',
  },
  '/staff/help': {
    title: 'Help and support',
    meta: 'Guides for staff and a way to ask the support team.',
  },
  '/franchise/help': {
    title: 'Help and support',
    meta: 'Guides for centre staff and a way to ask IVU for help.',
  },
  '/hq/help': {
    title: 'Help and support',
    meta: 'Guides for HQ staff and a way to ask the support team.',
  },
  '/hq/brand': {
    title: 'Brand and claims',
    meta: 'What centres may say about IVU in public, checked and approved before it is used.',
  },
  '/hq/security': {
    title: 'Security and privacy',
    meta: 'Incidents, access checks and student data requests across the whole network.',
  },
};

/** The page for a menu item whose feature is not built yet. */
export function ComingLaterPage({ path }: { path: string }) {
  const page = COMING_LATER[path];
  if (!page) return null;
  return (
    <>
      <PageHead title={page.title} meta={page.meta} />
      <EmptyState
        title="This part is coming in a later phase"
        text={page.meanwhile?.text ?? 'There is nothing to do here yet.'}
        actionLabel={page.meanwhile?.label}
        href={page.meanwhile?.href}
      />
    </>
  );
}
