import { FakeVideoProvider } from './fake-video-provider.js';
import { createVideoProvider } from './video-provider-factory.js';

// The local video provider (Milestone 2 task 26): signed URLs that expire,
// bound to one viewer and one video; development and test only. Fake data.

const SECRET = 'example-video-signing-secret-for-tests-00';
const NOW = new Date('2027-02-02T09:00:00Z');
const VIEWER = '019b2a26-0000-7000-8000-000000000001';

function fake(): FakeVideoProvider {
  return new FakeVideoProvider({ nodeEnv: 'test', secret: SECRET });
}

async function signed(provider = fake(), viewerId = VIEWER): Promise<string> {
  return provider.signPlayback({
    kind: 'video',
    playbackRef: 'fakeplay_example01',
    viewerId,
    expiresAt: new Date(NOW.getTime() + 300_000),
  });
}

describe('the fake video provider (M2-26)', () => {
  it('accepts its own URL until it expires, then refuses it', async () => {
    const url = await signed();
    expect(fake().verify(url, NOW)).toBe('valid');
    expect(fake().verify(url, new Date(NOW.getTime() + 299_000))).toBe('valid');
    expect(fake().verify(url, new Date(NOW.getTime() + 300_000))).toBe('expired');
  });

  it('refuses an altered URL, another key, or a URL moved to another viewer', async () => {
    const url = new URL(await signed());
    const longer = new URL(url);
    longer.searchParams.set('exp', String(Number(url.searchParams.get('exp')) + 3600));
    expect(fake().verify(longer.toString(), NOW)).toBe('invalid');
    const moved = new URL(url);
    moved.searchParams.set('viewer', '019b2a26-0000-7000-8000-000000000002');
    expect(fake().verify(moved.toString(), NOW)).toBe('invalid');
    const other = new FakeVideoProvider({ nodeEnv: 'test', secret: `${SECRET}-other` });
    expect(other.verify(url.toString(), NOW)).toBe('invalid');
    expect(fake().verify('not a url', NOW)).toBe('invalid');
  });

  it('runs only in development and test, and is off without a provider', () => {
    expect(() => new FakeVideoProvider({ nodeEnv: 'production', secret: SECRET })).toThrow();
    expect(
      createVideoProvider({
        NODE_ENV: 'test',
        VIDEO_PROVIDER: 'none',
        VIDEO_SIGNING_SECRET: undefined,
      }),
    ).toBeNull();
    expect(
      createVideoProvider({
        NODE_ENV: 'test',
        VIDEO_PROVIDER: 'local-fake',
        VIDEO_SIGNING_SECRET: SECRET,
      })?.name,
    ).toBe('local-fake');
  });
});
