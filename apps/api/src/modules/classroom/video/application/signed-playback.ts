import { ServiceUnavailableException } from '@nestjs/common';
import type { VideoProvider } from '../domain/video-provider.js';

// Signed playback of one video with its caption tracks (Milestone 2 task 26;
// SRS LMS-CLASS-02). The caller decides first who may watch (the recording
// rules of task 31, the asset access decision of task 15 for course videos)
// and calls this only for an allowed viewer; this step signs the video and
// every caption track, each expiring after the configured time. The viewer
// is recorded in the signature for tracing and cannot be changed, but
// anyone holding the URL can play it until it expires (security review):
// the access decision before signing and the short lifetime (60-900 s) are
// the whole control, so a leaked URL stops working within minutes.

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
  // Short-lived only, whatever a caller passes (the config bounds the setting).
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 900) {
    throw new RangeError('playback lifetime must be 60 to 900 seconds');
  }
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
