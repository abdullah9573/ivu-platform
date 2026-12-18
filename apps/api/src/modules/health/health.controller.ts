import { Controller, Get } from '@nestjs/common';
import { PublicRoute } from '../../platform/index.js';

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
  check(): HealthStatus {
    return { status: 'ok' };
  }
}
