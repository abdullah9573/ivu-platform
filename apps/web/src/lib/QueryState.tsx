'use client';

import type { ReactNode } from 'react';
import { Banner, Skeleton } from '@/design-system';
import { ApiError } from './api';

/** Loading and error states, same on every page. */
export function QueryState<T>({
  q,
  children,
}: {
  q: { data?: T; isLoading: boolean; error: unknown };
  children: (data: T) => ReactNode;
}) {
  if (q.isLoading) return <Skeleton />;
  // A record outside the person's access also answers 404, so both read the same.
  if (q.error instanceof ApiError && q.error.status === 404)
    return (
      <Banner tone="warning" title="We could not find this.">
        Check the address or the reference, or go back and try again.
      </Banner>
    );
  if (q.error || q.data === undefined)
    return (
      <Banner tone="danger" title="We could not load this page.">
        Refresh the page. If it keeps happening, contact support.
      </Banner>
    );
  return <>{children(q.data)}</>;
}
