'use client';

import { createContext, useContext, type ReactNode } from 'react';
import { Button } from '@/design-system';

/**
 * How a later-phase page renders (Milestone 1 task 43; Decisions 22, 23, 25 and 48):
 *
 * - `staticSample`: the page reads the static sample content of `samples.ts` and never calls the
 *   API. Set outside mock mode on the staff and headquarters later-phase pages.
 * - `locked`: every action of the page is shown but cannot be used, because the feature is not
 *   built and no endpoint exists.
 *
 * A convenience only: the API is the real check (owner decision 8).
 */
export interface LaterPhaseMode {
  staticSample: boolean;
  locked: boolean;
}

const PILOT: LaterPhaseMode = { staticSample: false, locked: false };

const ModeContext = createContext<LaterPhaseMode>(PILOT);

/** Props of LaterPhaseModeProvider. */
export interface LaterPhaseModeProviderProps {
  mode: LaterPhaseMode;
  children: ReactNode;
}

/** Sets the later-phase mode for the page below it. */
export function LaterPhaseModeProvider({ mode, children }: LaterPhaseModeProviderProps) {
  return <ModeContext.Provider value={mode}>{children}</ModeContext.Provider>;
}

/** The later-phase mode of the current page; a pilot page reads both flags as false. */
export const useLaterPhaseMode = (): LaterPhaseMode => useContext(ModeContext);

/** The words under a locked action, shared so every page says the same. */
export const LOCKED_NOTE = 'Locked until this feature is built.';

/**
 * A locked action: the button the finished page will have, disabled, with a written note, so the
 * reader sees what the page will do without being able to do it (Decisions 22).
 */
export function LockedAction({ labels }: { labels: readonly string[] }) {
  return (
    <span className="row locked-action">
      {labels.map((label) => (
        <Button key={label} disabled>
          {label}
        </Button>
      ))}
      <span className="muted">{LOCKED_NOTE}</span>
    </span>
  );
}
