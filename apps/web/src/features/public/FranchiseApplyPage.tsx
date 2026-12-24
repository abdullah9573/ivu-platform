'use client';

import type { ApplicationDocumentKind, FranchiseApplication, FranchiseModel } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, RadioGroup, Select, Stepper, TextField } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { PageHero } from '@/features/public/catalog/PageHero';
import { Columns } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

const STEPS = ['Your organisation', 'Your centre plan', 'Owners and funding', 'Documents and send'];
const COUNTRIES = [
  { value: 'PK', label: 'Pakistan' },
  { value: 'AE', label: 'United Arab Emirates' },
  { value: 'SA', label: 'Saudi Arabia' },
  { value: 'GB', label: 'United Kingdom' },
  { value: 'MY', label: 'Malaysia' },
];
const MODEL_OPTIONS = [
  { value: 'online', label: 'Online support only', hint: 'Recruit and support students; no building needed.' },
  { value: 'hybrid', label: 'Hybrid centre', hint: 'Online support plus study rooms and an approved exam hall.' },
  { value: 'support_centre', label: 'Physical support centre', hint: 'Local study centre and student support.' },
  { value: 'master', label: 'Country master partner', hint: 'Coming later (not open in Phase 1).' },
];
const DOC_KINDS = [
  { value: 'legal_entity', label: 'Legal entity certificate' },
  { value: 'business_plan', label: 'Business plan' },
  { value: 'ownership', label: 'Ownership declaration' },
  { value: 'funding', label: 'Proof of funding' },
  { value: 'reference', label: 'Reference letter' },
  { value: 'jurisdictional', label: 'Local regulatory approval' },
  { value: 'other', label: 'Other supporting document' },
];

interface DraftState {
  legalEntityName: string;
  registrationNumber: string;
  countryCode: string;
  city: string;
  franchiseModel: FranchiseModel;
  ownerName: string;
  ownershipPercent: string;
  docKind: ApplicationDocumentKind;
  docFileId: string;
}

const INITIAL: DraftState = {
  legalEntityName: '', registrationNumber: '', countryCode: 'PK', city: '',
  franchiseModel: 'hybrid', ownerName: '', ownershipPercent: '', docKind: 'legal_entity', docFileId: '',
};

function parseOwnership(raw: string): number | null {
  const n = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(n) || n < 1 || n > 100) return null;
  return Math.round(n * 100);
}

/** 4-step franchise application form (design 02-15, task 19). */
export function FranchiseApplyPage() {
  const { user } = useAuth();
  const keyFor = useIdempotencyKey();
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<DraftState>(INITIAL);
  const [draft, setDraft] = useState<FranchiseApplication | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof DraftState>(k: K, v: DraftState[K]) => setForm((p) => ({ ...p, [k]: v }));

  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.'); }
    finally { setBusy(false); }
  };

  const attachDoc = () =>
    draft && form.docFileId.trim() && void run(async () => {
      const updated = await api.attachFranchiseApplicationDocument(draft.id, { kind: form.docKind, fileId: form.docFileId.trim() }, keyFor(['fa-d', draft.id, form.docFileId]));
      setDraft(updated);
      set('docFileId', '');
    });

  const next = () =>
    void run(async () => {
      if (step === 0) {
        const created = draft ?? (await api.createFranchiseApplication({ legalEntityName: form.legalEntityName.trim(), countryCode: form.countryCode, city: form.city.trim() || undefined, franchiseModel: form.franchiseModel }, keyFor(['fa-c', form.legalEntityName, form.countryCode])));
        setDraft(created);
        setStep(1);
      } else if (step === 1 && draft) {
        if (form.registrationNumber.trim()) setDraft(await api.updateFranchiseApplication(draft.id, { registrationNumber: form.registrationNumber.trim() }, keyFor(['fa-p', draft.id, form.registrationNumber])));
        setStep(2);
      } else if (step === 2 && draft) {
        const bps = parseOwnership(form.ownershipPercent);
        if (bps === null) { setError('Enter an ownership percentage between 1 and 100.'); return; }
        setDraft(await api.updateFranchiseApplication(draft.id, { owners: [{ fullName: form.ownerName.trim(), ownershipBasisPoints: bps, isApplicant: true }] }, keyFor(['fa-o', draft.id, form.ownerName, bps])));
        setStep(3);
      } else if (step === 3 && draft) {
        setDraft(await api.submitFranchiseApplication(draft.id, keyFor(['fa-s', draft.id])));
      }
    });

  return (
    <div className="pp-page">
      <PageHero crumbs={[{ label: 'Home', href: '/' }, { label: 'Partner with us', href: '/franchise-opportunities' }, { label: 'Apply' }]} title="Apply to open an IVU study centre" lead="This takes about 20 minutes. You can save and come back." />
      <div className="pp-wrap">
        {!user ? (
          <Banner tone="info" title="Sign in to start an application">Franchise applications require an applicant account. <a href="/login?next=/franchise-apply">Sign in or register</a> to continue.</Banner>
        ) : (
          <>
            <Stepper steps={STEPS} current={step} />
            <Columns
              main={draft?.status === 'submitted' ? <Banner tone="success" title="Franchise application submitted.">Reference {draft.id.slice(0, 8)} for {draft.legalEntityName}.</Banner> : <ApplyStepBody step={step} form={form} set={set} draft={draft} busy={busy} error={error} onBack={() => setStep((s) => Math.max(0, s - 1))} onNext={next} onAttach={attachDoc} />}
              side={<ApplySidebar />}
            />
          </>
        )}
      </div>
    </div>
  );
}

function ApplyStepBody({ step, form, set, draft, busy, error, onBack, onNext, onAttach }: { step: number; form: DraftState; set: <K extends keyof DraftState>(k: K, v: DraftState[K]) => void; draft: FranchiseApplication | null; busy: boolean; error: string; onBack: () => void; onNext: () => void; onAttach: () => void }) {
  const blocked = (step === 0 && (!form.legalEntityName.trim() || form.franchiseModel === 'master')) || (step === 2 && (!form.ownerName.trim() || parseOwnership(form.ownershipPercent) === null));
  return (
    <div className="app-group">
      <h2>Step {step + 1}: {STEPS[step]}</h2>
      {step === 0 ? (
        <>
          <TextField label="Registered company name" value={form.legalEntityName} onChange={(e) => set('legalEntityName', e.target.value)} />
          <Select label="Country" value={form.countryCode} onChange={(v) => set('countryCode', v)} options={COUNTRIES} />
          <TextField label="City" value={form.city} onChange={(e) => set('city', e.target.value)} />
          <RadioGroup legend="What kind of centre would you like to run?" value={form.franchiseModel} onChange={(v) => set('franchiseModel', v as FranchiseModel)} options={MODEL_OPTIONS} />
        </>
      ) : null}
      {step === 1 ? (
        <>
          <p className="muted">Your centre model: <strong>{form.franchiseModel.replaceAll('_', ' ')}</strong> in {form.city || form.countryCode}.</p>
          <TextField label="Company registration number (optional)" value={form.registrationNumber} onChange={(e) => set('registrationNumber', e.target.value)} />
        </>
      ) : null}
      {step === 2 ? (
        <>
          <TextField label="Beneficial owner full name" value={form.ownerName} onChange={(e) => set('ownerName', e.target.value)} />
          <TextField label="Ownership percentage (1 to 100)" inputMode="decimal" value={form.ownershipPercent} onChange={(e) => set('ownershipPercent', e.target.value)} />
        </>
      ) : null}
      {step === 3 ? (
        <>
          <div className="row">
            <Select label="Document type" value={form.docKind} onChange={(v) => set('docKind', v as ApplicationDocumentKind)} options={DOC_KINDS} />
            <TextField label="Uploaded file ID" value={form.docFileId} onChange={(e) => set('docFileId', e.target.value)} />
            <Button disabled={busy || !form.docFileId.trim()} onClick={onAttach}>Attach document</Button>
          </div>
          {draft?.documents?.length ? <p className="muted">{draft.documents.length} document(s) attached.</p> : <Banner tone="info" title="Documents">Attach supporting documents before final submission, or finish later from your applicant portal.</Banner>}
        </>
      ) : null}
      {error ? <div role="alert"><Banner tone="danger" title="Not saved">{error}</Banner></div> : null}
      <div className="row">
        {step > 0 ? <Button onClick={onBack}>Back</Button> : <Button href="/franchise-opportunities">Cancel</Button>}
        <Button href="/application-status">Save and finish later</Button>
        <Button variant="primary" disabled={busy || blocked} onClick={onNext}>{step === 3 ? 'Submit application' : 'Save and continue'}</Button>
      </div>
    </div>
  );
}

function ApplySidebar() {
  return (
    <aside className="detail-panel" aria-label="What happens after you apply">
      <h2>What happens after you apply</h2>
      <ol className="app-group">
        <li>We check your application (legal, finance and academic teams review it).</li>
        <li>We meet you (a video call, and a visit for physical centres).</li>
        <li>Agreement (your territory, fees and duties, signed online).</li>
        <li>Set-up and training (your portal, staff accounts and training).</li>
        <li>Opening (students can enrol once IVU gives final approval).</li>
      </ol>
      <Banner tone="warning" title="Please note">Applying does not guarantee approval. Centres may not advertise IVU degrees before IVU confirms they are recognised there.</Banner>
    </aside>
  );
}
