'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, DataTable, EmptyState, StatTile, StatusChip, Tabs } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { LOCKED_NOTE, useLaterPhaseMode } from '@/features/later-phase/LaterPhaseMode';
import { SAMPLE_RESULT_SETS } from '@/features/later-phase/samples';
import { After, Columns, PageHead, SectionHead, StatRow } from '@/layouts/Screen';
import { formatCalendarDay } from '@/lib/format';
import { api, ApiError } from '@/lib/api';
import { QueryState } from '@/lib/QueryState';
import { usePhaseQuery } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import type { ResultSet } from './model';

const TABS = [
  { id: 'waiting', label: 'Waiting for release' },
  { id: 'released', label: 'Released' },
  { id: 'held', label: 'Held' },
];

const MODERATION_TONE = { Passed: 'success', 'In progress': 'warning', Failed: 'danger' } as const;

const shortDay = formatCalendarDay;

const inTab = (s: ResultSet, tab: string) =>
  tab === 'released'
    ? s.release === 'released'
    : tab === 'held'
      ? s.release === 'held' || s.release === 'held_remark'
      : s.release !== 'released';

/** The release cell: a chip once released or held; the button only where it may be used. */
function ReleaseCell({
  set,
  canRelease,
  onChoose,
}: {
  set: ResultSet;
  canRelease: boolean;
  onChoose: () => void;
}) {
  if (set.release === 'released')
    return (
      <StatusChip tone="success">
        Released {set.releasedOn ? shortDay(set.releasedOn) : ''}
      </StatusChip>
    );
  if (set.release === 'held_remark')
    return <StatusChip tone="danger">Held for re-marking</StatusChip>;
  if (set.release === 'held' || set.moderation !== 'Passed')
    return <StatusChip tone="neutral">Held</StatusChip>;
  // The row's button opens the set below, where its figures are checked before the release.
  return canRelease ? (
    <Button onClick={onChoose}>Release results</Button>
  ) : (
    <StatusChip tone="neutral">Ready</StatusChip>
  );
}

/**
 * Results release, laid out as 05-registry-and-exam-board page 01 (LMS-EXAM-06, HEF-09): result
 * sets waiting for release, the chosen set's moderation figures, and the release rule. A person
 * releases; the AI never does, and the person who moderated a set never releases it. A
 * later-phase page: outside mock mode it shows static sample content with release locked.
 */
export function ReleasePage() {
  const viewer = useViewer();
  const { locked, staticSample } = useLaterPhaseMode();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = usePhaseQuery(
    'result-sets',
    (v) => api.resultSets(v),
    () => [...SAMPLE_RESULT_SETS],
  );
  const [tab, setTab] = useState('waiting');
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  /** The set the result banner belongs to: it never shows beside another set. */
  const [doneFor, setDoneFor] = useState<string | null>(null);

  const release = async (set: ResultSet) => {
    setBusy(true);
    setError('');
    try {
      // Keep the panel on this set, so the result banner never sits beside another set.
      setChosenId(set.id);
      await api.releaseResultSet(viewer, set.id, keyFor([set.id]));
      await client.invalidateQueries({ queryKey: ['phase', 'result-sets'] });
      setDone(`Results released to ${set.students} students.`);
      setDoneFor(set.id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not release these. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <QueryState q={q}>
      {(sets) => {
        const waiting = sets.filter((s) => s.release !== 'released').length;
        const shown = sets.filter((s) => inTab(s, tab));
        const chosen =
          // The chosen set stays chosen even after it leaves this tab (released or held).
          sets.find((s) => s.id === chosenId) ??
          shown.find((s) => s.release === 'ready' && s.moderation === 'Passed') ??
          shown[0];
        const ownModeration =
          chosen?.moderatedById === viewer.personId ||
          Boolean(chosen?.deciderIds.includes(viewer.personId));
        const canRelease = (s: ResultSet) =>
          !locked &&
          !staticSample &&
          s.release === 'ready' &&
          s.moderation === 'Passed' &&
          s.moderatedById !== viewer.personId &&
          !s.deciderIds.includes(viewer.personId) &&
          viewer.permissions.includes('assessment.grade.release');
        return (
          <>
            <PageHead
              title="Results release"
              meta={`${waiting} sets of results waiting · a person releases every result`}
            />
            <Tabs label="Results" tabs={TABS} current={tab} onChange={setTab} />
            {shown.length === 0 ? (
              <EmptyState
                title="Nothing is waiting for release"
                text="Moderated results appear here."
              />
            ) : (
              <DataTable<ResultSet & Record<string, unknown>>
                caption="Results"
                rows={shown as (ResultSet & Record<string, unknown>)[]}
                columns={[
                  {
                    key: 'course',
                    label: 'Course and exam',
                    render: (s) => (
                      <button
                        type="button"
                        className="ivu-text-btn"
                        aria-pressed={chosen?.id === s.id}
                        onClick={() => {
                          setChosenId(s.id);
                          setDone('');
                          setError('');
                        }}
                      >
                        <strong>
                          {s.course} · {s.exam}
                        </strong>
                      </button>
                    ),
                  },
                  { key: 'students', label: 'Students', align: 'right' },
                  { key: 'aiMarked', label: 'AI marked', align: 'right' },
                  {
                    key: 'checksDone',
                    label: 'Human checks',
                    render: (s) => `${s.checksDone} of ${s.checksTotal} done`,
                  },
                  {
                    key: 'moderation',
                    label: 'Moderation',
                    render: (s) => (
                      <StatusChip tone={MODERATION_TONE[s.moderation]}>
                        {s.moderation === 'Failed' && s.moderationNote
                          ? `Failed: ${s.moderationNote}`
                          : s.moderation}
                      </StatusChip>
                    ),
                  },
                  {
                    key: 'release',
                    label: 'Release',
                    render: (s) => (
                      <ReleaseCell
                        set={s}
                        canRelease={canRelease(s)}
                        onChoose={() => {
                          setChosenId(s.id);
                          setDone('');
                          setError('');
                        }}
                      />
                    ),
                  },
                ]}
              />
            )}
            <Columns
              main={
                chosen ? (
                  <section className="app-group" aria-label={`${chosen.course} · ${chosen.exam}`}>
                    <SectionHead title={`${chosen.course} · ${chosen.exam}`} />
                    <StatRow label="Moderation figures">
                      <StatTile
                        label="Sample re-marked"
                        value={String(chosen.sampleRemarked)}
                        note={`of ${chosen.students} scripts`}
                      />
                      <StatTile
                        label="Agreed within 3 marks"
                        value={`${chosen.agreedWithin} of ${chosen.sampleRemarked}`}
                        note={`${Math.round((chosen.agreedWithin * 100) / Math.max(1, chosen.sampleRemarked))}%`}
                      />
                      <StatTile
                        label="Mean difference"
                        value={`${chosen.meanDifferenceX10 >= 0 ? '+' : '-'}${Math.trunc(Math.abs(chosen.meanDifferenceX10) / 10)}.${Math.abs(chosen.meanDifferenceX10) % 10}`}
                        note={chosen.meanDifferenceX10 >= 0 ? 'AI slightly higher' : 'AI lower'}
                      />
                    </StatRow>
                    <Banner
                      tone={chosen.moderation === 'Passed' ? 'success' : 'warning'}
                      title="Calibration"
                    >
                      {chosen.calibration}
                    </Banner>
                    {done && doneFor === chosen.id ? (
                      <div role="status">
                        <Banner tone="success" title={done}>
                          Students are told by app and email.
                        </Banner>
                      </div>
                    ) : null}
                    {error ? (
                      <div role="alert">
                        <Banner tone="danger" title="These results were not released.">
                          {error}
                        </Banner>
                      </div>
                    ) : null}
                    {chosen.release !== 'ready' || chosen.moderation !== 'Passed' ? null : (
                      <>
                        {canRelease(chosen) ? (
                          <Banner tone="info" title="You will confirm it is you.">
                            Releasing results needs a fresh sign-in with your second step. If yours
                            is not fresh, we take you to sign in again; then release once more.
                          </Banner>
                        ) : null}
                        <div className="screen-actions">
                          <Button
                            variant="primary"
                            disabled={!canRelease(chosen) || busy}
                            onClick={() => void release(chosen)}
                          >
                            {busy ? 'Releasing' : `Release to ${chosen.students} students`}
                          </Button>
                          {/* TODO(M1-43): holding a set has no route yet; it comes with release. */}
                          <Button disabled>Hold and ask for more checks</Button>
                        </div>
                        <After>
                          {locked || staticSample
                            ? LOCKED_NOTE
                            : ownModeration
                              ? 'You moderated or decided marks in these results, so another authorised person releases them.'
                              : 'Students are told by app and email. Their grade shows who approved it.'}
                        </After>
                      </>
                    )}
                  </section>
                ) : null
              }
              side={
                <section className="app-group screen-rule" aria-label="The release rule">
                  <SectionHead title="The release rule" />
                  <p>Before any result reaches students:</p>
                  <ol>
                    <li>A person checks every high-stakes or low-confidence AI mark.</li>
                    <li>The moderator re-marks a sample of 10% and compares.</li>
                    <li>The AI marker passed calibration for this course.</li>
                    <li>Another authorised person, never the moderator, releases it.</li>
                  </ol>
                  <After>The AI can never release results itself.</After>
                </section>
              }
            />
          </>
        );
      }}
    </QueryState>
  );
}
