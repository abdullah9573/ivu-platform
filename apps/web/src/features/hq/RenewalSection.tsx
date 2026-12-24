'use client';

import type { FranchiseRenewal, RemediationCategory, RemediationItem } from '@ivu/contracts';
import { useState } from 'react';
import { Button, Select, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow } from '@/layouts/Screen';
import { api } from '@/lib/api';
import { formatCalendarDay } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

type RunFn = (w: () => Promise<unknown>, m: string) => Promise<void>;
type KeyFor = ReturnType<typeof useIdempotencyKey>;

const RENEWAL_WORD: Record<string, string> = {
  open: 'Open',
  renewed: 'Renewed',
  not_renewed: 'Not renewed',
};
const REMEDIATION_CATS = [
  { value: 'compliance', label: 'Compliance' },
  { value: 'finance', label: 'Finance' },
  { value: 'academic_quality', label: 'Academic quality' },
  { value: 'student_support', label: 'Student support' },
  { value: 'safeguarding', label: 'Safeguarding' },
  { value: 'staffing', label: 'Staffing' },
  { value: 'teach_out', label: 'Teach-out' },
  { value: 'other', label: 'Other' },
];

function itemStatusWord(it: RemediationItem): string {
  if (it.status === 'closed') return 'Closed';
  if (it.overdue) return 'Overdue';
  return it.status === 'evidence_submitted' ? 'Evidence submitted' : 'Open';
}

function EvidenceDecideButtons({
  it,
  tenantId,
  busy,
  run,
  keyFor,
}: {
  it: RemediationItem;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const viewer = useViewer();
  const decide = (outcome: 'accepted' | 'reopened', msg: string) =>
    void run(
      () =>
        api.decideRemediationItem(
          viewer,
          tenantId,
          it.id,
          { outcome, rowVersion: it.rowVersion },
          keyFor([`rem-${outcome}`, it.id]),
        ),
      msg,
    );
  return (
    <div className="row">
      <Button disabled={busy} onClick={() => decide('accepted', 'Remediation item closed.')}>
        Accept evidence
      </Button>
      <Button disabled={busy} onClick={() => decide('reopened', 'Remediation item reopened.')}>
        Reopen
      </Button>
    </div>
  );
}

function EvidenceControls(p: {
  it: RemediationItem;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const viewer = useViewer();
  const [fileId, setFileId] = useState('');
  const lastSubmitter = p.it.evidence[0]?.submittedBy;
  const submit = () =>
    void p.run(async () => {
      await api.submitRemediationEvidence(
        viewer,
        p.tenantId,
        p.it.id,
        { fileId: fileId.trim(), rowVersion: p.it.rowVersion },
        p.keyFor(['rem-ev', p.it.id, fileId]),
      );
      setFileId('');
    }, 'Evidence submitted.');
  if (p.it.status === 'open') {
    return (
      <div className="row">
        <TextField
          label="Evidence file ID"
          value={fileId}
          onChange={(e) => setFileId(e.target.value)}
        />
        <Button disabled={p.busy || !fileId.trim()} onClick={submit}>
          Submit evidence
        </Button>
      </div>
    );
  }
  if (p.it.status === 'evidence_submitted' && lastSubmitter !== viewer.personId) {
    return <EvidenceDecideButtons {...p} />;
  }
  return null;
}

function RemediationItemRow({
  it,
  tenantId,
  busy,
  run,
  keyFor,
}: {
  it: RemediationItem;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const sub = `${it.category.replaceAll('_', ' ')} · due ${formatCalendarDay(it.dueOn)}`;
  return (
    <li className="app-group">
      <CheckRow
        state={it.status === 'closed' ? 'done' : 'todo'}
        title={it.description}
        sub={sub}
        status={itemStatusWord(it)}
      />
      <EvidenceControls it={it} tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} />
    </li>
  );
}

function AddRemediationForm({
  caseId,
  tenantId,
  busy,
  run,
  keyFor,
}: {
  caseId: string;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const viewer = useViewer();
  const [cat, setCat] = useState<RemediationCategory>('compliance');
  const [desc, setDesc] = useState('');
  const [dueOn, setDueOn] = useState('2027-03-31');
  const add = () =>
    void run(async () => {
      await api.createRemediationItem(
        viewer,
        tenantId,
        { category: cat, description: desc.trim(), ownerPersonId: viewer.personId, dueOn },
        keyFor(['rem-add', caseId, desc]),
      );
      setDesc('');
    }, 'Remediation item added.');
  return (
    <div className="row">
      <Select
        label="Category"
        value={cat}
        onChange={(v) => setCat(v as RemediationCategory)}
        options={REMEDIATION_CATS}
      />
      <TextField label="Remediation item" value={desc} onChange={(e) => setDesc(e.target.value)} />
      <TextField
        label="Due date"
        type="date"
        value={dueOn}
        onChange={(e) => setDueOn(e.target.value)}
      />
      <Button disabled={busy || !desc.trim()} onClick={add}>
        Add remediation
      </Button>
    </div>
  );
}

function RenewalDecisionRow({
  caseId,
  rowVersion,
  tenantId,
  busy,
  run,
  keyFor,
}: {
  caseId: string;
  rowVersion: number;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const viewer = useViewer();
  const decide = (decision: 'renew' | 'not_renew', msg: string) => {
    const body =
      decision === 'renew'
        ? { decision, rowVersion }
        : { decision, reasonCode: 'hq_decision' as const, rowVersion };
    void run(
      () => api.decideFranchiseRenewal(viewer, tenantId, body, keyFor([`ren-${decision}`, caseId])),
      msg,
    );
  };
  return (
    <div className="row">
      <Button disabled={busy} onClick={() => decide('renew', 'Agreement renewed.')}>
        Approve renewal
      </Button>
      <Button
        variant="danger"
        disabled={busy}
        onClick={() => decide('not_renew', 'Marked non-renewed.')}
      >
        Do not renew
      </Button>
    </div>
  );
}

function RemediationList({
  items,
  tenantId,
  busy,
  run,
  keyFor,
}: {
  items: RemediationItem[];
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="screen-checks">
      {items.map((it) => (
        <RemediationItemRow
          key={it.id}
          it={it}
          tenantId={tenantId}
          busy={busy}
          run={run}
          keyFor={keyFor}
        />
      ))}
    </ul>
  );
}

function OpenRenewalBody({
  r,
  tenantId,
  busy,
  run,
  keyFor,
}: {
  r: FranchiseRenewal;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  if (r.case?.status !== 'open') return null;
  return (
    <>
      <AddRemediationForm
        caseId={r.case.id}
        tenantId={tenantId}
        busy={busy}
        run={run}
        keyFor={keyFor}
      />
      <RenewalDecisionRow
        caseId={r.case.id}
        rowVersion={r.case.rowVersion}
        tenantId={tenantId}
        busy={busy}
        run={run}
        keyFor={keyFor}
      />
    </>
  );
}

function RenewalBody({
  r,
  tenantId,
  busy,
  run,
  keyFor,
}: {
  r: FranchiseRenewal;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const viewer = useViewer();
  const open = () =>
    void run(
      () => api.openRenewalCase(viewer, tenantId, keyFor(['ren-open', tenantId])),
      'Renewal case opened.',
    );
  const end = r.currentVersion ? formatCalendarDay(r.currentVersion.expiresOn) : 'not set';
  const status = r.case ? (RENEWAL_WORD[r.case.status] ?? r.case.status) : 'No open case';
  return (
    <>
      <p className="muted">
        Current agreement ends {end} · {status}
      </p>
      {r.case ? null : (
        <Button disabled={busy} onClick={open}>
          Open renewal case
        </Button>
      )}
      {r.case ? (
        <RemediationList
          items={r.case.items}
          tenantId={tenantId}
          busy={busy}
          run={run}
          keyFor={keyFor}
        />
      ) : null}
      <OpenRenewalBody r={r} tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} />
    </>
  );
}

/** Franchise renewal and remediation section (task 50). */
export function RenewalSection({
  tenantId,
  busy,
  run,
  keyFor,
}: {
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const q = useHqQuery(`franchise-renewal-${tenantId}`, (v) => api.franchiseRenewal(v, tenantId));
  return (
    <section className="app-group" aria-label="Renewals">
      <h2>Renewal</h2>
      <HqQueryState q={q}>
        {(r) => <RenewalBody r={r} tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} />}
      </HqQueryState>
    </section>
  );
}
