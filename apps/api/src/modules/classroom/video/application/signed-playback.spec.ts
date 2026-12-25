import { HttpException } from '@nestjs/common';
import { FakeVideoProvider } from '../infrastructure/fake-video-provider.js';
import { signVideoPlayback } from './signed-playback.js';

// Signed playback for an allowed viewer (Milestone 2 task 26, LMS-CLASS-02):
// every URL expires and its viewer cannot be changed (a non-member gets no
// URL of their own: the caller's access decision refuses them first; a
// leaked URL works only until it expires). Fake data only.

const SECRET = 'example-video-signing-secret-for-tests-00';
const NOW = new Date('2027-02-02T09:00:00Z');
const MEMBER = '019b2a26-0000-7000-8000-000000000001';
const NON_MEMBER = '019b2a26-0000-7000-8000-000000000002';
const VIDEO = {
  playbackRef: 'fakeplay_rec01',
  captions: [
    { language: 'en', label: 'English', playbackRef: 'fakeplay_cap01' },
    { language: 'ur', label: 'Urdu', playbackRef: 'fakeplay_cap02' },
  ],
};

describe('signed video playback (M2-26)', () => {
  const fake = new FakeVideoProvider({ nodeEnv: 'test', secret: SECRET });

  it('signs the video and each caption track until they expire', async () => {
    const playback = await signVideoPlayback(fake, 300, { viewerId: MEMBER, now: NOW }, VIDEO);
    expect(playback.expiresAt).toBe('2027-02-02T09:05:00.000Z');
    expect(playback.captions.map((caption) => caption.language)).toEqual(['en', 'ur']);
    for (const url of [playback.url, ...playback.captions.map((caption) => caption.url)]) {
      expect(fake.verify(url, NOW)).toBe('valid');
      expect(fake.verify(url, new Date('2027-02-02T09:05:00Z'))).toBe('expired');
    }
  });

  it('refuses a URL whose viewer was changed', async () => {
    const playback = await signVideoPlayback(fake, 300, { viewerId: MEMBER, now: NOW }, VIDEO);
    const handed = new URL(playback.url);
    handed.searchParams.set('viewer', NON_MEMBER);
    expect(fake.verify(handed.toString(), NOW)).toBe('invalid');
  });

  it('refuses a lifetime outside 60 to 900 seconds', async () => {
    await expect(
      signVideoPlayback(fake, 3600, { viewerId: MEMBER, now: NOW }, VIDEO),
    ).rejects.toThrow(RangeError);
  });

  it('answers 503 without a provider', async () => {
    const error = await signVideoPlayback(null, 300, { viewerId: MEMBER, now: NOW }, VIDEO).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(503);
  });
});
