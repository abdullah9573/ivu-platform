'use client';

import { useQuery } from '@tanstack/react-query';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';

// Reads of the centre portal operations (screen plan FE-5). Each cache key holds the session's
// tenant, so switching tenant never shows another tenant's records (TEN-01).

/** The cache key of the franchise's transfers. */
export const transfersKey = (tenantId: string | undefined) => ['franchise', tenantId, 'transfers'];
/** The cache key of the tenant's staff checks. */
export const staffChecksKey = (tenantId: string | undefined) => [
  'franchise',
  tenantId,
  'staff-checks',
];

/** The franchise's incoming and outgoing transfers. */
export function useTenantTransfers() {
  const viewer = useViewer();
  return useQuery({
    queryKey: transfersKey(viewer.tenantId),
    queryFn: () => api.tenantTransfers(viewer),
    retry: false,
  });
}

/**
 * The tenant's staff checks, only for holders of `core.membership.manage` (the route's code):
 * anyone else loads nothing.
 */
export function useStaffChecks() {
  const viewer = useViewer();
  return useQuery({
    queryKey: staffChecksKey(viewer.tenantId),
    queryFn: () => api.staffChecks(viewer),
    enabled: viewer.permissions.includes('core.membership.manage'),
    retry: false,
  });
}
