import { Controller, Get } from '@nestjs/common';
import * as z from 'zod';
import { ApiRoute, PublicRoute } from '../../platform/index.js';

export interface HealthStatus {
  status: 'ok';
}

// Liveness probes carry no token (load balancer, container health check).
@PublicRoute()
@Controller('health')
export class HealthController {
  // Liveness only: the process is up. Readiness checks for the database and
  // other dependencies are added when those dependencies exist.
  @Get()
  @ApiRoute({
    summary: 'Liveness probe',
    status: 200,
    response: z.strictObject({ status: z.literal('ok') }),
  })
  check(): HealthStatus {
    return { status: 'ok' };
  }
}
