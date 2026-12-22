import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  InAppNotificationPageSchema,
  InAppNotificationSchema,
  ListNotificationsQuerySchema,
  MarkAllReadRequestSchema,
  NotificationIdParamsSchema,
  NotificationPreferencesSchema,
  UnreadCountSchema,
  UpdateNotificationPreferencesRequestSchema,
  type InAppNotification,
  type InAppNotificationPage,
  type NotificationPreferences,
  type UnreadCount,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  SelfPermission,
  decodeIdCursor,
  idempotentResponse,
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  PreferenceError,
  readOwnPreferences,
  updateOwnPreferences,
} from '../../preferences/application/own-preferences.js';
import {
  countOwnUnread,
  listOwnNotices,
  markAllOwnNoticesRead,
  markOwnNoticeRead,
  NoticeNotFoundError,
  noticeAudienceOf,
  type NoticeAudience,
} from '../application/own-notices.js';

// The signed-in person's own notifications (Milestone 1 task 59;
// CMS-AWARD-05: in-app channel, preferences and delivery status; SEC-02,
// TEN-01). Person routes with self rules: every signed-in, active person
// passes them without a role grant, and row-level security limits every
// read and write to the caller's own rows. Responses are per person and
// never cached. State changes take an Idempotency-Key (SRS §19).

/** Query of GET /v1/me/notifications. */
export class ListNotificationsQueryDto extends createZodDto(ListNotificationsQuerySchema) {}
/** Path of POST /v1/me/notifications/{notificationId}/read. */
export class NotificationIdParamsDto extends createZodDto(NotificationIdParamsSchema) {}
/** Body of POST /v1/me/notifications/read-all. */
export class MarkAllReadRequestDto extends createZodDto(MarkAllReadRequestSchema) {}
/** Body of PUT /v1/me/notification-preferences. */
export class UpdateNotificationPreferencesRequestDto extends createZodDto(
  UpdateNotificationPreferencesRequestSchema,
) {}

/** Thrown when the guards left no person or idempotency request (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function personOf(principal: Principal | undefined): string {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return principal.personId;
}

/**
 * The reader's current roles from the policy guard's caller context (the
 * signed cache, at most 60 s old, D16): notices of a role-bound type show
 * only while the role is held (owner decision 2026-12-22).
 */
function audienceOf(authorization: RequestAuthorization | undefined): NoticeAudience {
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return noticeAudienceOf(access, new Date());
}

function requireIdempotency(idempotency: IdempotencyRequest | undefined): IdempotencyRequest {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return idempotency;
}

/** The person's in-app notices and preferences. */
@Controller('me')
export class OwnNotificationsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('notifications')
  @SelfPermission('notifications.self.read')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in person's in-app notifications, newest first (keyset pages)",
    status: 200,
    response: InAppNotificationPageSchema,
    errors: [403],
  })
  async list(
    @Query() query: ListNotificationsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<InAppNotificationPage> {
    const rows = await listOwnNotices(this.api.reader, personOf(principal), {
      limit: query.limit,
      audience: audienceOf(authorization),
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
      unreadOnly: query.unread === 'true',
    });
    return pageOf(rows, query.limit);
  }

  @Get('notifications/unread-count')
  @SelfPermission('notifications.self.read')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The number of the signed-in person's unread notifications (at most 1000)",
    status: 200,
    response: UnreadCountSchema,
    errors: [403],
  })
  async unreadCount(
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<UnreadCount> {
    return {
      unreadCount: await countOwnUnread(
        this.api.reader,
        personOf(principal),
        audienceOf(authorization),
      ),
    };
  }

  @Post('notifications/:notificationId/read')
  @HttpCode(200)
  @Idempotent()
  @SelfPermission('notifications.self.manage')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Mark one of the signed-in person's notifications read",
    status: 200,
    response: InAppNotificationSchema,
    errors: [403, 404, 409, 422],
  })
  async markRead(
    @Param() params: NotificationIdParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<InAppNotification>> {
    try {
      const { outcome, notice } = await markOwnNoticeRead(this.api.writer, params.notificationId, {
        personId: personOf(principal),
        audience: audienceOf(authorization),
        idempotency: requireIdempotency(idempotency),
      });
      return idempotentResponse(outcome, notice);
    } catch (error) {
      // Another person's notice, or one hidden from this reader, answers
      // exactly like a missing one.
      if (error instanceof NoticeNotFoundError) {
        throw new NotFoundException({ code: 'notifications.notice_not_found' });
      }
      throw error;
    }
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  @Idempotent()
  @SelfPermission('notifications.self.manage')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Mark the signed-in person's notifications up to one id read",
    status: 200,
    response: UnreadCountSchema,
    errors: [403, 409, 422],
  })
  async markAllRead(
    @Body() body: MarkAllReadRequestDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<UnreadCount>> {
    const { outcome, unreadCount } = await markAllOwnNoticesRead(this.api.writer, body, {
      personId: personOf(principal),
      audience: audienceOf(authorization),
      idempotency: requireIdempotency(idempotency),
    });
    return idempotentResponse(outcome, { unreadCount });
  }

  @Get('notification-preferences')
  @SelfPermission('notifications.self.read')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in person's notification preferences per topic and channel",
    status: 200,
    response: NotificationPreferencesSchema,
    errors: [403],
  })
  async preferences(
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<NotificationPreferences> {
    return readOwnPreferences(this.api.reader, personOf(principal));
  }

  @Put('notification-preferences')
  @Idempotent()
  @SelfPermission('notifications.self.manage')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Switch notification topics on or off per channel for the signed-in person',
    status: 200,
    response: NotificationPreferencesSchema,
    errors: [403, 409, 422],
  })
  async updatePreferences(
    @Body() body: UpdateNotificationPreferencesRequestDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<NotificationPreferences>> {
    try {
      const { outcome, preferences } = await updateOwnPreferences(this.api.writer, body, {
        personId: personOf(principal),
        idempotency: requireIdempotency(idempotency),
      });
      return idempotentResponse(outcome, preferences);
    } catch (error) {
      if (error instanceof PreferenceError) {
        throw new UnprocessableEntityException({ code: error.code });
      }
      throw error;
    }
  }
}
