/**
 * The centre finance officer's reads on real routes (live-test fix 2026-12-26): the franchise's
 * invoices, a page at a time (`GET /v1/tenants/{t}/invoices`, `finance.invoice.read`). The tenant
 * is the session's (`tenantOf`), which the API checks against the caller's membership (TEN-01).
 * Types come from `@ivu/contracts` only.
 */
import type { InvoicePage } from '@ivu/contracts';
import type { Viewer } from './api';
import type { PilotHttpHelpers } from './api-pilot';

/** What the centre finance calls need besides the shared HTTP helpers. */
export interface CentreFinanceHelpers extends Pick<PilotHttpHelpers, 'http' | 'seg'> {
  /** The session's tenant id, refused when none is chosen. */
  tenantOf: (viewer: Viewer) => string;
}

/** Creates the centre finance reads. */
export function createCentreFinanceApi({ http, seg, tenantOf }: CentreFinanceHelpers) {
  return {
    /** One page of the franchise’s invoices, oldest first (the API orders them by id). */
    centreInvoices: (viewer: Viewer, cursor?: string) =>
      http<InvoicePage>(
        `/tenants/${tenantOf(viewer)}/invoices?limit=50${cursor ? `&cursor=${seg(cursor)}` : ''}`,
      ),
  };
}
