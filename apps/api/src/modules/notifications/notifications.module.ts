import { Module } from '@nestjs/common';
import { OwnNotificationsController } from './in-app/api/own-notifications.controller.js';

/**
 * The notifications module's API part (Milestone 1 task 59): the signed-in
 * person's in-app notices and preferences under /v1/me. Emails and notices
 * are written by the worker jobs (notification-jobs.ts), never by the API.
 * It uses the API's database clients from DatabaseModule (global).
 */
@Module({ controllers: [OwnNotificationsController] })
export class NotificationsModule {}
