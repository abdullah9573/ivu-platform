'use client';

import type { RecordStaffCheckRequest, StaffCheck } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Dialog, RadioGroup, Select, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { staffChecksKey } from './centre-queries';
import type { StaffMember } from './model';
import { errorText, Failed, useWriteKey } from './ui';

/** Words for the kinds of staff check (task 21 contract). */
export const CHECK_KIND: Record<StaffCheck['kind'], string> = {
  training: 'Training',
  background_check: 'Background check',
  certification: 'Certification',
};

/** Words for the outcomes of a staff check. */
export const CHECK_OUTCOME: Record<StaffCheck['outcome'], string> = {
  passed: 'Passed',
  failed: 'Not passed',
  not_applicable: 'Not allowed here by law',
};

/**
 * Why a background check is not applicable: a code, never free text (AUD-5). The contract allows
 * not applicable only where the law forbids the check, so there is one reason (decision log
 * 2026-12-25, FE-5a).
 */
const NOT_APPLICABLE_REASONS = [
  { value: 'prohibited_by_local_law', label: 'Local law does not allow this check' },
];

/** The first problem with the form, in words, or null (the API checks the same rules). */
function formProblem(body: Partial<RecordStaffCheckRequest>): string | null {
  if (!body.checkedOn) return 'Enter the date of the check.';
  if (body.outcome === 'not_applicable' && !body.reasonCode) return 'Choose the reason.';
  if (body.expiresOn && body.expiresOn <= body.checkedOn)
    return 'The expiry date comes after the check date.';
  return null;
}

/** The form state and send of one staff check; the API checks the same rules again. */
function useStaffCheckForm(member: StaffMember, onDone: () => void) {
  const viewer = useViewer();
  const client = useQueryClient();
  const [kind, setKind] = useState<StaffCheck['kind']>('background_check');
  const [outcome, setOutcome] = useState<StaffCheck['outcome']>('passed');
  const [checkedOn, setCheckedOn] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [reasonCode, setReasonCode] = useState('');
  const [error, setError] = useState('');
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const [key, afterError] = useWriteKey();

  const send = async () => {
    const body: RecordStaffCheckRequest = {
      membershipId: member.id,
      kind,
      outcome,
      checkedOn,
      ...(expiresOn ? { expiresOn } : {}),
      ...(outcome === 'not_applicable' ? { reasonCode } : {}),
    };
    const problem = formProblem(body);
    if (problem) {
      setError(problem);
      return;
    }
    setError('');
    setFailed('');
    setBusy(true);
    try {
      const list = await api.recordStaffCheck(viewer, body, key);
      client.setQueryData(staffChecksKey(viewer.tenantId), list);
      onDone();
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const chooseKind = (v: string) => {
    setKind(v as StaffCheck['kind']);
    if (v !== 'background_check' && outcome === 'not_applicable') setOutcome('passed');
  };
  return {
    fields: { kind, outcome, checkedOn, expiresOn, reasonCode, error },
    set: { chooseKind, setOutcome, setCheckedOn, setExpiresOn, setReasonCode },
    failed,
    busy,
    send,
  };
}

type Form = ReturnType<typeof useStaffCheckForm>;

/** The check, result, reason and dates of the form. */
function CheckFields({ fields, set }: Pick<Form, 'fields' | 'set'>) {
  const outcomes = (Object.keys(CHECK_OUTCOME) as StaffCheck['outcome'][])
    .filter((o) => o !== 'not_applicable' || fields.kind === 'background_check')
    .map((o) => ({ value: o, label: CHECK_OUTCOME[o] }));
  return (
    <>
      <RadioGroup
        legend="Check"
        options={(Object.keys(CHECK_KIND) as StaffCheck['kind'][]).map((k) => ({
          value: k,
          label: CHECK_KIND[k],
        }))}
        value={fields.kind}
        onChange={set.chooseKind}
      />
      <RadioGroup
        legend="Result"
        options={outcomes}
        value={fields.outcome}
        onChange={(v) => set.setOutcome(v as StaffCheck['outcome'])}
      />
      {fields.outcome === 'not_applicable' ? (
        <Select
          label="Reason"
          value={fields.reasonCode}
          onChange={set.setReasonCode}
          options={NOT_APPLICABLE_REASONS}
        />
      ) : null}
      <TextField
        label="Date of the check"
        type="date"
        value={fields.checkedOn}
        error={fields.error}
        onChange={(e) => set.setCheckedOn(e.target.value)}
      />
      <TextField
        label="Expires on (optional)"
        type="date"
        value={fields.expiresOn}
        onChange={(e) => set.setExpiresOn(e.target.value)}
      />
    </>
  );
}

/**
 * Records a training, background check or certification of one staff member (OPS-05, FMS-07;
 * screen design 07 page 11). Background check documents are never uploaded, only the outcome.
 * A passed training or certification needs its evidence file, so it waits for the upload control.
 */
export function StaffCheckDialog({
  member,
  onClose,
  onDone,
}: {
  member: StaffMember;
  onClose: () => void;
  onDone: () => void;
}) {
  const form = useStaffCheckForm(member, onDone);
  // TODO(FE-5b): the evidence upload control (POST /v1/tenants/{t}/files, purpose
  // franchise.staff_check); until then a passed training or certification cannot be sent.
  const needsEvidence = form.fields.kind !== 'background_check' && form.fields.outcome === 'passed';
  return (
    <Dialog
      open
      title={`Record a check for ${member.displayName ?? 'this person'}`}
      onClose={onClose}
    >
      <CheckFields fields={form.fields} set={form.set} />
      {form.fields.kind === 'background_check' ? (
        <p className="muted">
          Keep the background check papers yourself. Only the result is saved.
        </p>
      ) : null}
      {needsEvidence ? (
        <Banner tone="info" title="Evidence is needed">
          A passed training or certification is saved with its certificate. Uploading it here comes
          soon; until then, ask IVU HQ support to record it.
        </Banner>
      ) : null}
      {form.failed ? <Failed message={form.failed} /> : null}
      <div className="row">
        <Button
          variant="primary"
          onClick={() => void form.send()}
          disabled={form.busy || needsEvidence}
        >
          {form.busy ? 'Saving' : 'Save check'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
