/**
 * Headquarters network reads on real routes (live-test fix 2026-12-26; screen plan HQ-02): the
 * tenant record and the child tenants of one tenant, a page at a time (`GET /v1/tenants/{id}` and
 * `GET /v1/tenants?parentId=`, both `core.tenant.read`).
 * The API checks the parent against the caller's subtree (TEN-01). Types come from
 * `@ivu/contracts` only.
 */
import type { Tenant, TenantPage } from '@ivu/contracts';
import type { PilotHttpHelpers } from './api-pilot';

/** The most child tenants one page asks for (the contract's page limit). */
export const CHILD_PAGE_SIZE = 100;

/** Creates the HQ network calls. */
export function createHqNetworkApi({
  http,
  seg,
  recordId,
}: Pick<PilotHttpHelpers, 'http' | 'seg' | 'recordId'>) {
  return {
    /** One tenant's record: name, type, country and status. */
    tenantRecord: (id: string) => http<Tenant>(`/tenants/${recordId(id)}`),
    /** One page of a tenant's current children, with their type and status. */
    childTenants: (parentId: string, cursor?: string) =>
      http<TenantPage>(
        `/tenants?parentId=${seg(parentId)}&limit=${CHILD_PAGE_SIZE}${
          cursor ? `&cursor=${seg(cursor)}` : ''
        }`,
      ),
  };
}
