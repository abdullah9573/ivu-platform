import type { Metadata } from 'next';
import { Atkinson_Hyperlegible_Next, Newsreader } from 'next/font/google';
import { headers } from 'next/headers';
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
// Caveat, the whiteboard's handwriting, is declared only where a whiteboard shows: the live class
// layout (app/(focus)/live/layout.tsx) and the home page (app/(public)/page.tsx).

/** Title and description of every page. */
export const metadata: Metadata = {
  title: { default: 'Imperial Virtual University', template: '%s | Imperial Virtual University' },
  description: 'Study with AI professors and human support, wherever you are.',
};

/**
 * The document around every page. Reading the request headers renders every page per request, so
 * each response gets its own Content Security Policy nonce (src/proxy.ts).
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  await headers();
  return (
    <html lang="en" className={`${sans.variable} ${serif.variable}`}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
