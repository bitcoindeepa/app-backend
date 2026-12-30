import { safeReturnTo } from './login-redirect';
import { trustProxySetting } from '../../app.setup';

describe('safeReturnTo', () => {
  it.each([
    '/',
    '/wallet',
    '/wallet?tab=send#x',
    '/a/b',
    '/wallet?q=a%20b',
    '/wallet?new_members=1',
  ])('keeps %s', (path) => {
    expect(safeReturnTo(path)).toBe(path);
  });

  it.each([
    ['/wallet?new_member=1', '/wallet'],
    ['/wallet?tab=send&new_member=1#x', '/wallet?tab=send#x'],
    ['/wallet?new_member=1&new_member=2', '/wallet'],
    ['/.//evil.example?new_member=1', '/'],
  ])('drops the new-member marker: %s', (path, clean) => {
    expect(safeReturnTo(path)).toBe(clean);
  });

  it.each([
    '//evil.example',
    '/\\evil.example',
    'https://evil.example',
    'wallet',
    '/a\nb',
    '',
    undefined,
    ['/x'],
    '/' + 'a'.repeat(600),
  ])('sends %p back to /', (value) => {
    expect(safeReturnTo(value)).toBe('/');
  });
});

describe('trustProxySetting', () => {
  it('is a hop count or a list of proxies; unset trusts none', () => {
    expect(trustProxySetting(undefined)).toBeUndefined();
    expect(trustProxySetting(' ')).toBeUndefined();
    expect(trustProxySetting('2')).toBe(2);
    expect(trustProxySetting('10.0.0.0/8, 1.2.3.4')).toEqual([
      '10.0.0.0/8',
      '1.2.3.4',
    ]);
  });
});
