'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  StatusChip,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { ApprovalQueue } from './ApprovalQueue';
import { PageHead } from '@/layouts/Screen';
import type { CatalogEntry, Intake } from './model';
import { HqQueryState, useHqQuery, useMayOpen } from './shared';

/** The add-intake form: IDs from the server's choices, a date and a whole-number capacity. */
function AddIntakeDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const viewer = useViewer();
  const form = useHqQuery('intake-form', (v) => api.intakeForm(v));
  const [programVersionId, setProgram] = useState('');
  const [sessionId, setSession] = useState('');
  const [deadline, setDeadline] = useState('');
  const [capacity, setCapacity] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const keyFor = useIdempotencyKey();
  const send = useMutation({
    mutationFn: () => {
      const body = {
        programVersionId,
        sessionId,
        applicationDeadline: deadline,
        capacity: Number(capacity),
      };
      return api.createIntake(viewer, body, keyFor(body));
    },
    onSuccess: onDone,
  });
  const submit = () => {
    const found: Record<string, string> = {};
    if (!programVersionId) found.program = 'Choose a programme.';
    if (!sessionId) found.session = 'Choose a session.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) found.deadline = 'Enter the deadline as a date.';
    if (!/^[1-9]\d{0,4}$/.test(capacity) || Number(capacity) > 10000)
      found.capacity = 'Enter a whole number from 1 to 10,000.';
    setErrors(found);
    if (Object.keys(found).length === 0) send.mutate();
  };
  const choices = form.data;
  return (
    <Dialog open title="Add an intake" onClose={onClose}>
      <p>
        An intake is when a programme starts taking students. It opens for applications only where
        the programme is approved for the country.
      </p>
      <Select
        label="Programme"
        value={programVersionId}
        onChange={setProgram}
        error={errors.program}
        options={[
          ...(choices?.programVersions ?? []).map((p) => ({ value: p.id, label: p.label })),
        ]}
      />
      <Select
        label="Session"
        value={sessionId}
        onChange={setSession}
        error={errors.session}
        options={[...(choices?.sessions ?? []).map((s) => ({ value: s.id, label: s.label }))]}
      />
      <TextField
        label="Application deadline"
        type="date"
        value={deadline}
        error={errors.deadline}
        onChange={(e) => setDeadline(e.target.value)}
      />
      <TextField
        label="Places"
        inputMode="numeric"
        value={capacity}
        error={errors.capacity}
        onChange={(e) => setCapacity(e.target.value.trim())}
      />
      {send.error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {send.error instanceof ApiError ? send.error.message : 'Try again in a moment.'}
          </Banner>
        </div>
      ) : null}
      <div className="row">
        <Button variant="primary" disabled={send.isPending} onClick={submit}>
          {send.isPending ? 'Saving' : 'Add intake'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/** The intakes of the academic structure (task 22, HQ registrar). */
function IntakesGroup() {
  const client = useQueryClient();
  const q = useHqQuery('intakes', (v) => api.intakes(v));
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  return (
    <section className="app-group" aria-label="Intakes">
      <h2>Intakes</h2>
      <div>
        <Button
          variant="primary"
          onClick={() => {
            setAdded(false);
            setAdding(true);
          }}
        >
          Add an intake
        </Button>
      </div>
      {added ? (
        <div role="status">
          <Banner tone="success" title="Intake added.">
            Franchises can ask to market it once its programme is approved for their country.
          </Banner>
        </div>
      ) : null}
      {adding ? (
        <AddIntakeDialog
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            setAdded(true);
            void client.invalidateQueries({ queryKey: ['hq', 'intakes'] });
          }}
        />
      ) : null}
      <HqQueryState q={q}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState title="No intakes yet" text="Add the first intake of a programme." />
          ) : (
            <DataTable<Intake & Record<string, unknown>>
              caption="Intakes"
              rows={page.items as (Intake & Record<string, unknown>)[]}
              columns={[
                {
                  key: 'programTitle',
                  label: 'Programme',
                  render: (i) => (
                    <>
                      {i.programTitle}
                      <br />
                      <span className="muted">{i.programVersion}</span>
                    </>
                  ),
                },
                { key: 'sessionName', label: 'Session' },
                {
                  key: 'applicationDeadline',
                  label: 'Apply by',
                  render: (i) => formatDateTime(i.applicationDeadline),
                },
                { key: 'capacity', label: 'Places', align: 'right' },
              ]}
            />
          )
        }
      </HqQueryState>
    </section>
  );
}

const ENTRY_WORD = {
  submitted: 'Waiting for approval',
  published: 'Published',
  refused: 'Refused',
  withdrawn: 'Withdrawn',
} as const;
const ENTRY_TONE = {
  submitted: 'warning',
  published: 'success',
  refused: 'neutral',
  withdrawn: 'neutral',
} as const;

/** Catalog entries franchises asked to market, with their dates (task 22; CMS-ADM-01). */
function CatalogGroup() {
  const viewer = useViewer();
  const q = useHqQuery('catalog-entries', (v) => api.catalogEntries(v));
  return (
    <section className="app-group" aria-label="Catalog entries">
      <h2>Catalog entries</h2>
      <p className="muted">
        What each franchise markets. An entry appears on the public catalog only once someone other
        than the person who asked publishes it.
      </p>
      <HqQueryState q={q}>
        {(page) => (
          <ApprovalQueue<CatalogEntry & Record<string, unknown>>
            caption="Catalog entries"
            more={page.nextCursor !== null}
            rows={page.items as (CatalogEntry & Record<string, unknown>)[]}
            queryKey={['hq', 'catalog-entries']}
            permission="admissions.catalog_entry.manage"
            facts={(c) => ({
              requestedBy: c.requestedBy,
              requestedAt: c.requestedAt,
              aboutPersonId: null,
              pending: c.status === 'submitted',
            })}
            status={(c) => (
              <StatusChip tone={ENTRY_TONE[c.status]}>{ENTRY_WORD[c.status]}</StatusChip>
            )}
            eyebrow="Catalog entry"
            title={(c) => c.programTitle}
            details={(c) => [
              ['Franchise', c.franchiseName],
              ['Intake', c.intakeLabel],
              [
                'Shown',
                `${formatDate(c.publishedFrom)} to ${c.publishedTo ? formatDate(c.publishedTo) : 'no end date'}`,
              ],
            ]}
            rule="An entry reaches the public catalog only once a person other than the one who asked publishes it, with the approved awarding body and recognition notes."
            columns={[
              { key: 'franchiseName', label: 'Franchise' },
              { key: 'intakeLabel', label: 'Intake' },
              {
                key: 'publishedFrom',
                label: 'Shown',
                render: (c) =>
                  `${formatDate(c.publishedFrom)} to ${c.publishedTo ? formatDate(c.publishedTo) : 'no end date'}`,
              },
            ]}
            actions={[
              {
                id: 'publish',
                label: 'Publish entry',
                text: 'The programme shows on the public catalog for these dates, with its approved awarding body and recognition notes.',
                stepUp: true,
                done: 'Entry published.',
              },
              {
                id: 'refuse',
                label: 'Refuse entry',
                text: 'The franchise is told. Nothing is published.',
                done: 'Entry refused.',
              },
            ]}
            run={(c, action, _reason, key) =>
              api.catalogCommand(viewer, c, action.id === 'publish' ? 'publish' : 'refuse', key)
            }
            emptyTitle="No catalog entries"
            emptyText="Entries franchises ask for appear here."
          />
        )}
      </HqQueryState>
    </section>
  );
}

/** Programmes and intakes: intakes and catalog entries, each shown only with its permission. */
export function CatalogPage() {
  const viewer = useViewer();
  const mayOpen = useMayOpen();
  const intakes = viewer.permissions.includes('sis.intake.manage');
  const catalog = viewer.permissions.includes('admissions.catalog_entry.manage');
  return (
    <>
      <PageHead
        title="Programmes and intakes"
        meta="When each programme takes students, and what each franchise may market."
      />
      {mayOpen('/hq/authorizations') ? (
        <nav aria-label="Related pages" className="row related-links">
          <a href="/hq/authorizations">Country launch</a>
        </nav>
      ) : null}
      {intakes ? <IntakesGroup /> : null}
      {catalog ? <CatalogGroup /> : null}
      {!intakes && !catalog ? (
        <EmptyState title="Nothing to manage here" text="The country launch is linked above." />
      ) : null}
    </>
  );
}
