import { Suspense } from 'react';
import { SearchPage } from '@/features/search/SearchPage';

/** Route /hq/search. */
export default function Page() {
  return (
    <Suspense>
      <SearchPage />
    </Suspense>
  );
}
