import { Controller, Get } from '@nestjs/common';

/** `GET /health`: process liveness for the container check; no data, no sign-in. */
@Controller('health')
export class HealthController {
  @Get()
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
