import { SESSION_TTL_SECONDS, cookieValue, readSession, signSession } from './session';

// The CMS session cookie (Milestone 1 task 33): short, signed, never renewed.

const SECRET = 'test-only-session-secret-000000000000000';
const SESSION = {
  personId: '019b2a00-0000-7000-8000-0000000003e3',
  permissions: ['cms.content.edit'],
};

describe('CMS session (M1-33)', () => {
  it('reads back what it signed within its ten minutes', async () => {
    const token = await signSession(SESSION, SECRET);
    expect(await readSession(token, SECRET)).toEqual(SESSION);
  });

  it('refuses an expired, forged or missing session', async () => {
    const issued = new Date('2027-01-01T10:00:00Z');
    const token = await signSession(SESSION, SECRET, issued);
    const later = new Date(issued.getTime() + (SESSION_TTL_SECONDS + 1) * 1000);
    expect(await readSession(token, SECRET, later)).toBeNull();
    expect(await readSession(token, 'test-only-other-secret-0000000000000000')).toBeNull();
    expect(await readSession(undefined, SECRET)).toBeNull();
  });

  it('finds one cookie in a Cookie header', () => {
    expect(cookieValue('a=1; ivu_cms_session=x.y.z; b=2', 'ivu_cms_session')).toBe('x.y.z');
    expect(cookieValue(null, 'ivu_cms_session')).toBeUndefined();
  });
});
