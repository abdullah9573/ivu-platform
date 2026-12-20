'use client';

import { useState } from 'react';
import { Button, Checkbox, TextField, useToast } from '@/design-system';
import { QueryState } from '@/lib/QueryState';
import { useStudentProfile } from '@/lib/useApi';

/** The student profile and accommodations. */
export function ProfilePage() {
  const me = useStudentProfile();
  const [phone, setPhone] = useState('');
  const [needs, setNeeds] = useState(false);
  const toast = useToast();
  return (
    <>
      <h1>Your profile</h1>
      <QueryState q={me}>
        {(m) => (
          <form
            className="app-group"
            style={{ maxWidth: '32rem' }}
            onSubmit={(e) => {
              e.preventDefault();
              toast('This is a preview. Your changes are not saved yet.');
            }}
          >
            <dl className="app-group" style={{ gap: 'var(--space-2)' }}>
              <div>
                <dt className="muted">Name</dt>
                <dd style={{ margin: 0 }}>{m.name}</dd>
              </div>
              <div>
                <dt className="muted">Programme</dt>
                <dd style={{ margin: 0 }}>
                  {m.programme}, {m.cohort}
                </dd>
              </div>
            </dl>
            <p className="muted">
              To change your name or programme, ask support. We check these against your records.
            </p>
            <TextField
              label="Phone number"
              type="tel"
              hint="With country code, like +971 50 000 0000"
              value={phone}
              onChange={(e) => {
                setPhone(e.target.value);
              }}
            />
            <Checkbox
              label="I need adjustments for exams or classes"
              hint="For example extra time. A person reviews every request."
              checked={needs}
              onChange={(v) => {
                setNeeds(v);
              }}
            />
            <div>
              <Button variant="primary" type="submit">
                Save changes
              </Button>
            </div>
          </form>
        )}
      </QueryState>
    </>
  );
}
