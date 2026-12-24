'use client';

import type { FranchiseApplication, FranchiseModel } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, Select, StatusChip, Stepper, TextField } from '@/design-system';
import { Columns } from '@/layouts/Screen';
import { PageHero } from '@/features/public/catalog/PageHero';
import { api, ApiError } from '@/lib/api';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

const MODELS: { value: FranchiseModel; label: string }[] = [
  { value: 'online', label: 'Online support partner' },
  { value: 'support_centre', label: 'Physical support centre' },
  { value: 'hybrid', label: 'Hybrid (online and local centre)' },
  { value: 'master', label: 'Country master partner (coming later)' },
];

/**
 * Public/applicant franchise application form (FMS-04, task 19 contract).
 * Country master partner is shown as coming later and refused in Phase 1.
 */
export function FranchiseApplyPage() {
  const keyFor = useIdempotencyKey();
  const [legalEntityName, setLegalEntityName] = useState('');
  const [registrationNumber, setRegistrationNumber] = useState('');
  const [countryCode, setCountryCode] = useState('PK');
  const [city, setCity] = useState('');
  const [franchiseModel, setFranchiseModel] = useState<FranchiseModel>('support_centre');
  const [ownerName, setOwnerName] = useState('');
  const [draft, setDraft] = useState<FranchiseApplication | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const saveAndSubmit = async () => {
    setBusy(true);
    setError('');
    try {
      const created =
        draft ??
        (await api.createFranchiseApplication(
          {
            legalEntityName: legalEntityName.trim(),
            registrationNumber: registrationNumber.trim() || undefined,
            countryCode: countryCode.trim().toUpperCase(),
            city: city.trim() || undefined,
            franchiseModel,
          },
          keyFor(['fa-create', legalEntityName, countryCode, franchiseModel]),
        ));
      const updated = ownerName.trim()
        ? await api.updateFranchiseApplication(
            created.id,
            {
              owners: [
                {
                  fullName: ownerName.trim(),
                  ownershipBasisPoints: 10000,
                  isApplicant: true,
                },
              ],
            },
            keyFor(['fa-owners', created.id, ownerName]),
          )
        : created;
      const submitted = await api.submitFranchiseApplication(
        updated.id,
        keyFor(['fa-submit', updated.id]),
      );
      setDraft(submitted);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not submit this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pp-page">
      <PageHero
        crumbs={[
          { label: 'Home', href: '/' },
          { label: 'Partner with us', href: '/franchise-opportunities' },
          { label: 'Apply' },
        ]}
        title="Apply to open an IVU study centre"
        lead="Every partner goes through the same due-diligence checks before an agreement is offered."
      />
      <div className="pp-wrap">
        <Stepper
          steps={['Your organisation', 'Your centre plan', 'Owners and funding', 'Documents and send']}
          current={draft?.status === 'submitted' ? 3 : 0}
        />
        <Columns
          main={
            draft?.status === 'submitted' ? (
              <Banner tone="success" title="Franchise application submitted.">
                Reference {draft.id.slice(0, 8)} for {draft.legalEntityName} ({draft.countryCode}).
                HQ will review your application and due diligence.
              </Banner>
            ) : (
              <div className="app-group">
                <Select
                  label="What kind of centre would you like to run?"
                  value={franchiseModel}
                  onChange={(v) => setFranchiseModel(v as FranchiseModel)}
                  options={MODELS}
                />
                {franchiseModel === 'master' ? (
                  <Banner tone="info" title="Country master partner is coming later">
                    Master partner agreements open in a later phase. Choose Online, Support centre
                    or Hybrid for Phase 1.
                  </Banner>
                ) : null}
                <TextField
                  label="Registered company name"
                  value={legalEntityName}
                  onChange={(e) => setLegalEntityName(e.target.value)}
                />
                <TextField
                  label="Company registration number"
                  value={registrationNumber}
                  onChange={(e) => setRegistrationNumber(e.target.value)}
                />
                <TextField
                  label="Country code (2 letters, for example PK or AE)"
                  value={countryCode}
                  onChange={(e) => setCountryCode(e.target.value)}
                />
                <TextField
                  label="City"
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                />
                <TextField
                  label="Primary beneficial owner full name"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                />
                {error ? (
                  <div role="alert">
                    <Banner tone="danger" title="Application not submitted">
                      {error}
                    </Banner>
                  </div>
                ) : null}
                <div className="row">
                  <Button
                    variant="primary"
                    disabled={
                      busy ||
                      franchiseModel === 'master' ||
                      !legalEntityName.trim() ||
                      countryCode.trim().length !== 2
                    }
                    onClick={() => void saveAndSubmit()}
                  >
                    {busy ? 'Submitting' : 'Save and continue'}
                  </Button>
                  <StatusChip tone="info">Phase 1 pilot</StatusChip>
                </div>
              </div>
            )
          }
          side={
            <aside className="detail-panel" aria-label="What happens after you apply">
              <h2>What happens after you apply</h2>
              <ol className="app-group" style={{ paddingInlineStart: '1.25rem' }}>
                <li>We check your application (legal, finance and academic teams review it).</li>
                <li>We meet you (a video call, and a visit for physical centres).</li>
                <li>Agreement (your territory, fees and duties, signed online).</li>
                <li>Set-up and training (your portal, staff accounts and training).</li>
                <li>Opening (students can enrol once IVU gives final approval).</li>
              </ol>
              <Banner tone="warning" title="Please note">
                Applying does not guarantee approval. We open new countries only after a full legal
                review. Centres may not advertise IVU degrees before IVU confirms they are
                recognised there.
              </Banner>
            </aside>
          }
        />
      </div>
    </div>
  );
}
