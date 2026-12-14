import { HttpException } from '@nestjs/common';
import { walletJoinErrorOf } from './wallet-join-error';

describe('walletJoinErrorOf', () => {
  const refused = (status: number, body: unknown) =>
    new HttpException(body as Record<string, unknown>, status);

  it.each([
    [409, 'telegram_wallet_busy'],
    [403, 'sender_not_allowed'],
    [409, 'telegram_in_use'],
    [409, 'account_has_telegram'],
    [404, 'account_not_found'],
    [503, 'wallet_unavailable'],
  ])('passes the bot refusal %i %s through', (status, code) => {
    expect(walletJoinErrorOf(refused(status, { code, message: 'x' }))).toBe(
      code,
    );
  });

  it('is unavailable for no answer, an older bot or anything else', () => {
    expect(walletJoinErrorOf(new Error('timeout'))).toBe('unavailable');
    expect(
      walletJoinErrorOf(
        refused(503, { code: 'p2p_unavailable', message: 'x' }),
      ),
    ).toBe('unavailable');
    expect(
      walletJoinErrorOf(refused(404, { code: 'p2p_error', message: 'x' })),
    ).toBe('unavailable');
    expect(walletJoinErrorOf(refused(404, 'Not Found'))).toBe('unavailable');
  });
});
