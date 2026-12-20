import { buttonHref, safeHref } from './safeHref';

it('SEC-05: keeps only links inside this site', () => {
  expect(safeHref('/app/grades?tab=1')).toBe('/app/grades?tab=1');
  for (const bad of [
    '//evil.example',
    '/\\evil.example',
    'https://evil.example',
    'javascript:1',
    '',
  ])
    expect(safeHref(bad)).toBe('/');
});

it('SEC-05: rejects a link that hides another host behind a tab or newline', () => {
  expect(safeHref('/\t/evil.example')).toBe('/');
  expect(safeHref('/\n/evil.example')).toBe('/');
});

describe('buttonHref (SEC-05)', () => {
  it('keeps relative links and absolute https: links', () => {
    for (const ok of ['/app/fees', '?page=2', '#notes', 'lesson-7', '../up', 'https://ivu.example'])
      expect(buttonHref(ok)).toBe(ok);
  });

  it('refuses every other scheme, scheme-relative links, spaces and control characters', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'vbscript:x',
      'data:text/html,x',
      'http://ivu.example',
      'ftp://ivu.example',
      'mailto:a@ivu.example',
      '//evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '\\evil.example',
      ' /fees',
      '/fees ',
      'java\nscript:alert(1)',
      '/\t/evil.example',
      '',
      null,
      undefined,
    ])
      expect(buttonHref(bad), String(bad)).toBeUndefined();
  });
});
