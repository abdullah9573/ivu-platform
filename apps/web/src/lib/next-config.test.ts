import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
} from 'next/constants';
import nextConfig from '../../next.config';

// The mock sign-in must never ship, whatever NODE_ENV says (PR #22 review S5, SEC-01).
describe('production mock guard', () => {
  const saved = process.env.NEXT_PUBLIC_USE_MOCKS;
  afterEach(() => {
    if (saved === undefined) delete process.env.NEXT_PUBLIC_USE_MOCKS;
    else process.env.NEXT_PUBLIC_USE_MOCKS = saved;
  });

  it.each([PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER])(
    'refuses mocks in the %s phase',
    (phase) => {
      for (const asked of ['true', '1', 'yes']) {
        process.env.NEXT_PUBLIC_USE_MOCKS = asked;
        expect(() => nextConfig(phase)).toThrow(/cannot use mocks/);
      }
    },
  );

  it.each([PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER])(
    'switches mocks off when unset or empty in the %s phase',
    (phase) => {
      for (const unset of [undefined, '']) {
        if (unset === undefined) delete process.env.NEXT_PUBLIC_USE_MOCKS;
        else process.env.NEXT_PUBLIC_USE_MOCKS = unset;
        nextConfig(phase);
        expect(process.env.NEXT_PUBLIC_USE_MOCKS).toBe('false');
      }
    },
  );

  it('allows mocks on the development server', () => {
    process.env.NEXT_PUBLIC_USE_MOCKS = 'true';
    expect(() => nextConfig(PHASE_DEVELOPMENT_SERVER)).not.toThrow();
    expect(process.env.NEXT_PUBLIC_USE_MOCKS).toBe('true');
  });
});
