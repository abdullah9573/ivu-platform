'use client';

import { usePathname } from 'next/navigation';
import { useAuth } from './AuthContext';
import { portalOfPath } from './portals';

/**
 * Who is looking and in which tenant. The id goes into every portal query key, so rows cached for
 * one tenant never show after a switch. The mock server also uses it to decide what is allowed.
 */
export function useViewer() {
  const { user, tenantFor } = useAuth();
  const tenant = tenantFor(portalOfPath(usePathname()));
  return {
    personId: user?.personId ?? '',
    displayName: user?.displayName ?? '',
    tenantId: tenant?.tenantId ?? '',
    permissions: tenant?.permissions ?? [],
  };
}
