import type { AppConfig } from '../../../../platform/index.js';
import type { VideoProvider } from '../domain/video-provider.js';
import { FakeVideoProvider } from './fake-video-provider.js';

/**
 * The configured video provider, or null when `VIDEO_PROVIDER=none` (the
 * config refuses the fake in production and needs the signing key with it).
 */
export function createVideoProvider(
  config: Pick<AppConfig, 'NODE_ENV' | 'VIDEO_PROVIDER' | 'VIDEO_SIGNING_SECRET'>,
): VideoProvider | null {
  if (config.VIDEO_PROVIDER === 'none') return null;
  if (config.VIDEO_SIGNING_SECRET === undefined) {
    throw new Error('VIDEO_SIGNING_SECRET is required with a video provider');
  }
  return new FakeVideoProvider({ nodeEnv: config.NODE_ENV, secret: config.VIDEO_SIGNING_SECRET });
}
