import { Controller, Get } from '@nestjs/common';

export interface HealthStatus {
  status: 'ok';
}

@Controller('health')
export class HealthController {
  // Liveness only: the process is up. Readiness checks for the database and
  // other dependencies are added when those dependencies exist.
  @Get()
  check(): HealthStatus {
    return { status: 'ok' };
  }
}
