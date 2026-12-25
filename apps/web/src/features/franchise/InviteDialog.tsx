'use client';

import type { CreatedInvitation } from '@ivu/contracts';
import { useState } from 'react';
import { Button, Dialog, RadioGroup, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { errorText, Failed, useWriteKey } from './ui';

/** Labels of the membership kinds an invitation may offer. */
const KIND = { staff: 'Staff member', contractor: 'Contractor' } as const;

/**
 * The answer after an invitation is created (task 3 contract; since Milestone 2 task 3 the
 * invitation is emailed with its one-time code, so no code is shown). The administrator can
 * revoke it at once if it went to the wrong person (screen plan CEN-05): there is no route that
 * lists pending invitations, so this is the one place a revoke is offered.
 */
function CreatedView({ created, onClose }: { created: CreatedInvitation; onClose: () => void }) {
  const viewer = useViewer();
  const [key, afterError] = useWriteKey();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [revoked, setRevoked] = useState(false);

  const revoke = async () => {
    setBusy(true);
    setFailed('');
    try {
      await api.revokeInvitation(viewer, created.id, key);
      setRevoked(true);
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open title={revoked ? 'Invitation revoked' : 'Invitation created'} onClose={onClose}>
      {revoked ? (
        <div role="status">
          <p>The invitation no longer works. To invite this person again, send a new one.</p>
        </div>
      ) : (
        <>
          <p>
            We emailed the invitation to the address you entered. It works only for that address and
            ends on {formatDate(created.expiresAt)}.
          </p>
          <p>After they accept, ask for their role. A second sign-in step is needed for staff.</p>
          <p>Sent to the wrong person? Revoke it now and nobody can use it.</p>
        </>
      )}
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
        {revoked ? null : (
          <Button onClick={() => void revoke()} disabled={busy}>
            {busy ? 'Revoking' : 'Revoke this invitation'}
          </Button>
        )}
      </div>
    </Dialog>
  );
}

/** The email, kind and job title of an invitation. */
function InviteFields(p: {
  email: string;
  error: string;
  kind: 'staff' | 'contractor';
  title: string;
  onEmail: (v: string) => void;
  onKind: (v: 'staff' | 'contractor') => void;
  onTitle: (v: string) => void;
}) {
  return (
    <>
      <TextField
        label="Email"
        type="email"
        value={p.email}
        error={p.error}
        autoComplete="off"
        onChange={(e) => p.onEmail(e.target.value)}
      />
      <RadioGroup
        legend="They will work as"
        options={[
          { value: 'staff', label: KIND.staff },
          { value: 'contractor', label: KIND.contractor },
        ]}
        value={p.kind}
        onChange={(v) => p.onKind(v as 'staff' | 'contractor')}
      />
      <TextField
        label="Job title (optional)"
        value={p.title}
        maxLength={200}
        onChange={(e) => p.onTitle(e.target.value)}
      />
    </>
  );
}

/** Invites a person to the franchise by email (task 3 contract, OPS-05). */
export function InviteDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const viewer = useViewer();
  const [email, setEmail] = useState('');
  const [kind, setKind] = useState<'staff' | 'contractor'>('staff');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [created, setCreated] = useState<CreatedInvitation | null>(null);
  const [key, afterError] = useWriteKey();

  const send = async () => {
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) {
      setError('Enter an email address, like name@example.com.');
      return;
    }
    setError('');
    setBusy(true);
    setFailed('');
    try {
      const answer = await api.inviteStaff(
        viewer,
        { kind, email: email.trim(), ...(title.trim() ? { title: title.trim() } : {}) },
        key,
      );
      setCreated(answer);
      onDone();
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (created) return <CreatedView created={created} onClose={onClose} />;

  return (
    <Dialog open title="Invite a staff member" onClose={onClose}>
      <InviteFields
        email={email}
        error={error}
        kind={kind}
        title={title}
        onEmail={setEmail}
        onKind={setKind}
        onTitle={setTitle}
      />
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy}>
          {busy ? 'Sending' : 'Send invitation'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
