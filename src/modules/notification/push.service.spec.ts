import { isGone, isPushServiceUrl, refusalReason } from './push.service';

describe('isPushServiceUrl', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/QGuQ',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://android.googleapis.com/gcm/send/abc',
  ])('accepts the browser push service %s', (url) => {
    expect(isPushServiceUrl(url)).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://user:pw@fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com.evil.example/x',
    'https://evilfcm.googleapis.com.example/x',
    'https://localhost/x',
    'https://169.254.169.254/latest/meta-data',
    'https://api.bitcoindeepa.com/admin',
    'not a url',
  ])('refuses %s', (url) => {
    expect(isPushServiceUrl(url)).toBe(false);
  });
});

describe('refusals', () => {
  it("reads Apple's JSON reason, else the text", () => {
    expect(refusalReason('{"reason":"BadJwtToken"}')).toBe('BadJwtToken');
    expect(
      refusalReason('push subscription has unsubscribed or expired.\n'),
    ).toBe('push subscription has unsubscribed or expired.');
    expect(refusalReason('')).toBeNull();
    expect(refusalReason('x'.repeat(5000))).toHaveLength(1000);
  });

  it('ends a subscription the browser dropped', () => {
    expect(isGone(404, null)).toBe(true);
    expect(isGone(410, 'Gone')).toBe(true);
    expect(isGone(403, null)).toBe(true);
    expect(isGone(403, 'the key does not match the subscription')).toBe(true);
  });

  it('keeps it when the 403 blames our own VAPID token', () => {
    expect(isGone(403, 'BadJwtToken')).toBe(false);
    expect(isGone(403, 'ExpiredJwtToken')).toBe(false);
    expect(isGone(403, 'InvalidProviderToken')).toBe(false);
  });

  it('keeps it on anything else', () => {
    expect(isGone(400, null)).toBe(false);
    expect(isGone(401, null)).toBe(false);
    expect(isGone(500, null)).toBe(false);
  });
});
