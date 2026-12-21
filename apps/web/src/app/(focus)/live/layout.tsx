import { Caveat } from 'next/font/google';
import type { ReactNode } from 'react';

// Caveat is only for the AI professor's whiteboard notes (Design README, Type), so only the pages
// with a whiteboard declare it (the live class and the home page), and other pages never download
// it. Not preloaded (as PR 1 recorded): the browser fetches it only when the whiteboard shows
// handwriting, so a text-only session on a weak connection never downloads it.
// Self-hosted by next/font (decision log 2026-12-21).
const hand = Caveat({
  subsets: ['latin'],
  weight: '600',
  variable: '--ff-hand',
  display: 'swap',
  preload: false,
});

/** Frame of the live class pages: makes the handwriting font available to the whiteboard. */
export default function LiveLayout({ children }: { children: ReactNode }) {
  return <div className={`${hand.variable} hand-font-scope`}>{children}</div>;
}
