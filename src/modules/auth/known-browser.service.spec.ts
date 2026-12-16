import { describeBrowser, newBrowserDm } from './known-browser.service';

describe('describeBrowser', () => {
  it.each([
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'Safari on iPhone',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Chrome on Android',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
      'Samsung Internet on Android',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Edge on Windows',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Firefox on Mac',
    ],
    ['curl/8.7.1', null],
  ])('%s', (ua, expected) => {
    expect(describeBrowser(ua)).toBe(expected);
  });

  it('leaves the device out when it can’t tell, and never echoes the user agent', () => {
    expect(newBrowserDm(undefined)).toBe(
      "New sign-in to Bitcoin Deepa on the web. If this wasn't you, contact support in this chat right away.",
    );
    expect(newBrowserDm('<b>Chrome/1</b> Windows')).toContain(
      '(Chrome on Windows)',
    );
    expect(newBrowserDm('<b>Chrome/1</b> Windows')).not.toContain('<b>');
  });
});
