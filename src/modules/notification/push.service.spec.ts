import { isPushServiceUrl } from './push.service';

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
