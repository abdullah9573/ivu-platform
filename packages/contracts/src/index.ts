// Public entry point of @ivu/contracts: the Zod schemas of the IVU HTTP API
// (decision log 2026-12-18: the API owns these contracts; the web app may
// propose changes in a pull request). One folder per module, plus `common`
// for the error shape and pagination.
export {
  PROBLEM_STATUSES,
  ProblemFieldSchema,
  ProblemSchema,
  type Problem,
  type ProblemField,
} from './common/problem.js';
export {
  CursorSchema,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  PageQuerySchema,
  pageSchema,
} from './common/pagination.js';
export {
  MeAccessSchema,
  MeMembershipSchema,
  MeResponseSchema,
  type MeAccess,
  type MeMembership,
  type MeResponse,
} from './identity/me.js';
export {
  CreateTenantRequestSchema,
  ListTenantsQuerySchema,
  TenantIdParamsSchema,
  TenantPageSchema,
  TenantSchema,
  TenantStatusSchema,
  TenantTypeSchema,
  type CreateTenantRequest,
  type ListTenantsQuery,
  type Tenant,
  type TenantPage,
} from './tenancy/tenants.js';
