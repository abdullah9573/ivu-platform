'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useModerationQueue } from '@/lib/useApi';
import type { ModItem } from '@/mocks/fixtures';

/** The second person releases a decided grade (SRS LMS-EXAM-06, HEF-09). */
export function ReleasePage() {
  const q = useModerationQueue();
  const viewer = useViewer();
  const qc = useQueryClient();
  // One key per grade: a retry reuses it, another grade never does.
  const keys = useRef(new Map<string, string>());
  const keyFor = (id: string) => {
    const key = keys.current.get(id) ?? crypto.randomUUID();
    keys.current.set(id, key);
    return key;
  };
  const [target, setTarget] = useState<ModItem | null>(null);
  const release = useMutation({
    mutationFn: () => api.release(target!.id, viewer, keyFor(target!.id)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['moderation'] });
      setTarget(null);
    },
  });
  const close = () => {
    setTarget(null);
    release.reset();
  };

  return (
    <>
      <h1>Grade release</h1>
      <p className="hero-text">
        A grade reaches the student only after a second authorised person releases it. You cannot
        release a decision you made yourself.
      </p>
      <QueryState q={q}>
        {(all) => {
          const ready = all.filter((m) => m.status === 'ready');
          return ready.length === 0 ? (
            <EmptyState title="Nothing is waiting for release" text="Decided grades appear here." />
          ) : (
            <DataTable
              caption="Grades ready for release"
              rows={ready as unknown as Record<string, unknown>[]}
              columns={[
                {
                  key: 'ref',
                  label: 'Item',
                  render: (r) => (
                    <>
                      {String(r.ref)}
                      <br />
                      <span className="muted">
                        {String(r.assessment)} · {String(r.course)}
                      </span>
                    </>
                  ),
                },
                {
                  key: 'total',
                  label: 'Final mark',
                  align: 'right',
                  render: (r) => {
                    // The server's mark: what the releaser confirms is what was stored.
                    const d = (r as unknown as ModItem).decision;
                    return d ? `${d.totalX100 / 100} / ${d.maxX100 / 100}` : '—';
                  },
                },
                {
                  key: 'by',
                  label: 'Decided by',
                  render: (r) => {
                    const m = r as unknown as ModItem;
                    return (
                      <>
                        {m.decision?.by}
                        <br />
                        <span className="muted">
                          {m.decision ? formatDateTime(m.decision.at) : ''}
                        </span>
                      </>
                    );
                  },
                },
                {
                  key: 'act',
                  label: 'Action',
                  render: (r) => {
                    const m = r as unknown as ModItem;
                    return m.decision?.byPersonId === viewer.personId ? (
                      <StatusChip tone="neutral">You decided this one</StatusChip>
                    ) : (
                      // A secondary button in each row: the one primary is in the dialog, where
                      // the release is confirmed (Design principle 1, one primary per view).
                      <Button onClick={() => setTarget(m)}>Release grade</Button>
                    );
                  },
                },
              ]}
            />
          );
        }}
      </QueryState>
      <Dialog open={target !== null} title="Release this grade?" onClose={close}>
        <div className="app-group">
          <p>
            {target?.ref}, {target?.assessment}. The student will see the mark and the feedback, and
            will get an email. This is recorded with your name.
          </p>
          {release.error ? (
            <Banner tone="danger" title="We could not release this grade.">
              {release.error instanceof ApiError ? release.error.message : 'Try again in a moment.'}
            </Banner>
          ) : null}
          <div className="row">
            <Button variant="primary" disabled={release.isPending} onClick={() => release.mutate()}>
              {release.isPending ? 'Releasing…' : 'Release grade'}
            </Button>
            <Button onClick={close}>Cancel</Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
