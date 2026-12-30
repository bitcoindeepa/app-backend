import { accountIdForTelegramId } from '../user/member-id';
import { HttpException } from '@nestjs/common';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import { LOGIN_INIT_TIMEOUT_MS, P2pService } from './p2p.service';
import type { P2pBotClient } from './p2p-bot.client';
import type { RedisService } from '../redis/redis.service';
import type { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import type { UserService } from '../user/user.service';
import type { MemberWalletService } from '../member-wallet/member-wallet.service';
import type { BitcoinPriceService } from '../bitcoin-price/bitcoin-price.service';

/** Login only: the fresh Telegram credential for /api/v1/init */
const credential = { kind: 'initData' as const, value: 'init' };
/** Every other call: our session names the user (X-BDB-User, V2) */
const asUser = { kind: 'user' as const, userId: '42' };

async function errorOf(
  p: Promise<unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    const err = e as HttpException;
    return {
      status: err.getStatus(),
      body: err.getResponse() as Record<string, unknown>,
    };
  }
  throw new Error('expected an error');
}

describe('P2pService', () => {
  const bot = { isConfigured: jest.fn(), request: jest.fn() };
  const redis = { setIfAbsent: jest.fn(), del: jest.fn() };
  const telegramLogger = { logAlert: jest.fn().mockResolvedValue(undefined) };
  const users = {
    getUserByUsername: jest.fn(),
    findTelegramMember: jest.fn().mockResolvedValue(undefined),
  };
  const prices = { getLoggedRateAt: jest.fn() };
  // Every app wallet in these tests is a web wallet we have a row for
  const memberWallets = { isWebWallet: jest.fn().mockResolvedValue(true) };
  const service = new P2pService(
    bot as unknown as P2pBotClient,
    redis as unknown as RedisService,
    telegramLogger as unknown as TelegramLoggerService,
    users as unknown as UserService,
    prices as unknown as BitcoinPriceService,
    memberWallets as unknown as MemberWalletService,
  );
  const send = (extra = {}) =>
    service.send('42', {
      to_telegram_id: 7,
      amount: 100,
      idempotency_key: 'key-12345',
      ...extra,
    });

  beforeEach(() => {
    jest.clearAllMocks();
    bot.isConfigured.mockReturnValue(true);
    redis.setIfAbsent.mockResolvedValue(true);
    prices.getLoggedRateAt.mockResolvedValue(null);
  });

  it('sends exactly the documented fields (memo only when given) as the session user', async () => {
    bot.request.mockResolvedValue({
      status: 202,
      body: { id: 'p2p-a', status: 'awaiting_confirmation' },
    });
    await expect(send()).resolves.toEqual({
      status: 202,
      body: { id: 'p2p-a', status: 'awaiting_confirmation', value_lkr: null },
    });
    expect(bot.request).toHaveBeenCalledWith(
      'POST',
      '/api/v1/p2p/send',
      asUser,
      {
        to_telegram_id: 7,
        amount: 100,
        idempotency_key: 'key-12345',
      },
    );
    await send({ memo: 'lunch' });
    expect(bot.request.mock.calls[1][3]).toMatchObject({ memo: 'lunch' });
  });

  it('clears both wallet summaries after a completed send', async () => {
    bot.request.mockResolvedValue({
      status: 200,
      body: { id: 'p2p-a', status: 'completed' },
    });
    await send();
    expect(redis.del).toHaveBeenCalledWith(
      CacheKeys.transaction.dcaSummary('42'),
    );
    expect(redis.del).toHaveBeenCalledWith(
      CacheKeys.transaction.dcaSummary('7'),
    );
  });

  describe('value_lkr: the value when it was sent, from our rate log', () => {
    const transfer = {
      id: 'p2p-a',
      status: 'completed',
      amount: 21_000,
      // What the bot sends: today's price from its own feed, as a display string
      amount_lkr: '21,000 sats (රු. 6,000.00)',
      created_at: '2026-11-26T13:13:00Z',
    };
    const rate = (btcLkr: number) => ({
      id: '9',
      loggedAt: new Date('2026-11-26T13:12:41Z'),
      btcLkr,
      btcUsd: 90_000,
      usdtLkr: 300,
    });

    it("prices the transfer at the logged rate nearest its created_at and drops the bot's amount_lkr", async () => {
      bot.request.mockResolvedValue({ status: 200, body: transfer });
      prices.getLoggedRateAt.mockResolvedValue(rate(27_000_000));
      const { body } = await service.transfer('42', 'p2p-a');
      expect(prices.getLoggedRateAt).toHaveBeenCalledWith(
        new Date('2026-11-26T13:13:00Z'),
      );
      // 21,000 sats × 27,000,000 LKR/BTC = 5,670.00
      expect(body.value_lkr).toBe(5670);
      expect(body).not.toHaveProperty('amount_lkr');
      expect(body).toMatchObject({ id: 'p2p-a', amount: 21_000 });
    });

    it('1 sat keeps its cents (rounded half up)', async () => {
      bot.request.mockResolvedValue({
        status: 200,
        body: { ...transfer, amount: 1 },
      });
      prices.getLoggedRateAt.mockResolvedValue(rate(21_345_678.9));
      const { body } = await service.transfer('42', 'p2p-a');
      expect(body.value_lkr).toBe(0.21);
    });

    it('also on the send response', async () => {
      bot.request.mockResolvedValue({ status: 200, body: transfer });
      prices.getLoggedRateAt.mockResolvedValue(rate(27_000_000));
      const { body } = await send();
      expect(body.value_lkr).toBe(5670);
    });

    it('null when no logged rate is close enough, or the bot sent no time', async () => {
      bot.request.mockResolvedValue({ status: 200, body: transfer });
      const { body } = await service.transfer('42', 'p2p-a');
      expect(body.value_lkr).toBeNull();

      prices.getLoggedRateAt.mockClear();
      bot.request.mockResolvedValue({
        status: 200,
        body: { ...transfer, created_at: undefined },
      });
      const { body: noTime } = await service.transfer('42', 'p2p-a');
      expect(noTime.value_lkr).toBeNull();
      expect(prices.getLoggedRateAt).not.toHaveBeenCalled();
    });
  });

  describe('resolveRecipient (our usernames, from the DB)', () => {
    it('finds a member by @username without calling the bot', async () => {
      users.getUserByUsername.mockResolvedValue({
        id: '7',
        first_name: 'Telegram',
        last_name: 'Name',
        kyc_full_name: 'Nimal Silva Fernando',
        avatar_seed: 'abc',
      });
      const result = await service.resolveRecipient('42', { to: ' @Nimal ' });
      expect(users.getUserByUsername).toHaveBeenCalledWith('nimal');
      expect(bot.request).not.toHaveBeenCalled();
      expect(result).toEqual({
        status: 200,
        body: {
          telegram_id: 7,
          account_id: accountIdForTelegramId('7'),
          username: 'nimal',
          name: 'Nimal S.',
          avatar_seed: 'abc',
        },
      });
    });

    it('404 when no one has it, 400 for a bad name or yourself', async () => {
      users.getUserByUsername.mockResolvedValue(undefined);
      expect(
        await errorOf(service.resolveRecipient('42', { to: 'nobody' })),
      ).toMatchObject({ status: 404, body: { code: 'recipient_not_found' } });
      expect(
        await errorOf(service.resolveRecipient('42', { to: '1bad' })),
      ).toMatchObject({ status: 400, body: { code: 'invalid_username' } });
      users.getUserByUsername.mockResolvedValue({ id: '42' });
      expect(
        await errorOf(service.resolveRecipient('42', { to: 'me_me' })),
      ).toMatchObject({ status: 400, body: { code: 'cannot_send_to_self' } });
    });

    it('404 for a member without Telegram (sends name recipients by Telegram ID)', async () => {
      users.getUserByUsername.mockResolvedValue({
        id: '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f',
        first_name: 'App',
      });
      expect(
        await errorOf(service.resolveRecipient('42', { to: 'app_only' })),
      ).toMatchObject({ status: 404, body: { code: 'recipient_not_found' } });
    });
  });

  it("passes the bot's own 4xx through (user-facing message)", async () => {
    bot.request.mockResolvedValue({
      status: 404,
      body: {
        code: 'recipient_not_found',
        message: 'No Bitcoin Deepa user found.',
      },
    });
    expect(await errorOf(send())).toEqual({
      status: 404,
      body: {
        code: 'recipient_not_found',
        message: 'No Bitcoin Deepa user found.',
      },
    });
  });

  it.each([
    [
      'a bad service signature',
      401,
      { code: 'bad_service_signature', message: 'x' },
    ],
    ['the P2P IP allowlist', 403, { code: 'forbidden', message: 'x' }],
    ['the global IP allowlist (plain text)', 403, 'Access denied'],
  ])(
    'maps %s to 502 p2p_unavailable and alerts (hourly)',
    async (_, status, body) => {
      bot.request.mockResolvedValue({ status, body });
      expect(await errorOf(send())).toMatchObject({
        status: 502,
        body: { code: 'p2p_unavailable' },
      });
      expect(telegramLogger.logAlert).toHaveBeenCalledWith(
        'P2P',
        expect.stringContaining('P2P sends are failing'),
      );
      redis.setIfAbsent.mockResolvedValue(false);
      await errorOf(send());
      expect(telegramLogger.logAlert).toHaveBeenCalledTimes(1);
    },
  );

  it('a user the bot has not linked (403 login_required) becomes our 403 relogin_required (not a sign-out 401)', async () => {
    bot.request.mockResolvedValue({
      status: 403,
      body: { code: 'login_required', message: 'Log in first.' },
    });
    expect(await errorOf(send())).toMatchObject({
      status: 403,
      body: { code: 'relogin_required' },
    });
    expect(telegramLogger.logAlert).not.toHaveBeenCalled();
  });

  describe('the bot has no wallet for the member (403 sender_not_found)', () => {
    const noWallet = {
      status: 403,
      body: { code: 'sender_not_found', message: 'No wallet.' },
    };
    const appMember = '0b6f2a9e-4c1d-4e8a-9f3b-2d7c5e1a8b40';
    const sendAsApp = () =>
      service.send(appMember, {
        to_telegram_id: 7,
        amount: 100,
        idempotency_key: 'key-12345',
      });

    it('a Telegram member logs in again (403 relogin_required), nothing retried', async () => {
      bot.request.mockResolvedValue(noWallet);
      expect(await errorOf(send())).toMatchObject({
        status: 403,
        body: { code: 'relogin_required' },
      });
      expect(bot.request).toHaveBeenCalledTimes(1);
      expect(telegramLogger.logAlert).not.toHaveBeenCalled();
    });

    it('a member without Telegram gets the wallet made, then the call goes once more with the same body', async () => {
      bot.request
        .mockResolvedValueOnce(noWallet)
        .mockResolvedValueOnce({ status: 201, body: { created: true } })
        .mockResolvedValueOnce({
          status: 200,
          body: { id: 'p2p-1', status: 'completed', amount: 100 },
        });
      const res = await sendAsApp();
      expect(res.body).toMatchObject({ id: 'p2p-1', status: 'completed' });
      const calls = bot.request.mock.calls;
      expect(calls.map((c) => c[1])).toEqual([
        '/api/v1/p2p/send',
        '/api/v1/wallet',
        '/api/v1/p2p/send',
      ]);
      expect(calls[2][2]).toEqual({ kind: 'user', userId: appMember });
      expect(calls[2][3]).toEqual(calls[0][3]);
    });

    it("when the wallet still can't be found after making it, 403 relogin_required (no loop)", async () => {
      bot.request
        .mockResolvedValueOnce(noWallet)
        .mockResolvedValueOnce({ status: 200, body: { created: false } })
        .mockResolvedValueOnce(noWallet);
      expect(await errorOf(sendAsApp())).toMatchObject({
        status: 403,
        body: { code: 'relogin_required' },
      });
      expect(bot.request).toHaveBeenCalledTimes(3);
    });

    it("when the bot won't make it (app wallets off, rate limited), 503 wallet_unavailable and nothing retried", async () => {
      bot.request.mockResolvedValueOnce(noWallet).mockResolvedValueOnce({
        status: 404,
        body: { code: 'not_found', message: 'Not found' },
      });
      expect(await errorOf(sendAsApp())).toMatchObject({
        status: 503,
        body: { code: 'wallet_unavailable' },
      });
      expect(bot.request).toHaveBeenCalledTimes(2);
    });
  });

  it('a 401 on an X-BDB-User call is our bug: 502 p2p_unavailable + alert', async () => {
    bot.request.mockResolvedValue({
      status: 401,
      body: { code: 'unauthorized', message: 'x' },
    });
    expect(await errorOf(send())).toMatchObject({
      status: 502,
      body: { code: 'p2p_unavailable' },
    });
    expect(telegramLogger.logAlert).toHaveBeenCalled();
  });

  it('init: the bot refusing the Telegram credential (401) is 403 credential_rejected', async () => {
    bot.request.mockResolvedValue({
      status: 401,
      body: { code: 'unauthorized', message: 'Log in again.' },
    });
    expect(await errorOf(service.init('42', credential, {}))).toEqual({
      status: 403,
      body: { code: 'credential_rejected', message: 'Log in again.' },
    });
    expect(telegramLogger.logAlert).not.toHaveBeenCalled();
  });

  it('a send with no answer or a 5xx is outcome_unknown (502)', async () => {
    bot.request.mockRejectedValue(new Error('timeout'));
    expect(await errorOf(send())).toMatchObject({
      status: 502,
      body: { code: 'outcome_unknown' },
    });
    bot.request.mockResolvedValue({
      status: 500,
      body: { code: 'internal_error', message: 'x' },
    });
    expect(await errorOf(send())).toMatchObject({
      status: 502,
      body: { code: 'outcome_unknown' },
    });
  });

  it("a read's 5xx is 503, keeping /me's balance_unavailable message", async () => {
    bot.request.mockResolvedValue({
      status: 503,
      body: {
        code: 'balance_unavailable',
        message: 'Could not load your balance. Try again.',
      },
    });
    expect(await errorOf(service.me('42'))).toEqual({
      status: 503,
      body: {
        code: 'balance_unavailable',
        message: 'Could not load your balance. Try again.',
      },
    });
    bot.request.mockRejectedValue(new Error('ECONNRESET'));
    expect(await errorOf(service.transfer('42', 'p2p-ab'))).toMatchObject({
      status: 503,
      body: { code: 'p2p_unavailable' },
    });
  });

  it('/me, transfers and collect approve name the session user, never a Telegram credential', async () => {
    bot.request.mockResolvedValue({ status: 200, body: { balance: 5 } });
    await expect(service.me('42')).resolves.toEqual({
      status: 200,
      body: { balance: 5 },
    });
    await service.transfer('42', 'p2p-ab');
    await service.approveCollect('42', 'col-1');
    expect(
      (bot.request.mock.calls as unknown[][]).map((c) => [c[1], c[2]]),
    ).toEqual([
      ['/api/v1/p2p/me', asUser],
      ['/api/v1/p2p/transfers/p2p-ab', asUser],
      ['/api/v1/p2p/collect/col-1/approve', asUser],
    ]);
  });

  it('init forwards the login credential and only referral_code to /api/v1/init', async () => {
    bot.request.mockResolvedValue({
      status: 201,
      body: { telegram_id: 42, created: true, can_message: false },
    });
    await expect(
      service.init('42', credential, { referral_code: 'PROMO2024' }),
    ).resolves.toEqual({
      status: 201,
      body: { telegram_id: 42, created: true, can_message: false },
    });
    expect(bot.request).toHaveBeenCalledWith(
      'POST',
      '/api/v1/init',
      credential,
      { referral_code: 'PROMO2024' },
      LOGIN_INIT_TIMEOUT_MS,
    );
    expect(redis.del).toHaveBeenCalledWith(
      CacheKeys.transaction.dcaSummary('42'),
    );
  });

  it('init for an existing wallet sends {} and keeps the cache', async () => {
    bot.request.mockResolvedValue({
      status: 200,
      body: { telegram_id: 42, created: false },
    });
    await expect(service.init('42', credential, {})).resolves.toMatchObject({
      status: 200,
    });
    expect(bot.request.mock.calls[0][3]).toEqual({});
    expect(redis.del).not.toHaveBeenCalled();
  });

  it("init passes the bot's refusals through (sender_not_allowed, wallet_unavailable)", async () => {
    bot.request.mockResolvedValue({
      status: 403,
      body: { code: 'sender_not_allowed', message: 'Not allowed.' },
    });
    expect(await errorOf(service.init('42', credential, {}))).toEqual({
      status: 403,
      body: { code: 'sender_not_allowed', message: 'Not allowed.' },
    });
    bot.request.mockResolvedValue({
      status: 503,
      body: { code: 'wallet_unavailable', message: 'Retry.' },
    });
    expect(await errorOf(service.init('42', credential, {}))).toEqual({
      status: 503,
      body: { code: 'wallet_unavailable', message: 'Retry.' },
    });
  });

  describe('receiving: invoices into the request wallet', () => {
    const hash = 'ab'.repeat(32);

    it('asks the bot for an invoice with only amount and a trimmed memo, as that wallet', async () => {
      bot.request.mockResolvedValue({
        status: 200,
        body: { payment_hash: hash, invoice: 'lnbc1', amount: 2100 },
      });
      await expect(
        service.createReceiveInvoice('wallet-7', {
          amount: 2100,
          memo: ' tea ',
        }),
      ).resolves.toEqual({
        status: 200,
        body: { payment_hash: hash, invoice: 'lnbc1', amount: 2100 },
      });
      expect(bot.request).toHaveBeenCalledWith(
        'POST',
        '/api/v1/p2p/invoice/create',
        { kind: 'user', userId: 'wallet-7' },
        { amount: 2100, memo: 'tea' },
      );
      bot.request.mockClear();
      await service.createReceiveInvoice('wallet-7', { amount: 5, memo: '  ' });
      expect(bot.request.mock.calls[0][3]).toEqual({ amount: 5 });
    });

    it('a bot without the route (plain 404) is 503 receive_unavailable', async () => {
      bot.request.mockResolvedValue({
        status: 404,
        body: '404 page not found',
      });
      expect(
        await errorOf(service.createReceiveInvoice('42', { amount: 5 })),
      ).toEqual({
        status: 503,
        body: expect.objectContaining({ code: 'receive_unavailable' }),
      });
    });

    it('no answer from the bot talks about receiving, not sending (same code)', async () => {
      bot.request.mockRejectedValue(new Error('timeout'));
      const create = await errorOf(
        service.createReceiveInvoice('42', { amount: 5 }),
      );
      const status = await errorOf(service.receiveStatus('42', '42', hash));
      for (const e of [create, status]) {
        expect(e.status).toBe(503);
        expect(e.body).toEqual({
          code: 'p2p_unavailable',
          message: 'Receiving is not available right now. Try again later.',
        });
      }
    });

    it("the bot's own refusals pass through (amount_too_large, not_found)", async () => {
      bot.request.mockResolvedValue({
        status: 400,
        body: { code: 'amount_too_large', message: 'Too much.' },
      });
      expect(
        await errorOf(service.createReceiveInvoice('42', { amount: 10 ** 9 })),
      ).toEqual({
        status: 400,
        body: { code: 'amount_too_large', message: 'Too much.' },
      });
      bot.request.mockResolvedValue({
        status: 404,
        body: { code: 'not_found', message: 'Invoice not found.' },
      });
      expect(await errorOf(service.receiveStatus('42', '42', hash))).toEqual({
        status: 404,
        body: { code: 'not_found', message: 'Invoice not found.' },
      });
    });

    it('status asks for the lower-case hash; paid clears both wallet summaries', async () => {
      bot.request.mockResolvedValue({
        status: 200,
        body: { payment_hash: hash, status: 'pending', amount: 5 },
      });
      await service.receiveStatus('42', 'wallet-7', hash.toUpperCase());
      expect(bot.request).toHaveBeenCalledWith(
        'GET',
        `/api/v1/p2p/invoice/${hash}`,
        { kind: 'user', userId: 'wallet-7' },
        undefined,
      );
      expect(redis.del).not.toHaveBeenCalled();

      bot.request.mockResolvedValue({
        status: 200,
        body: { payment_hash: hash, status: 'paid', amount: 5 },
      });
      await service.receiveStatus('42', 'wallet-7', hash);
      expect(redis.del).toHaveBeenCalledWith(
        CacheKeys.transaction.dcaSummary('42'),
      );
      expect(redis.del).toHaveBeenCalledWith(
        CacheKeys.transaction.dcaSummary('42', 'wallet-7'),
      );
    });
  });

  it('503 when the bot key or bot URL is missing', async () => {
    bot.isConfigured.mockReturnValue(false);
    expect(await errorOf(send())).toMatchObject({
      status: 503,
      body: { code: 'p2p_unavailable' },
    });
    expect(bot.request).not.toHaveBeenCalled();
  });
});
