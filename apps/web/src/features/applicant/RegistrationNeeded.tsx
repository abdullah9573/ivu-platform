'use client';

import { Banner, Button } from '@/design-system';

/**
 * Shown when the API says the signed-in person has not told IVU their name yet (task 2). The
 * button keeps the page they were on, so they come back to it after registering.
 */
export function RegistrationNeeded({ next }: { next: string }) {
  return (
    <section className="app-group" style={{ maxWidth: '36rem' }}>
      <Banner tone="info" title="One more step before you apply.">
        Tell us your name to create your account.
      </Banner>
      <div>
        <Button variant="primary" href={`/register?next=${encodeURIComponent(next)}`}>
          Create my account
        </Button>
      </div>
    </section>
  );
}
