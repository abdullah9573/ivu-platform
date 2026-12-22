import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import {
  AffectedTenantPageSchema,
  AffectedTenantsQuerySchema,
  type AffectedTenantPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
  RequirePermission,
  decodeIdCursor,
  encodeIdCursor,
  type DatabaseClients,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { findAffectedTenants } from '../application/affected-tenants.js';
import { INCIDENT_QUERY_PERMISSION } from '../domain/incident-query.js';
import { AUDIT_READER_DATABASE, SECURITY_CLOCK } from './incidents-tokens.js';

// The affected-tenant query route (Milestone 1 task 48; TEN-07, TEN-05,
// SEC-12; threat model AUD-5, AUD-6, API-1; runbook
// docs/runbooks/incident-response.md). The policy guard checks
// `audit.event.read` on the fixed HQ object (only security_auditor holds
// it; a denial is audited by the guard), and the application checks the
// scope rule again before any read. A read-only GET, but every run is
// audited; the answer is confidential and never cached.

/** Query of GET /v1/security/incidents/affected-tenants. */
export class AffectedTenantsQueryDto extends createZodDto(AffectedTenantsQuerySchema) {}

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

@Controller('security/incidents')
export class IncidentsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(AUDIT_READER_DATABASE) private readonly auditReader: DatabaseClients | null,
    @Inject(SECURITY_CLOCK) private readonly now: () => Date,
  ) {}

  @Get('affected-tenants')
  @RequirePermission(INCIDENT_QUERY_PERMISSION, HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'List the tenants touched by audit events that match an incident (security auditor only; every run is audited)',
    status: 200,
    response: AffectedTenantPageSchema,
    errors: [403, 422, 503],
  })
  async affectedTenants(
    @Query() query: AffectedTenantsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AffectedTenantPage> {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    const access = authorization?.access;
    if (access === undefined) throw new GuardResultMissingError('no caller context');
    const result = await findAffectedTenants(
      { auditReader: this.auditReader?.reader, api: this.api.writer },
      { personId: principal.personId, sessionId: principal.sessionId, access },
      query,
      query.cursor === undefined ? undefined : decodeIdCursor(query.cursor),
      this.now(),
    );
    return {
      items: [...result.items],
      nextCursor: result.lastTenantId === null ? null : encodeIdCursor(result.lastTenantId),
    };
  }
}
