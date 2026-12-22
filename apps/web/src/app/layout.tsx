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

/**
 * The site's public address, so canonical links are absolute (task 39 SEO basics). Set
 * `IVU_SITE_URL` (for example `https://www.example.edu`) on every deployment; the local
 * development address is the fallback, also for a value that is not an http(s) address; a
 * production server logs an error then.
 */
function siteUrl(): URL {
  const fallback = new URL('http://localhost:3100');
  const given = process.env.IVU_SITE_URL;
  let url: URL | undefined;
  try {
    url = given ? new URL(given) : undefined;
  } catch {
    url = undefined;
  }
  // Only a web address; anything else (`javascript:`, `data:`) is ignored like a missing value.
  if (url && (url.protocol === 'https:' || url.protocol === 'http:')) return url;
  if (process.env.NODE_ENV === 'production')
    console.error('IVU_SITE_URL is missing or not an http(s) address: canonical links are wrong.');
  return fallback;
}

/** Title and description of every page. */
export const metadata: Metadata = {
  metadataBase: siteUrl(),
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
