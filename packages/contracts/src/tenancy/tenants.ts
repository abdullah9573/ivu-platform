import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// The tenant API (Milestone 0 task 14; data model 2.2 `tenants`; FMS-01;
// database design D3, D13). Tenants are created only through
// core.create_tenant(): in Milestone 0 only regions and countries, by HQ
// with all-tenant scope; franchise, master franchise and centre tenants
// need an approved application or centre request, built with the
// franchise module. Request schemas are strict: an unknown key, including
// any field that would set a scope or a status (threat model API-1, API-4),
// is refused with 400.

/**
 * No control characters (data model: names are 1 to 200 characters without
 * them) and no invisible format characters (Unicode category Cf: bidi
 * overrides and isolates, zero-width space, byte order mark, ...), which
 * can make a name look like another one (task 14 review N2, R2-N2). The one
 * exception is the zero-width non-joiner and joiner (U+200C, U+200D), which
 * Persian, Urdu and Indic spellings need.
 */
const NAME = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?:[^\p{Cc}\p{Cf}]|[\u200C\u200D])+$/u);

/** Every tenant type (FMS-01). */
export const TenantTypeSchema = z.enum([
  'hq',
  'region',
  'country',
  'master_franchise',
  'franchise',
  'centre',
]);

/** Tenant status (data model 2.2; changed only by the franchise lifecycle, Milestone 1 task 15). */
export const TenantStatusSchema = z.enum([
  'prospect',
  'applicant',
  'due_diligence',
  'approved',
  'contracted',
  'onboarding',
  'active',
  'suspended',
  'expired',
  'terminated',
  'exited',
]);

/** Body of POST /v1/tenants (with an `Idempotency-Key` header). */
export const CreateTenantRequestSchema = z.strictObject({
  /** Only regions and countries in Milestone 0. */
  type: z.enum(['region', 'country']),
  /** The parent tenant: HQ or a region (FMS-01 parent rules). */
  parentId: z.uuid(),
  name: NAME,
  legalName: NAME.optional(),
  /** ISO 3166-1 alpha-2 code of the jurisdiction, for example `DE`. */
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  /** An IANA time zone name, for example `Europe/Berlin`. */
  timezone: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_+\-/]+$/),
});

/** A tenant record. */
export const TenantSchema = z.strictObject({
  id: z.uuid(),
  type: TenantTypeSchema,
  name: z.string(),
  legalName: z.string().nullable(),
  countryCode: z.string().nullable(),
  timezone: z.string(),
  status: TenantStatusSchema,
  /** The current parent; null only for HQ. */
  parentId: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
});

/** Path parameters of GET /v1/tenants/{id}. */
export const TenantIdParamsSchema = z.strictObject({ id: z.uuid() });

/** Query of GET /v1/tenants: the children of one tenant, a page at a time. */
export const ListTenantsQuerySchema = PageQuerySchema.extend({ parentId: z.uuid() });

/** A page of tenants. */
export const TenantPageSchema = pageSchema(TenantSchema);

/** Body of POST /v1/tenants. */
export type CreateTenantRequest = z.infer<typeof CreateTenantRequestSchema>;
/** A tenant record. */
export type Tenant = z.infer<typeof TenantSchema>;
/** A page of tenants. */
export type TenantPage = z.infer<typeof TenantPageSchema>;
/** Query of GET /v1/tenants. */
export type ListTenantsQuery = z.infer<typeof ListTenantsQuerySchema>;
