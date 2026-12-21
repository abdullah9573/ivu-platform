import { Suspense } from 'react';
import { LeadsPage } from '@/features/franchise/LeadsPage';

/** Route /franchise/leads. The tab is in the query string, so it needs a Suspense boundary. */
export default function Page() {
  return (
    <Suspense>
      <LeadsPage />
    </Suspense>
  );
}
