import { Module } from '@nestjs/common';
import { MeController } from './me/api/me.controller.js';
import { BackchannelLogoutController } from './sessions/api/backchannel-logout.controller.js';

/**
 * The identity module's HTTP routes (Milestone 0 task 14): GET /v1/me and
 * the Keycloak back-channel logout. It uses the API's database clients
 * (DatabaseModule, global) and the logout token verifier (AuthModule).
 */
@Module({
  controllers: [MeController, BackchannelLogoutController],
})
export class IdentityModule {}
