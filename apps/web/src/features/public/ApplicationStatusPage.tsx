'use client';

import { useState, type FormEvent } from 'react';
import { Banner, Button, TextField, Timeline } from '@/design-system';
import { QueryState } from '@/lib/QueryState';
import { useApplicationStatus } from '@/lib/useApi';

/** Follow an application with its reference. */
export function ApplicationStatusPage() {
  const [ref, setRef] = useState('');
  const [error, setError] = useState('');
  const [asked, setAsked] = useState('');
  const q = useApplicationStatus(asked);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setAsked('');
    if (!/^APP-[A-Z0-9]{6}$/i.test(ref.trim())) {
      setError('Enter the reference from your email, like APP-3F9A2C.');
      return;
    }
    setError('');
    setAsked(ref.trim().toUpperCase());
  };

  return (
    <section className="app-group" style={{ maxWidth: '36rem' }}>
      <h1>Follow your application</h1>
      <form className="app-group" onSubmit={submit} noValidate>
        <TextField
          label="Application reference"
          hint="Like APP-3F9A2C"
          value={ref}
          error={error}
          onChange={(e) => setRef(e.target.value)}
        />
        <div>
          <Button variant="primary" type="submit">
            Check my status
          </Button>
        </div>
      </form>
      <div role="status" aria-live="polite">
        {asked ? (
          <QueryState q={q}>
            {(a) => (
              <>
                <Banner tone="info" title={a.headline}>
                  A person reads every application. You will get an email when there is a decision.
                </Banner>
                <Timeline
                  label="Application stages"
                  events={a.stages.map((s) => ({
                    id: s.title,
                    title: s.title,
                    when: s.state === 'done' ? 'Done' : undefined,
                    state: s.state,
                  }))}
                />
              </>
            )}
          </QueryState>
        ) : null}
      </div>
    </section>
  );
}
