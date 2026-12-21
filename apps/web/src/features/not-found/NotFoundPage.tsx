'use client';

import { Button } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { homeFor } from '@/features/auth/portals';

/**
 * The plain "not found" page (CONTRIBUTING.md section 4; data model section 4.3). The API answers
 * 404 for anything outside the caller's scope, so this page never says whether something exists,
 * never says "forbidden" and never names what was asked for.
 */
export function NotFoundPage() {
  const { user } = useAuth();
  return (
    <section className="form-narrow">
      <h1>Page not found</h1>
      <p>Check the address, or go back to a page you know.</p>
      <div>
        <Button variant="primary" href={user ? homeFor(user) : '/'}>
          {user ? 'Go to my home page' : 'Go to the home page'}
        </Button>
      </div>
    </section>
  );
}
