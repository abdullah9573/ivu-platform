import { Suspense } from 'react';
import { SearchPage } from '@/features/search/SearchPage';

/** Route /app/search. */
export default function Page() {
  return (
    <Suspense>
      <SearchPage />
    </Suspense>
  );
}
