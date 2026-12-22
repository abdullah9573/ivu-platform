import type { Metadata } from 'next';
import { EnquiryPage } from '@/features/public/catalog/EnquiryPage';

/**
 * Title and description of the enquiry page. It depends on a query string and holds a form, so
 * search engines are asked not to index it; its canonical address has no query string.
 */
export const metadata: Metadata = {
  title: 'Ask a question',
  description: 'Ask the IVU admissions team a question about a programme.',
  alternates: { canonical: '/enquire' },
  robots: { index: false, follow: true },
};

/** Route /enquire. */
export default function Page() {
  return <EnquiryPage />;
}
