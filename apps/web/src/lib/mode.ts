/**
 * Mock data answers the API while the backend is unfinished. It exists only outside production
 * builds, so a deployment never shows invented records or accepts preview accounts.
 */
export const USE_MOCKS =
  process.env.NODE_ENV !== 'production' && process.env.NEXT_PUBLIC_USE_MOCKS !== 'false';
