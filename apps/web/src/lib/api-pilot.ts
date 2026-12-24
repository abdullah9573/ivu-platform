/**
 * Pilot backend API composition for Milestone 1 tasks 19, 21, 45-52 and 56-59.
 * Split per area into `api-franchise-lifecycle.ts` and `api-services.ts`.
 */
import {
  createApplicantFranchiseApi,
  createLifecycleApi,
  createRenewalExitApi,
} from './api-franchise-lifecycle';
import {
  createAcademicNoticeApi,
  createPrivacySecurityApi,
  createSafeguardingApi,
} from './api-services';

export type { LifecycleAction } from './api-franchise-lifecycle';

/** Low-level HTTP helpers injected from `api.ts` to share auth, CSRF and error handling. */
export interface PilotHttpHelpers {
  http: <T>(path: string, init?: RequestInit) => Promise<T>;
  post: <T>(path: string, key: string, body?: unknown) => Promise<T>;
  patch: <T>(path: string, key: string, body: unknown) => Promise<T>;
  tenantPath: (tenantId: string, path: string) => string;
  recordId: (id: string) => string;
  seg: (s: string) => string;
  route: (s: string) => string;
}

/** Creates the Milestone 1 pilot API client methods using shared HTTP helpers. */
export function createPilotApi(helpers: PilotHttpHelpers) {
  return {
    ...createLifecycleApi(helpers),
    ...createRenewalExitApi(helpers),
    ...createApplicantFranchiseApi(helpers),
    ...createPrivacySecurityApi(helpers),
    ...createSafeguardingApi(helpers),
    ...createAcademicNoticeApi(helpers),
  };
}
