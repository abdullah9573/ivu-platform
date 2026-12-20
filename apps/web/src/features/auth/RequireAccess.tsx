'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { Button } from '@/design-system';
import { useAuth } from './AuthContext';
import type { PortalId } from './permissions';
import { canApply, canOpen, homeFor } from './portals';

/** Sends a signed-out visitor to login and brings them back afterwards. */
function useSignedIn() {
  const { user, ready } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    if (ready && !user) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [ready, user, pathname, router]);
  return { user: ready ? user : null, pathname };
}

function NoAccess({ name, home }: { name: string; home: string }) {
  return (
    <main className="public-main" id="main">
      <section className="app-group" style={{ maxWidth: '34rem' }}>
        <h1>You do not have access to this page</h1>
        <p>You are signed in as {name}. If you think this is a mistake, ask support.</p>
        <div>
          <Button variant="primary" href={home}>
            Go to my home page
          </Button>
        </div>
      </section>
    </main>
  );
}

/**
 * Guards a portal. No permission: say so plainly, never a blank page. This is a convenience layer;
 * the API decides what each caller may read or change.
 */
export function RequireAccess({ portal, children }: { portal: PortalId; children: ReactNode }) {
  const { user, pathname } = useSignedIn();
  const { tenantFor } = useAuth();
  if (!user) return null;
  if (!canOpen(pathname, portal, tenantFor(portal)?.permissions ?? []))
    return <NoAccess name={user.displayName} home={homeFor(user)} />;
  return <>{children}</>;
}

/** Guards applying, following an application and answering an offer: a reference is never enough. */
export function RequireApplicant({ children }: { children: ReactNode }) {
  const { user } = useSignedIn();
  if (!user) return null;
  if (!canApply(user)) return <NoAccess name={user.displayName} home={homeFor(user)} />;
  return <>{children}</>;
}
