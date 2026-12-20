import type { Metadata } from 'next';
import { Atkinson_Hyperlegible_Next, Caveat, Newsreader } from 'next/font/google';
import type { ReactNode } from 'react';
import '@/styles/globals.css';
import { Providers } from './providers';

// Fonts are downloaded at build time and served by us, so a visit sends nothing to Google.
const sans = Atkinson_Hyperlegible_Next({
  subsets: ['latin'],
  variable: '--ff-sans',
  // Next has no size metrics for this font, so it cannot make an adjusted fallback.
  adjustFontFallback: false,
});
const serif = Newsreader({ subsets: ['latin'], variable: '--ff-serif' });
const hand = Caveat({ subsets: ['latin'], variable: '--ff-hand' });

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
