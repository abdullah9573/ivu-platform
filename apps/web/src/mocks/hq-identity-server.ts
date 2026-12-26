/**
 * The preview backend of HQ identity checks: one invented application waiting for a check, with
 * clearly fake data. Like the real API it checks the codes (403), answers 404 for any other
 * application, and decides what the check unblocks. Never part of a production build.
 */
import type { EligibilityView } from '@ivu/contracts';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';

const delay = <T>(v: T, ms = 120) =>
  new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));

/** The invented application's id: the preview's example reference. */
export const EXAMPLE_IDENTITY_APPLICATION = '00000000-0000-4000-8000-000000000a61';

const seed = (): EligibilityView => ({
  applicationId: EXAMPLE_IDENTITY_APPLICATION,
  applicationNumber: 'A2026-0000061',
  handlingTenantId: '00000000-0000-4000-8000-0000000000a3',
  applicationStatus: 'under_review',
  rule: null,
  outcome: 'eligible',
  checks: [],
  decisions: [],
  identityConfirmations: [],
  offerBlockers: ['identity_not_confirmed'],
  allowedActions: ['confirm_identity'],
});

let view = seed();

/** Tests call this so one test's changes do not leak into the next. */
export const resetHqIdentityStore = () => {
  view = seed();
};

const allow = (viewer: Viewer, code: string, id: string) => {
  if (!viewer.permissions.includes(code))
    throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
  if (id !== EXAMPLE_IDENTITY_APPLICATION) throw new ApiError(404, 'We could not find this.');
};

/** The HQ identity-check calls of the preview server. */
export const hqIdentityMockApi: Pick<Api, 'hqEligibility' | 'confirmIdentity'> = {
  hqEligibility: async (viewer, id) => {
    allow(viewer, 'admissions.eligibility_exception.decide', id);
    return delay(view);
  },
  confirmIdentity: async (viewer, id, body) => {
    allow(viewer, 'admissions.identity.confirm', id);
    view.identityConfirmations.push({
      id: `00000000-0000-4000-8000-0000000a${String(70 + view.identityConfirmations.length).padStart(4, '0')}`,
      method: body.method,
      result: body.result,
      reasonCode: body.reasonCode ?? null,
      documentId: body.documentId ?? null,
      confirmedBy: viewer.personId,
      createdAt: '2026-12-26T09:00:00.000Z',
    });
    // The latest check counts: a later "not confirmed" blocks the offer again.
    const others = view.offerBlockers.filter((b) => b !== 'identity_not_confirmed');
    view.offerBlockers =
      body.result === 'confirmed' ? others : [...others, 'identity_not_confirmed'];
    return delay(view);
  },
};
