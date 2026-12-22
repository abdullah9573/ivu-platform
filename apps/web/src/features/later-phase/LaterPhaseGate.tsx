'use client';

import type { ReactNode } from 'react';
import { Banner, EmptyState } from '@/design-system';
import { USE_MOCKS } from '@/lib/mode';
import { laterPhaseOf, SAMPLE_DATA_TITLE, staticSampleOutsideMocks } from './laterPhase';
import { LaterPhaseModeProvider } from './LaterPhaseMode';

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
 * record is invented, so staff and personal pages show the banner over the mock records.
 *
 * Outside mock mode a staff or headquarters later-phase page shows the banner over static sample
 * content with every action locked, and calls no API (task 43, Decisions 22, 23 and 48). Any other
 * later-phase page, and every public one, shows an empty state instead: the page itself is not
 * rendered, so it loads nothing and offers no action.
 *
 * A convenience only: the API refuses what the caller may not do (owner decision 8).
 */
export function LaterPhaseGate({ pathname, children, mocks = USE_MOCKS }: LaterPhaseGateProps) {
  const page = laterPhaseOf(pathname);
  if (!page) return <>{children}</>;
  if (!mocks && staticSampleOutsideMocks(pathname)) {
    return (
      <>
        <Banner tone="info" title={SAMPLE_DATA_TITLE}>
          These records are invented to show how the page will work. Its actions are locked until
          the feature is built.
        </Banner>
        <LaterPhaseModeProvider mode={{ staticSample: true, locked: true }}>
          {children}
        </LaterPhaseModeProvider>
      </>
    );
  }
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
