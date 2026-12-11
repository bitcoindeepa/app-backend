import { accountIdForTelegramId } from './member-id';
import {
  executeBlockedReason,
  probeBotAcceptsAccountIds,
} from './rekey-bot-probe';

type Answer = { status: number; body: unknown } | Error;

function client(answers: Answer[], configured = true) {
  const request = jest.fn(() => {
    const next = answers.shift();
    if (!next) throw new Error('no more answers');
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  return { request, isConfigured: () => configured };
}

const A = accountIdForTelegramId('111');

describe('probeBotAcceptsAccountIds', () => {
  it('accepts when a new bot answers /p2p/me for the account ID', async () => {
    const c = client([
      { status: 200, body: { account_id: A, telegram_id: 111, balance: 5 } },
    ]);
    const probe = await probeBotAcceptsAccountIds(c as never, ['111', '222']);
    expect(probe.outcome).toBe('accepts');
    expect(c.request).toHaveBeenCalledTimes(1);
    expect(c.request).toHaveBeenCalledWith('GET', '/api/v1/p2p/me', {
      kind: 'user',
      userId: A,
    });
    expect(executeBlockedReason(probe, { botAcceptsAccountIds: false })).toBe(
      null,
    );
  });

  it('refuses when an old bot wants a numeric X-BDB-User, even with the flag', async () => {
    const c = client([
      {
        status: 401,
        body: {
          code: 'unauthorized',
          message: 'X-BDB-User must be a numeric Telegram user ID.',
        },
      },
    ]);
    const probe = await probeBotAcceptsAccountIds(c as never, ['111']);
    expect(probe.outcome).toBe('refuses');
    expect(
      executeBlockedReason(probe, { botAcceptsAccountIds: true }),
    ).toContain("doesn't accept account IDs");
  });

  it('tries the next member when one has no wallet', async () => {
    const c = client([
      { status: 403, body: { code: 'sender_not_found' } },
      { status: 403, body: { code: 'sender_not_allowed' } },
    ]);
    const probe = await probeBotAcceptsAccountIds(c as never, ['111', '222']);
    expect(probe.outcome).toBe('accepts');
    expect(c.request).toHaveBeenNthCalledWith(2, 'GET', '/api/v1/p2p/me', {
      kind: 'user',
      userId: accountIdForTelegramId('222'),
    });
  });

  it.each<[string, Answer[], boolean]>([
    ['not configured', [], false],
    ['no answer', [new Error('timeout')], true],
    ['IP allowlist', [{ status: 403, body: { code: 'forbidden' } }], true],
    [
      'bad signature',
      [{ status: 401, body: { code: 'bad_service_signature' } }],
      true,
    ],
    [
      'no wallet found',
      [{ status: 403, body: { code: 'sender_not_found' } }],
      true,
    ],
    ['another account', [{ status: 200, body: { account_id: 'x' } }], true],
  ])('is unknown (%s): blocked unless the flag', async (_, answers, ok) => {
    const probe = await probeBotAcceptsAccountIds(
      client(answers, ok) as never,
      ['111'],
    );
    expect(probe.outcome).toBe('unknown');
    expect(
      executeBlockedReason(probe, { botAcceptsAccountIds: false }),
    ).toContain('--bot-accepts-account-ids');
    expect(executeBlockedReason(probe, { botAcceptsAccountIds: true })).toBe(
      null,
    );
  });

  it('asks about at most 5 members', async () => {
    const c = client(
      Array.from({ length: 10 }, () => ({
        status: 403,
        body: { code: 'sender_not_found' },
      })),
    );
    const ids = Array.from({ length: 10 }, (_, i) => String(100 + i));
    const probe = await probeBotAcceptsAccountIds(c as never, ids);
    expect(probe.outcome).toBe('unknown');
    expect(c.request).toHaveBeenCalledTimes(5);
  });
});
