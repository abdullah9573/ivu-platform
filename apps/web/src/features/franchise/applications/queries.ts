'use client';

import type { EligibilityView, StaffOffersView } from '@ivu/contracts';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';

// Reads of the application review (screen plan FE-5b, CEN-04). Each cache key holds the session's
// tenant, so switching tenant never shows another tenant's records (TEN-01).

const base = (tenantId: string | undefined) => ['franchise', tenantId, 'applications'];

/** The tenant's submitted applications, one keyset page after another. */
export function useTenantApplications() {
  const viewer = useViewer();
  return useInfiniteQuery({
    queryKey: base(viewer.tenantId),
    queryFn: ({ pageParam }) => api.tenantApplications(viewer, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    retry: false,
  });
}

/** One application with its documents and timeline. */
export function useTenantApplication(id: string) {
  const viewer = useViewer();
  return useQuery({
    queryKey: [...base(viewer.tenantId), id],
    queryFn: () => api.tenantApplication(viewer, id),
    retry: false,
  });
}

/** The eligibility view of one application. */
export function useEligibility(id: string) {
  const viewer = useViewer();
  return useQuery({
    queryKey: [...base(viewer.tenantId), id, 'eligibility'],
    queryFn: () => api.applicationEligibility(viewer, id),
    retry: false,
  });
}

/** The decisions and offers view of one application. */
export function useOffers(id: string) {
  const viewer = useViewer();
  return useQuery({
    queryKey: [...base(viewer.tenantId), id, 'offers'],
    queryFn: () => api.applicationOffers(viewer, id),
    retry: false,
  });
}

/**
 * Puts a command's answer in place: the view it returned, then a fresh read of the application
 * and of the other view, since one command can change the status both show.
 */
export function useAfterCommand(id: string) {
  const viewer = useViewer();
  const client = useQueryClient();
  return (view: EligibilityView | StaffOffersView) => {
    const kind = 'outcome' in view ? 'eligibility' : 'offers';
    client.setQueryData([...base(viewer.tenantId), id, kind], view);
    void client.invalidateQueries({ queryKey: [...base(viewer.tenantId), id], exact: true });
    const other = kind === 'eligibility' ? 'offers' : 'eligibility';
    void client.invalidateQueries({ queryKey: [...base(viewer.tenantId), id, other] });
  };
}
