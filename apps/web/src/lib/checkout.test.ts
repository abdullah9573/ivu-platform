import { checkoutTarget, isCheckoutSessionId } from './checkout';

describe('checkoutTarget: where the browser may be sent to pay (CMS-FIN-02, SEC-05)', () => {
  const hosts = ['pay.example.com'];

  it('accepts an https page on a listed payment host', () => {
    expect(checkoutTarget('https://pay.example.com/c/cs_123', hosts)).toBe(
      'https://pay.example.com/c/cs_123',
    );
  });

  it('accepts a path of this site (the mock provider returns straight to the portal)', () => {
    expect(checkoutTarget('/app/fees/return?session=cs_1', hosts)).toBe(
      '/app/fees/return?session=cs_1',
    );
  });

  it.each([
    'http://pay.example.com/c/cs_123',
    'https://pay.example.com.evil.test/c',
    'https://evil.test/?next=pay.example.com',
    'https://user@evil.test/',
    '//evil.test/c',
    '/\\evil.test',
    'javascript:alert(1)',
    'data:text/html,hi',
    ' https://pay.example.com/c',
    'https://pay.example.com/c\n',
    '',
  ])('refuses %j', (url) => {
    expect(checkoutTarget(url, hosts)).toBeUndefined();
  });

  it('refuses every other host while no provider is chosen (Q-7)', () => {
    expect(checkoutTarget('https://pay.example.com/c', [])).toBeUndefined();
  });
});

describe('isCheckoutSessionId', () => {
  it.each(['cs_1', 'cs_AB-9'])('accepts %j', (id) => expect(isCheckoutSessionId(id)).toBe(true));
  it.each(['', '../x', 'a/b', 'x'.repeat(65), 'cs 1'])('refuses %j', (id) =>
    expect(isCheckoutSessionId(id)).toBe(false),
  );
});
