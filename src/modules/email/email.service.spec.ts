import type { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';

const message = {
  to: 'a@example.com',
  subject: 'Hi',
  html: '<p>Hi</p>',
  text: 'Hi',
  idempotencyKey: 'k1',
};

const service = (env: Record<string, string | undefined>) =>
  new EmailService({
    get: (key: string) => env[key],
  } as unknown as ConfigService);

describe('EmailService', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('sends nothing without RESEND_API_KEY and EMAIL_FROM', async () => {
    await expect(
      service({ RESEND_API_KEY: 're_x' }).send(message),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prints the text (with its links) only in development, at debug', async () => {
    const { Logger } = await import('@nestjs/common');
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const secret = { ...message, text: 'https://x/reset?token=live' };
    try {
      for (const NODE_ENV of ['production', 'staging', 'test', undefined]) {
        await service({ NODE_ENV }).send(secret);
      }
      expect(debug).not.toHaveBeenCalled();
      await service({ NODE_ENV: 'development' }).send(secret);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('token=live'));
      for (const spy of [log, warn]) {
        for (const call of spy.mock.calls) {
          expect(String(call[0])).not.toContain('token=live');
        }
      }
    } finally {
      debug.mockRestore();
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('posts to Resend with the key and idempotency key', async () => {
    fetchMock.mockResolvedValue(new Response('{"id":"e1"}', { status: 200 }));
    const sent = await service({
      RESEND_API_KEY: 're_x',
      EMAIL_FROM: 'BD <a@bd.com>',
    }).send(message);
    expect(sent).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer re_x',
      'Idempotency-Key': 'k1',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'BD <a@bd.com>',
      to: ['a@example.com'],
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
    });
  });

  it('throws when Resend refuses', async () => {
    fetchMock.mockResolvedValue(new Response('bad from', { status: 422 }));
    await expect(
      service({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'a@bd.com' }).send(message),
    ).rejects.toThrow('422');
  });
});
