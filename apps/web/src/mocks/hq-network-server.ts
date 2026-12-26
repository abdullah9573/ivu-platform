/**
 * The preview backend of the HQ network reads: an invented tenant tree with clearly fake names,
 * answered a page at a time like `GET /v1/tenants?parentId=`. Never part of a production build.
 */
import type { Tenant } from '@ivu/contracts';
import type { Api } from '@/lib/api';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

const at = '2026-01-05T09:00:00.000Z';
const tenant = (
  id: string,
  type: Tenant['type'],
  name: string,
  parentId: string | null,
  status: Tenant['status'] = 'active',
  countryCode: string | null = 'XA',
): Tenant => ({
  id,
  type,
  name,
  legalName: null,
  countryCode,
  timezone: 'UTC',
  status,
  parentId,
  createdAt: at,
});

const HQ = '00000000-0000-4000-8000-0000000000a0';
const REGION = '00000000-0000-4000-8000-0000000000a2';
const NORTH = '00000000-0000-4000-8000-0000000000a3';

/** Invented network: HQ, one region, two franchises and their centres. */
const TENANTS: Tenant[] = [
  tenant(HQ, 'hq', 'Example Headquarters', null, 'active', null),
  tenant(REGION, 'region', 'Example Region', HQ, 'active', null),
  tenant(NORTH, 'franchise', 'Example North Franchise', REGION),
  tenant('00000000-0000-4000-8000-0000000000a4', 'centre', 'Example North Centre', NORTH),
  tenant(
    '00000000-0000-4000-8000-0000000000a5',
    'franchise',
    'Example South Franchise',
    REGION,
    'onboarding',
    'XB',
  ),
];

type HqNetworkCalls = Pick<Api, 'tenantRecord' | 'childTenants'>;

/** The HQ network reads of the preview server. The session's own tenant stands for HQ. */
export const hqNetworkMockApi: HqNetworkCalls = {
  tenantRecord: async (id) => {
    await delay(null);
    const found = TENANTS.find((t) => t.id === id);
    return structuredClone(found ?? { ...TENANTS[0]!, id });
  },
  childTenants: async (parentId) => {
    await delay(null);
    // The session's HQ id differs from the invented one, so an unknown parent reads as HQ.
    const parent = TENANTS.some((t) => t.id === parentId) ? parentId : HQ;
    return {
      items: structuredClone(TENANTS.filter((t) => t.parentId === parent)),
      nextCursor: null,
    };
  },
};
