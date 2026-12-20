import { safeHref } from './safeHref';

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
