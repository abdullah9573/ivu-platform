import { ServiceUnavailableException } from '@nestjs/common';
import type { VideoProvider } from '../domain/video-provider.js';

// Signed playback of one video with its caption tracks (Milestone 2 task 26;
// SRS LMS-CLASS-02). The caller decides first who may watch (the recording
// rules of task 31, the asset access decision of task 15 for course videos)
// and calls this only for an allowed viewer; this step signs the video and
// every caption track for that viewer alone, each expiring after the
// configured time, so a URL that leaks stops working within minutes and
// another viewer's URL is refused by the provider.

/** A video's playback references, as its owning table keeps them. */
export interface PlayableVideo {
  readonly playbackRef: string;
  readonly captions: readonly {
    readonly language: string;
    readonly label: string;
    readonly playbackRef: string;
  }[];
}

/** The signed URLs of one video for one viewer. */
export interface SignedVideoPlayback {
  readonly url: string;
  readonly expiresAt: string;
  readonly captions: readonly {
    readonly language: string;
    readonly label: string;
    readonly url: string;
  }[];
}

/**
 * Signs a video and its caption tracks for an allowed viewer; 503
 * (`classroom.video_provider_unavailable`) without a configured provider.
 */
export async function signVideoPlayback(
  provider: VideoProvider | null,
  ttlSeconds: number,
  viewer: { readonly viewerId: string; readonly now: Date },
  video: PlayableVideo,
): Promise<SignedVideoPlayback> {
  if (provider === null) {
    throw new ServiceUnavailableException({ code: 'classroom.video_provider_unavailable' });
  }
  const expiresAt = new Date(viewer.now.getTime() + ttlSeconds * 1000);
  const sign = (kind: 'video' | 'caption', playbackRef: string) =>
    provider.signPlayback({ kind, playbackRef, viewerId: viewer.viewerId, expiresAt });
  return {
    url: await sign('video', video.playbackRef),
    expiresAt: expiresAt.toISOString(),
    captions: await Promise.all(
      video.captions.map(async (caption) => ({
        language: caption.language,
        label: caption.label,
        url: await sign('caption', caption.playbackRef),
      })),
    ),
  };
}
