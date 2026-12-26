/**
 * The HQ admissions officer's identity check of an applicant (Decisions 51; task 26): the
 * application's eligibility as HQ reads it (`GET /v1/applications/{id}/eligibility`,
 * `admissions.eligibility_exception.decide`) and the recorded check
 * (`POST /v1/applications/{id}/identity-confirmations`, `admissions.identity.confirm`), both on the
 * HQ object. The API answers 404 for an application outside the caller's scope. Types come from
 * `@ivu/contracts` only.
 */
import type { ConfirmIdentityRequest, EligibilityView } from '@ivu/contracts';
import type { Viewer } from './api';
import type { PilotHttpHelpers } from './api-pilot';

/** Creates the HQ identity-check calls. */
export function createHqIdentityApi({
  http,
  post,
  recordId,
}: Pick<PilotHttpHelpers, 'http' | 'post' | 'recordId'>) {
  const app = (id: string, path: string) => `/applications/${recordId(id)}${path}`;
  return {
    /** One application's eligibility, findings and identity checks, as HQ reads them. */
    hqEligibility: (_viewer: Viewer, id: string) => http<EligibilityView>(app(id, '/eligibility')),
    /** Records how the applicant's identity was checked and the result. */
    confirmIdentity: (_viewer: Viewer, id: string, body: ConfirmIdentityRequest, key: string) =>
      post<EligibilityView>(app(id, '/identity-confirmations'), key, body),
  };
}
