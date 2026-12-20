import type { Metadata } from 'next';
import { Atkinson_Hyperlegible_Next, Caveat, Newsreader } from 'next/font/google';
import type { ReactNode } from 'react';
import '@/styles/globals.css';
import { Providers } from './providers';

// Fonts are downloaded at build time and served by us, so a visit sends nothing to Google
// (decision log 2026-12-21). Weights are the Design's: sans 400, 500, 600 and 700.
const sans = Atkinson_Hyperlegible_Next({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  style: ['normal'],
  variable: '--ff-sans',
  display: 'swap',
  // Next has no size metrics for this font, so it cannot make an adjusted fallback.
  adjustFontFallback: false,
});
// The Design asks for the optical-size axis (opsz 6..72) at weights 500 and 600. next/font accepts
// an extra axis only with the full weight range, so this is one variable file for both weights.
const serif = Newsreader({
  subsets: ['latin'],
  axes: ['opsz'],
  style: ['normal'],
  variable: '--ff-serif',
  display: 'swap',
});
// Only the whiteboard uses Caveat. Not preloaded: the browser fetches it only for a page that
// shows handwriting, so other pages never download it.
const hand = Caveat({
  subsets: ['latin'],
  weight: '600',
  variable: '--ff-hand',
  display: 'swap',
  preload: false,
});

/** Title and description of every page. */
export const metadata: Metadata = {
  title: { default: 'Imperial Virtual University', template: '%s | Imperial Virtual University' },
  description: 'Study with AI professors and human support, wherever you are.',
};

/** The document around every page. */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${serif.variable} ${hand.variable}`}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
