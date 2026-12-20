'use client';

import type { ReactNode } from 'react';
import { Banner, EmptyState } from '@/design-system';
import { USE_MOCKS } from '@/lib/mode';
import { laterPhaseOf, SAMPLE_DATA_TITLE } from './laterPhase';

/** Props of LaterPhaseGate. */
export interface LaterPhaseGateProps {
  pathname: string;
  children: ReactNode;
  /** Whether the app runs on the mock server. Tests set it; the app uses the build setting. */
  mocks?: boolean;
}

/**
 * Wraps every page so a later-phase page never passes off invented records as real (owner
 * decision 9 of 2026-12-20). In mock mode the signed-in person is a preview account and every
 * record is invented, so staff and personal pages show the banner over the mock records. A public
 * page, and every later-phase page outside mock mode, shows an empty state instead: the page
 * itself is not rendered, so it loads nothing and offers no action.
 *
 * A convenience only: the API refuses what the caller may not do (owner decision 8).
 */
export function LaterPhaseGate({ pathname, children, mocks = USE_MOCKS }: LaterPhaseGateProps) {
  const page = laterPhaseOf(pathname);
  if (!page) return <>{children}</>;
  if (!mocks || page.kind === 'public') {
    return <EmptyState title="This feature is coming" text="There is nothing to show here yet." />;
  }
  return (
    <>
      <Banner tone="info" title={SAMPLE_DATA_TITLE}>
        These records are invented to show how the page will work.
      </Banner>
      {children}
    </>
  );
}
