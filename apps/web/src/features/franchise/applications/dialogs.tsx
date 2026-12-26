'use client';

import type {
  AdmissionsDocument,
  EligibilityCheckMethod,
  EligibilityFinding,
  EligibilityRule,
} from '@ivu/contracts';
import { useState, type ReactNode } from 'react';
import { Button, Checkbox, Dialog, RadioGroup, Select, TextField } from '@/design-system';
import { errorText, Failed, useWriteKey } from '../ui';
import {
  type CounsellorConditionCode,
  COUNSELLOR_CONDITIONS,
  CONDITION,
  DOCUMENT_KIND,
  FILE_STATUS,
  FINDING,
  METHOD,
  optionsOf,
} from './words';

// The dialogs of the application review commands (screen plan FE-5b, CEN-04). Each sends only
// what the person chose, with one idempotency key per dialog; the server decides the result and
// answers the new view. Codes, never free text (AUD-5).

/** Sends one command and keeps its busy and failed state; a refusal gets a new key. */
export function useCommand(onDone: () => void) {
  const [key, afterError] = useWriteKey();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const run = async (send: (key: string) => Promise<void>) => {
    setBusy(true);
    setFailed('');
    try {
      await send(key);
      onDone();
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, failed, run };
}

/** The frame of every command dialog: its fields, a failure, send and cancel. */
function Frame(p: {
  title: string;
  button: string;
  busy: boolean;
  failed: string;
  onSend: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog open title={p.title} onClose={p.onClose}>
      {p.children}
      {p.failed ? <Failed message={p.failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={p.onSend} disabled={p.busy}>
          {p.busy ? 'Saving' : p.button}
        </Button>
        <Button onClick={p.onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/** A command that needs one reason code (exception, waiting list, rejection, withdrawal, waiver). */
export function ReasonDialog<K extends string>(p: {
  title: string;
  text: string;
  button: string;
  reasons: Partial<Record<K, string>>;
  send: (reason: K, key: string) => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const command = useCommand(p.onDone);
  const onSend = () => {
    if (!reason) return setError('Choose a reason.');
    setError('');
    void command.run((key) => p.send(reason as K, key));
  };
  return (
    <Frame {...p} busy={command.busy} failed={command.failed} onSend={onSend}>
      <p>{p.text}</p>
      <Select
        label="Reason"
        value={reason}
        error={error}
        onChange={setReason}
        options={optionsOf(p.reasons)}
      />
    </Frame>
  );
}

/** The documents a finding may name, as select options. */
const documentOptions = (documents: AdmissionsDocument[]) =>
  documents
    .filter((d) => d.kind !== 'id')
    .map((d) => ({
      value: d.id,
      label: `${DOCUMENT_KIND[d.kind]} (${FILE_STATUS[d.fileStatus]})`,
    }));

/** How it was verified and, for a document, which one. */
function VerifiedBy(p: {
  method: EligibilityCheckMethod;
  documentId: string;
  documents: AdmissionsDocument[];
  error: string;
  onMethod: (m: EligibilityCheckMethod) => void;
  onDocument: (id: string) => void;
}) {
  return (
    <>
      <RadioGroup
        legend="How you checked it"
        options={optionsOf(METHOD)}
        value={p.method}
        onChange={(v) => p.onMethod(v as EligibilityCheckMethod)}
      />
      {p.method === 'document' ? (
        <Select
          label="Document"
          value={p.documentId}
          error={p.error}
          onChange={p.onDocument}
          options={documentOptions(p.documents)}
        />
      ) : null}
    </>
  );
}

/** Which check of the rule and the finding. */
function CheckFields(p: {
  rule: EligibilityRule;
  checkCode: string;
  finding: EligibilityFinding;
  onCheck: (code: string) => void;
  onFinding: (f: EligibilityFinding) => void;
}) {
  return (
    <>
      <Select
        label="Check"
        value={p.checkCode}
        onChange={p.onCheck}
        options={p.rule.checks.map((c) => ({ value: c.code, label: c.code.replaceAll('_', ' ') }))}
      />
      <RadioGroup
        legend="Finding"
        options={optionsOf(FINDING)}
        value={p.finding}
        onChange={(v) => p.onFinding(v as EligibilityFinding)}
      />
    </>
  );
}

/** The document kind a check takes as evidence (the API refuses any other kind). */
const evidenceOf = (rule: EligibilityRule, code: string) =>
  rule.checks.find((c) => c.code === code)?.evidence;

/** Records one finding of a check of the rule (CMS-ADM-03). */
export function CheckDialog(p: {
  rule: EligibilityRule;
  documents: AdmissionsDocument[];
  send: (
    body: {
      checkCode: string;
      finding: EligibilityFinding;
      method: EligibilityCheckMethod;
      documentId: string | null;
    },
    key: string,
  ) => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [checkCode, setCheckCode] = useState(p.rule.checks[0]?.code ?? '');
  const [finding, setFinding] = useState<EligibilityFinding>('met');
  const [method, setMethod] = useState<EligibilityCheckMethod>('document');
  const [documentId, setDocumentId] = useState('');
  const [error, setError] = useState('');
  const command = useCommand(p.onDone);
  const onSend = () => {
    if (method === 'document' && !documentId) return setError('Choose the document.');
    setError('');
    const body = {
      checkCode,
      finding,
      method,
      documentId: method === 'document' ? documentId : null,
    };
    void command.run((key) => p.send(body, key));
  };
  return (
    <Frame
      title="Record a finding"
      button="Save finding"
      {...command}
      onSend={onSend}
      onClose={p.onClose}
    >
      <CheckFields
        rule={p.rule}
        checkCode={checkCode}
        finding={finding}
        onCheck={setCheckCode}
        onFinding={setFinding}
      />
      <VerifiedBy
        method={method}
        documentId={documentId}
        documents={p.documents.filter((d) => d.kind === evidenceOf(p.rule, checkCode))}
        error={error}
        onMethod={setMethod}
        onDocument={setDocumentId}
      />
    </Frame>
  );
}

/** Issues an offer: days to answer and any conditions (task 27). */
export function OfferDialog(p: {
  send: (
    body: { responseDays: number; conditions: CounsellorConditionCode[] },
    key: string,
  ) => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [days, setDays] = useState('14');
  const [conditions, setConditions] = useState<CounsellorConditionCode[]>([]);
  const [error, setError] = useState('');
  const command = useCommand(p.onDone);
  const onSend = () => {
    const responseDays = Number(days);
    if (!Number.isInteger(responseDays) || responseDays < 7 || responseDays > 60)
      return setError('Give the applicant 7 to 60 days to answer.');
    setError('');
    void command.run((key) => p.send({ responseDays, conditions }, key));
  };
  const toggle = (code: CounsellorConditionCode, on: boolean) =>
    setConditions((list) => (on ? [...list, code] : list.filter((c) => c !== code)));
  return (
    <Frame
      title="Make an offer"
      button="Send offer"
      {...command}
      onSend={onSend}
      onClose={p.onClose}
    >
      <TextField
        label="Days to answer (7 to 60)"
        type="number"
        value={days}
        error={error}
        onChange={(e) => setDays(e.target.value)}
      />
      <fieldset>
        <legend>Conditions (none for an unconditional offer)</legend>
        {COUNSELLOR_CONDITIONS.map((code) => (
          <Checkbox
            key={code}
            label={CONDITION[code]}
            checked={conditions.includes(code)}
            onChange={(on) => toggle(code, on)}
          />
        ))}
      </fieldset>
    </Frame>
  );
}

/** Finds one pending offer condition met or failed. */
export function ConditionDialog(p: {
  label: string;
  documents: AdmissionsDocument[];
  send: (
    body: { status: 'met' | 'failed'; method: EligibilityCheckMethod; documentId: string | null },
    key: string,
  ) => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [status, setStatus] = useState<'met' | 'failed'>('met');
  const [method, setMethod] = useState<EligibilityCheckMethod>('document');
  const [documentId, setDocumentId] = useState('');
  const [error, setError] = useState('');
  const command = useCommand(p.onDone);
  const onSend = () => {
    if (method === 'document' && !documentId) return setError('Choose the document.');
    setError('');
    const body = { status, method, documentId: method === 'document' ? documentId : null };
    void command.run((key) => p.send(body, key));
  };
  return (
    <Frame
      title={`Condition: ${p.label}`}
      button="Save"
      {...command}
      onSend={onSend}
      onClose={p.onClose}
    >
      <RadioGroup
        legend="Result"
        options={[
          { value: 'met', label: 'Met' },
          { value: 'failed', label: 'Not met' },
        ]}
        value={status}
        onChange={(v) => setStatus(v as 'met' | 'failed')}
      />
      <VerifiedBy
        method={method}
        documentId={documentId}
        documents={p.documents}
        error={error}
        onMethod={setMethod}
        onDocument={setDocumentId}
      />
    </Frame>
  );
}
