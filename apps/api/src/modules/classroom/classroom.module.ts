import { Module, type DynamicModule } from '@nestjs/common';
import { VideoPlaybackController } from './video/api/video-playback.controller.js';
import {
  VIDEO_CLOCK,
  VIDEO_PLAYBACK_TTL_SECONDS,
  VIDEO_PROVIDER,
} from './video/api/video-tokens.js';
import type { VideoProvider } from './video/domain/video-provider.js';

/** What the classroom routes need from the app (Milestone 2 task 26). */
export interface ClassroomModuleOptions {
  /** The configured video provider, or null when `VIDEO_PROVIDER=none` (503). */
  readonly videoProvider: VideoProvider | null;
  /** How long a signed playback URL lives, in seconds. */
  readonly playbackTtlSeconds: number;
  /** The clock (tests set it). */
  readonly now?: () => Date;
}

/** The classroom's API routes: video playback so far (task 26). */
@Module({})
export class ClassroomModule {
  /** The module with its provider and settings. */
  static forRoot(options: ClassroomModuleOptions): DynamicModule {
    return {
      module: ClassroomModule,
      controllers: [VideoPlaybackController],
      providers: [
        { provide: VIDEO_PROVIDER, useValue: options.videoProvider },
        { provide: VIDEO_PLAYBACK_TTL_SECONDS, useValue: options.playbackTtlSeconds },
        { provide: VIDEO_CLOCK, useValue: options.now ?? (() => new Date()) },
      ],
    };
  }
}
