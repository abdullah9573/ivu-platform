import { Fraunces, Inter } from 'next/font/google';
import type { ReactNode } from 'react';
import { PublicLayout } from '@/layouts/PublicLayout';

// The public site has its own type pairing (owner decision 2026-12-21: public pages are not bound
// by the Design folder's visual style; the portals keep it). Fraunces for headings, Inter for
// text. Both are downloaded at build time and served by us, so a visit sends nothing to Google
// (decision log 2026-12-21). Fraunces keeps its optical-size axis, which next/font accepts only
// with the full weight range, so it is one variable file.
const display = Fraunces({
  subsets: ['latin'],
  axes: ['opsz'],
  style: ['normal'],
  variable: '--ff-pub-display',
  display: 'swap',
});
const text = Inter({
  subsets: ['latin'],
  style: ['normal'],
  variable: '--ff-pub-text',
  display: 'swap',
});

/** Frame of the pages under /. */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <div className={`${display.variable} ${text.variable}`}>
      <PublicLayout>{children}</PublicLayout>
    </div>
  );
}
