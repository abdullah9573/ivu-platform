// Public entry point of the tenancy module (Milestone 0 task 14): the tenant
// API (POST /v1/tenants, GET /v1/tenants/{id}, GET /v1/tenants). Other code
// imports it only through this file (ADR-009).
export { TenancyModule } from './tenancy.module.js';
export type { TenancyModuleOptions } from './tenancy.module.js';
