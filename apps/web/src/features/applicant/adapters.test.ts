import type { Application, ApplicantOffersView, PublicCatalogEntryDetail } from '@ivu/contracts';
import { applicationOf, offerOf } from './adapters';

const ID = '00000000-0000-4000-8000-000000000001';

const app: Application = {
  id: ID,
  applicationNumber: 'APP-2026-000001',
  catalogEntryId: ID,
  intakeId: ID,
  programVersionId: ID,
  status: 'offer_made',
  formAnswers: {
    countryOfResidence: 'XD',
    birthDate: null,
    highestQualification: 'Example diploma',
    alternativeVerification: null,
  },
  privacyNoticeVersionId: ID,
  privacyNoticeAcceptedAt: '2026-12-25T10:00:00Z',
  documents: [
    {
      id: ID,
      kind: 'transcript',
      fileId: ID,
      fileStatus: 'available',
      attachedAt: '2026-12-25T10:00:00Z',
    },
  ],
  history: [
    { kind: 'status', status: 'submitted', at: '2026-12-25T10:00:00Z' },
    { kind: 'reassigned', status: 'submitted', at: '2026-12-25T11:00:00Z' },
    { kind: 'status', status: 'offer_made', at: '2026-12-25T12:00:00Z' },
  ],
  allowedActions: [],
  rowVersion: 4,
  submittedAt: '2026-12-25T10:00:00Z',
  createdAt: '2026-12-25T09:00:00Z',
  updatedAt: '2026-12-25T12:00:00Z',
};

const view = (over: Partial<ApplicantOffersView>): ApplicantOffersView => ({
  applicationId: ID,
  applicationNumber: 'APP-2026-000001',
  applicationStatus: 'offer_made',
  decisions: [],
  offers: [
    {
      id: 'offer-1',
      kind: 'conditional',
      status: 'issued',
      issuedAt: '2026-12-25T12:00:00Z',
      expiresAt: '2027-01-24T12:00:00Z',
      decidedAt: null,
      withdrawalReasonCode: null,
      conditions: [
        {
          id: ID,
          code: 'final_transcript',
          status: 'pending',
          method: null,
          documentId: null,
          decidedAt: null,
        },
      ],
    },
  ],
  appeals: [],
  appealOpenUntil: null,
  allowedActions: ['accept_offer', 'decline_offer'],
  ...over,
});

const entry = {
  title: 'Example Certificate',
  intake: { sessionName: 'Example term 2027' },
} as PublicCatalogEntryDetail;

describe('the applicant answers mapped onto the pages', () => {
  it('CMS-ADM-02: lets an applicant with an open offer reply, with the programme from the catalog', () => {
    const shown = applicationOf(app, entry, view({}));
    expect(shown).toMatchObject({
      programmeTitle: 'Example Certificate',
      intakeLabel: 'Example term 2027',
      status: 'offer_made',
      allowedActions: ['reply_to_offer'],
      consent: { noticeVersionId: ID, givenAt: '2026-12-25T10:00:00Z' },
    });
    expect(shown.history.map((e) => e.status)).toEqual(['submitted', 'offer_made']);
    expect(shown.formAnswers.birthDate).toBe('');
    expect(shown.documents[0]).toMatchObject({ status: 'available', scanStatus: 'clean' });
  });

  it('names a withdrawn catalog entry plainly instead of failing', () => {
    const shown = applicationOf(app, null, null);
    expect(shown.programmeTitle).toBe('Your programme');
    expect(shown.intakeLabel).toBe('');
  });

  it('CMS-ADM-04: drops an old waitlist reason once a later decision moved the application on', () => {
    const decision = (toStatus: 'waitlisted' | 'under_review', reasonCode: string) => ({
      id: ID,
      fromStatus: 'submitted' as const,
      toStatus,
      reasonCode: reasonCode as 'cohort_full',
      createdAt: '2026-12-25T12:00:00Z',
    });
    const moved = view({
      decisions: [
        decision('waitlisted', 'cohort_full'),
        decision('under_review', 'removed_from_waitlist'),
      ],
    });
    expect(applicationOf(app, entry, moved).decision).toBeNull();
    const waiting = view({ decisions: [decision('waitlisted', 'cohort_full')] });
    expect(applicationOf({ ...app, status: 'waitlisted' }, entry, waiting).decision?.reason).toBe(
      'The intake is full.',
    );
  });

  it('CMS-ADM-04: shows the reason of a refusal and the appeal action only when the API allows it', () => {
    const refused = applicationOf(
      { ...app, status: 'rejected' },
      entry,
      view({
        offers: [],
        allowedActions: ['appeal'],
        decisions: [
          {
            id: ID,
            fromStatus: 'under_review',
            toStatus: 'rejected',
            reasonCode: 'not_eligible',
            createdAt: '2026-12-25T12:00:00Z',
          },
        ],
      }),
    );
    expect(refused.decision?.reason).toBe('The application does not meet the entry requirements.');
    expect(refused.allowedActions).toEqual(['appeal']);
  });

  it('CMS-ADM-04: offers accept and decline only on an issued offer the API lets the applicant answer', () => {
    const offer = offerOf(view({}), entry);
    expect(offer).toMatchObject({
      id: 'offer-1',
      applicationId: ID,
      allowedActions: ['accept', 'decline'],
      conditions: [{ code: 'final_transcript', description: 'Send your final transcript.' }],
    });
    const accepted = view({ allowedActions: [] });
    accepted.offers[0]!.status = 'accepted';
    expect(offerOf(accepted, entry)?.allowedActions).toEqual([]);
    expect(offerOf(view({ offers: [] }), entry)).toBeNull();
  });
});
