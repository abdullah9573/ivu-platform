import {
  Controller,
  Get,
  Header,
  Inject,
  InternalServerErrorException,
  Param,
} from '@nestjs/common';
import { VideoParamsSchema, VideoPlaybackSchema, type VideoPlayback } from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  CurrentPrincipal,
  SelfPermission,
  type DatabaseClients,
  type Principal,
} from '../../../../platform/index.js';
import { issueVideoPlayback } from '../application/playback.js';
import type { VideoProvider } from '../domain/video-provider.js';
import { VIDEO_CLOCK, VIDEO_PLAYBACK_TTL_SECONDS, VIDEO_PROVIDER } from './video-tokens.js';

// Playback of a section video (Milestone 2 task 26; LMS-CLASS-02). A self
// rule: any signed-in person may ask, and the section wall in the database
// decides (the members and staff of the section now); anyone else gets 404.
// The answer holds signed URLs for this caller only, so it is never cached.

/** Path of GET /v1/videos/{videoId}/playback. */
export class VideoParamsDto extends createZodDto(VideoParamsSchema) {}

@Controller('videos')
export class VideoPlaybackController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(VIDEO_PROVIDER) private readonly provider: VideoProvider | null,
    @Inject(VIDEO_PLAYBACK_TTL_SECONDS) private readonly ttlSeconds: number,
    @Inject(VIDEO_CLOCK) private readonly now: () => Date,
  ) {}

  @Get(':videoId/playback')
  @SelfPermission('classroom.self.video')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Signed, short-lived playback of a video of one's own section, with its caption tracks",
    status: 200,
    response: VideoPlaybackSchema,
    errors: [403, 404, 409, 503],
  })
  async playback(
    @Param() params: VideoParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<VideoPlayback> {
    // The guard admits only a person to a self rule; anything else is a bug.
    if (principal?.kind !== 'person') throw new InternalServerErrorException();
    return issueVideoPlayback(
      this.api.reader,
      this.provider,
      this.ttlSeconds,
      { personId: principal.personId, now: this.now() },
      params.videoId,
    );
  }
}
