import axios, { AxiosError, AxiosRequestConfig } from 'axios';
import { createHash, generateKeyPairSync, verify } from 'crypto';
import { BitcoinDeepaService } from './bitcoindeepa.service';

const request = jest.spyOn(axios, 'request');

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

/** The config of the n-th axios.request call */
const call = (n = 0) => request.mock.calls[n][0] as AxiosRequestConfig;
const headersOf = (config: AxiosRequestConfig) =>
  config.headers as Record<string, string>;

/**
 * Rebuild the signing string from what was sent and verify it with the public
 * key. With `collectPayer`: the collect-create string, which adds the payer.
 */
function verifySigned(
  config: AxiosRequestConfig,
  collectPayer?: string,
): boolean {
  const h = headersOf(config);
  const url = new URL(config.url!);
  const raw = (config.data as string | undefined) ?? '';
  const message = [
    collectPayer ? 'BDB-COLLECT-ED25519-V1' : 'BDB-SEND-ED25519-V1',
    config.method,
    url.pathname,
    url.search.replace(/^\?/, ''),
    h['X-Timestamp'],
    h['X-Nonce'],
    ...(collectPayer ? [collectPayer] : []),
    createHash('sha256').update(raw).digest('hex'),
  ].join('\n');
  return verify(
    null,
    Buffer.from(message),
    publicKey,
    Buffer.from(h['X-Signature'], 'base64'),
  );
}

/** A real AxiosError, as axios rejects with on a non-2xx response */
const apiError = (status: number, error: string) =>
  Object.assign(new AxiosError('Request failed'), {
    response: { status, data: { success: false, error } },
  });

/** A member who joined without Telegram: user.id is their (v4) account ID */
const APP_MEMBER = '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f';

describe('BitcoinDeepaService', () => {
  let service: BitcoinDeepaService;

  beforeEach(() => {
    process.env.BITCOINDEEPA_API_URL = 'https://bd.test';
    process.env.BITCOINDEEPA_WALLET_ID = 'BiccoindeepaDSATest';
    process.env.BITCOINDEEPA_PRIVATE_KEY_PEM = PEM;
    delete process.env.BITCOINDEEPA_COLLECT_MOCK;
    service = new BitcoinDeepaService();
    request.mockReset();
  });
  afterAll(() => request.mockRestore());

  describe('Ed25519 signing', () => {
    it('signs method, path, query, timestamp, nonce and the exact body bytes', async () => {
      request.mockResolvedValue({ status: 200, data: { success: true } });
      await service.transferFunds(1000, '42', 'memo');

      const config = call();
      expect(config.method).toBe('POST');
      expect(config.url).toBe('https://bd.test/api/v1/send');
      expect(JSON.parse(config.data as string)).toEqual({
        amount: 1000,
        to: '42',
        memo: 'memo',
      });
      const h = headersOf(config);
      expect(h['X-Wallet-ID']).toBe('BiccoindeepaDSATest');
      expect(h['X-Timestamp']).toMatch(/^\d{10}$/);
      expect(h['X-Nonce']).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
      expect(h['X-HMAC-Signature']).toBeUndefined();
      expect(verifySigned(config)).toBe(true);
      // axios must send the signed string as-is, not re-serialize it
      expect(config.transformRequest).toBeDefined();
    });

    it('signs a GET with an empty body hash', async () => {
      request.mockResolvedValue({
        status: 200,
        data: { id: 'pending-1', status: 'pending' },
      });
      await service.getSendStatus('pending-1');
      const config = call();
      expect(config.method).toBe('GET');
      expect(config.url).toBe('https://bd.test/api/v1/send/status/pending-1');
      expect(config.data).toBeUndefined();
      expect(verifySigned(config)).toBe(true);
    });

    it('uses a new nonce on every call, retries included', async () => {
      request.mockResolvedValue({ status: 200, data: { success: true } });
      await service.transferFunds(1, '42', 'same-memo');
      await service.transferFunds(1, '42', 'same-memo');
      expect(headersOf(call(0))['X-Nonce']).not.toBe(
        headersOf(call(1))['X-Nonce'],
      );
    });

    it('gives /send the long timeout and other calls the short one', async () => {
      request.mockResolvedValue({ status: 200, data: { success: true } });
      await service.transferFunds(1, '42', 'm');
      await service.getUserBalance('42');
      expect(call(0).timeout).toBe(95000);
      expect(call(1).timeout).toBe(10000);
    });

    it('accepts a one-line PEM with literal \\n', () => {
      process.env.BITCOINDEEPA_PRIVATE_KEY_PEM = PEM.replace(/\n/g, '\\n');
      expect(new BitcoinDeepaService().isConfigured()).toBe(true);
    });

    it.each([
      ['no URL', 'BITCOINDEEPA_API_URL', ''],
      ['no wallet id', 'BITCOINDEEPA_WALLET_ID', ''],
      ['no key', 'BITCOINDEEPA_PRIVATE_KEY_PEM', ''],
      ['an unparseable key', 'BITCOINDEEPA_PRIVATE_KEY_PEM', 'not a pem'],
    ])('is not configured with %s', (_, name, value) => {
      process.env[name] = value;
      expect(new BitcoinDeepaService().isConfigured()).toBe(false);
    });

    it('rejects a non-Ed25519 key', () => {
      const { privateKey: rsa } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      process.env.BITCOINDEEPA_PRIVATE_KEY_PEM = rsa
        .export({ type: 'pkcs8', format: 'pem' })
        .toString();
      expect(new BitcoinDeepaService().isConfigured()).toBe(false);
    });
  });

  describe('transferFunds results', () => {
    it('sends the amount as a JSON number even when given the bigint string', async () => {
      request.mockResolvedValue({ status: 200, data: { success: true } });
      // settlement passes satoshis_purchased straight from pg (a string)
      await service.transferFunds('600', '42', 'm');
      const body = JSON.parse(call(0).data as string) as { amount: unknown };
      expect(body.amount).toBe(600);
    });

    it('returns the API response on success', async () => {
      request.mockResolvedValue({
        status: 200,
        data: { success: true, transaction_id: 't1' },
      });
      await expect(service.transferFunds(1, '42', 'm')).resolves.toEqual({
        success: true,
        transaction_id: 't1',
      });
    });

    it('reads the approval id from a 202 awaiting_approval', async () => {
      request.mockResolvedValue({
        status: 202,
        data: {
          success: true,
          status: 'awaiting_approval',
          message:
            'Amount above the approval threshold. Transaction ID: pending-abc_123',
        },
      });
      await expect(
        service.transferFunds(150000, '42', 'm'),
      ).resolves.toMatchObject({
        success: false,
        awaiting_approval_id: 'pending-abc_123',
      });
    });

    it.each([
      ['a structured id field', { id: 'pending-9' }, 'pending-9'],
      ['a transaction_id field', { transaction_id: 'pending-8' }, 'pending-8'],
      [
        'trailing punctuation in the message',
        { message: 'Waiting for approval. Transaction ID: pending-abc.' },
        'pending-abc',
      ],
    ])('takes the approval id from %s', async (_, body, id) => {
      request.mockResolvedValue({
        status: 202,
        data: { status: 'awaiting_approval', ...body },
      });
      await expect(
        service.transferFunds(150000, '42', 'm'),
      ).resolves.toMatchObject({ awaiting_approval_id: id });
    });

    it('treats any other 202 (e.g. an invoice still routing) as an unknown outcome', async () => {
      request.mockResolvedValue({
        status: 202,
        data: { status: 'pending', payment_hash: 'h' },
      });
      await expect(service.transferFunds(1, '42', 'm')).resolves.toMatchObject({
        success: false,
        outcome_unknown: true,
        failure: 'UNKNOWN',
      });
    });

    it('flags a timeout (no response) as an unknown outcome', async () => {
      request.mockRejectedValue(new Error('timeout of 95000ms exceeded'));
      await expect(service.transferFunds(1, '42', 'm')).resolves.toMatchObject({
        success: false,
        outcome_unknown: true,
        failure: 'UNKNOWN',
      });
    });

    it.each([500, 502, 503, 504])(
      'flags a %i as an unknown outcome',
      async (status) => {
        request.mockRejectedValue(apiError(status, 'Server error'));
        await expect(
          service.transferFunds(1, '42', 'm'),
        ).resolves.toMatchObject({
          outcome_unknown: true,
          failure: 'UNKNOWN',
        });
      },
    );

    it('treats an "already completed" memo as done', async () => {
      request.mockRejectedValue(apiError(400, 'Memo already completed'));
      await expect(service.transferFunds(1, '42', 'm')).resolves.toMatchObject({
        success: false,
        already_completed: true,
      });
    });

    it('classifies a low DCA-wallet balance', async () => {
      request.mockRejectedValue(apiError(400, 'Insufficient balance'));
      const result = await service.transferFunds(1, '42', 'm');
      expect(result).toMatchObject({
        success: false,
        message: 'Insufficient balance',
        failure: 'LOW_BALANCE',
      });
      expect(result.outcome_unknown).toBeUndefined();
    });

    it.each([
      [
        'Could not deliver the approval request via Telegram. Nothing was sent; please retry.',
        'APPROVAL_DELIVERY',
      ],
      [
        "Transaction with memo 'One-time BTC purchase (Ref: P1)' is already processing",
        'BUSY',
      ],
      ['Amount cannot exceed 300,000 sats (Rs. 60,000)', 'OVER_LIMIT'],
      ['Memo cannot exceed 280 characters', 'REJECTED'],
      ['Daily total cannot exceed 1,000,000 sats', 'REJECTED'],
      ["Recipient '42' not found or has no wallet", 'NO_WALLET'],
      [
        'Insufficient balance: 10 sats available, 20 sats required',
        'LOW_BALANCE',
      ],
      ['Amount must be greater than 1 sat', 'REJECTED'],
      ['Recipient not found', 'REJECTED'],
    ])('classifies the bot refusal "%s" as %s', async (message, failure) => {
      request.mockRejectedValue(apiError(400, message));
      await expect(service.transferFunds(1, '42', 'm')).resolves.toMatchObject({
        success: false,
        message,
        failure,
      });
    });

    it('classifies a 200 with success:false like a 400', async () => {
      request.mockResolvedValue({
        status: 200,
        data: { success: false, message: 'Not enough balance' },
      });
      await expect(service.transferFunds(1, '42', 'm')).resolves.toMatchObject({
        success: false,
        failure: 'LOW_BALANCE',
      });
    });

    it.each([401, 403])(
      'never reads a %i as a duplicate memo, whatever its message says',
      async (status) => {
        request.mockRejectedValue(apiError(status, 'Nonce already exists'));
        const result = await service.transferFunds(1, '42', 'm');
        expect(result).toMatchObject({ failure: 'AUTH' });
        expect(result.already_completed).toBeUndefined();
      },
    );

    it.each([401, 403])(
      'classifies a %i as an auth problem',
      async (status) => {
        request.mockRejectedValue(apiError(status, 'Invalid signature'));
        await expect(
          service.transferFunds(1, '42', 'm'),
        ).resolves.toMatchObject({
          failure: 'AUTH',
        });
      },
    );
  });

  describe('getMembersWithWallet', () => {
    it('signs a GET of the analytics stats with the analytics line and key id', async () => {
      request.mockResolvedValueOnce({
        data: { users: { total: 9999, with_wallet: 1234 } },
      });
      await expect(service.getMembersWithWallet()).resolves.toBe(1234);
      const config = call();
      const h = headersOf(config);
      const url = new URL(config.url!);
      expect(config.method).toBe('GET');
      expect(url.pathname).toBe('/api/v1/analytics/stats');
      expect(h['X-Key-ID']).toBe('bitcoindeepa-app');
      expect(h['X-Wallet-ID']).toBeUndefined();
      const message = [
        'BDB-ANALYTICS-ED25519-V1',
        'GET',
        url.pathname,
        url.search.replace(/^\?/, ''),
        h['X-Timestamp'],
        h['X-Nonce'],
        createHash('sha256').update('').digest('hex'),
      ].join('\n');
      expect(
        verify(
          null,
          Buffer.from(message),
          publicKey,
          Buffer.from(h['X-Signature'], 'base64'),
        ),
      ).toBe(true);
    });

    it('uses BITCOINDEEPA_ANALYTICS_KEY_ID when set', async () => {
      process.env.BITCOINDEEPA_ANALYTICS_KEY_ID = 'other-id';
      try {
        service = new BitcoinDeepaService();
        request.mockResolvedValueOnce({ data: { users: { with_wallet: 1 } } });
        await service.getMembersWithWallet();
        expect(headersOf(call())['X-Key-ID']).toBe('other-id');
      } finally {
        delete process.env.BITCOINDEEPA_ANALYTICS_KEY_ID;
      }
    });

    it('throws on an answer without a count, or no answer', async () => {
      request.mockResolvedValueOnce({ data: { users: {} } });
      await expect(service.getMembersWithWallet()).rejects.toThrow();
      request.mockRejectedValueOnce(apiError(401, 'Invalid signature'));
      await expect(service.getMembersWithWallet()).rejects.toThrow();
    });
  });

  describe('getSendStatus', () => {
    it('returns the approval status', async () => {
      request.mockResolvedValue({
        status: 200,
        data: { id: 'pending-1', status: 'executed', amount: 150000 },
      });
      await expect(service.getSendStatus('pending-1')).resolves.toMatchObject({
        status: 'executed',
      });
    });

    it('returns null when it cannot be read', async () => {
      request.mockRejectedValue(apiError(503, 'down'));
      await expect(service.getSendStatus('pending-1')).resolves.toBeNull();
    });

    it('returns NOT_FOUND for an id the bot does not know', async () => {
      request.mockRejectedValue(apiError(404, 'Not found'));
      await expect(service.getSendStatus('pending-x')).resolves.toBe(
        'NOT_FOUND',
      );
    });
  });

  describe('findSettlementTransfer', () => {
    const tx = (memo: string, extra = {}) => ({
      id: 1,
      time: '2026-11-19T00:00:00Z',
      direction: 'incoming',
      amount: 100,
      memo,
      success: true,
      ...extra,
    });
    const history = (transactions: unknown[]) => ({
      status: 200,
      data: { success: true, transactions },
    });

    it('finds the successful incoming transfer for the payment', async () => {
      request.mockResolvedValue(
        history([tx('other'), tx('DCA purchase (Ref: P1)')]),
      );
      await expect(
        service.findSettlementTransfer('42', 'P1', 100),
      ).resolves.toBe(true);
      expect(JSON.parse(call().data as string)).toEqual({
        telegram_id: 42,
        limit: 250,
        offset: 0,
      });
    });

    it('matches either memo format (the previous release sent the package name)', async () => {
      request.mockResolvedValue(
        history([tx('Shrimp Weekly DCA plan (Ref: P1)')]),
      );
      await expect(
        service.findSettlementTransfer('42', 'P1', '100'),
      ).resolves.toBe(true);
    });

    it('ignores another payment, another amount, outgoing or failed entries', async () => {
      request.mockResolvedValue(
        history([
          tx('DCA purchase (Ref: P10)'),
          tx('DCA purchase (Ref: P1) extra'),
          tx('DCA purchase (Ref: P1)', { amount: 99 }),
          tx('DCA purchase (Ref: P1)', { direction: 'outgoing' }),
          tx('DCA purchase (Ref: P1)', { success: false }),
        ]),
      );
      await expect(
        service.findSettlementTransfer('42', 'P1', 100),
      ).resolves.toBe(false);
    });

    it('pages through full pages, then stops', async () => {
      const full = Array.from({ length: 250 }, () => tx('x'));
      request
        .mockResolvedValueOnce(history(full))
        .mockResolvedValueOnce(history([tx('DCA purchase (Ref: P1)')]));
      await expect(
        service.findSettlementTransfer('42', 'P1', 100),
      ).resolves.toBe(true);
      expect(JSON.parse(call(1).data as string)).toMatchObject({ offset: 250 });
    });

    it('returns null when the history cannot be read', async () => {
      request.mockRejectedValue(apiError(503, 'down'));
      await expect(
        service.findSettlementTransfer('42', 'P1', 100),
      ).resolves.toBeNull();
    });
  });

  describe('collect requests (sell flow)', () => {
    /** An AxiosError with the bot's {code, message} body */
    const botError = (status: number, code: string) =>
      Object.assign(new AxiosError('Request failed'), {
        response: { status, data: { code, message: `msg ${code}` } },
      });

    it('creates a request for the payer in X-BDB-User, signed with the collect string', async () => {
      request.mockResolvedValue({
        status: 201,
        data: { id: 'col-1', status: 'pending', paid: false, amount: 5000 },
      });
      await expect(
        service.createCollect('42', 5000, 'Sell 5,000 sats', 'order-uuid-1'),
      ).resolves.toEqual({
        kind: 'ok',
        request: expect.objectContaining({ id: 'col-1', status: 'pending' }),
      });
      const config = call();
      expect(config.method).toBe('POST');
      expect(config.url).toBe('https://bd.test/api/v1/collect');
      // The payer is not in the body: the header and the signed text name them
      expect(JSON.parse(config.data as string)).toEqual({
        amount: 5000,
        memo: 'Sell 5,000 sats',
        external_id: 'order-uuid-1',
      });
      expect(headersOf(config)['X-BDB-User']).toBe('42');
      expect(verifySigned(config, '42')).toBe(true);
      expect(verifySigned(config)).toBe(false);
    });

    it('names a member without Telegram by their account ID', async () => {
      request.mockResolvedValue({ status: 201, data: { id: 'col-2' } });
      await service.createCollect(APP_MEMBER, 5000, 'm', 'order-uuid-2');
      expect(headersOf(call())['X-BDB-User']).toBe(APP_MEMBER);
      expect(verifySigned(call(), APP_MEMBER)).toBe(true);
    });

    it('never signs or sends a payer that is not a member ID', async () => {
      for (const bad of ['dev-user-123', '@alice', APP_MEMBER.toUpperCase()]) {
        await expect(
          service.createCollect(bad, 5000, 'm', 'order-uuid-1'),
        ).resolves.toMatchObject({ kind: 'refused', code: 'invalid_payer' });
      }
      expect(request).not.toHaveBeenCalled();
    });

    it('reads and cancels by id', async () => {
      request.mockResolvedValue({ status: 200, data: { id: 'col-1' } });
      await service.getCollect('col-1');
      await service.cancelCollect('col-1');
      expect(call(0)).toMatchObject({
        method: 'GET',
        url: 'https://bd.test/api/v1/collect/col-1',
      });
      expect(call(1)).toMatchObject({
        method: 'POST',
        url: 'https://bd.test/api/v1/collect/col-1/cancel',
      });
      // Send-signed, with no user header
      expect(verifySigned(call(0))).toBe(true);
      expect(verifySigned(call(1))).toBe(true);
      expect(headersOf(call(0))['X-BDB-User']).toBeUndefined();
      expect(headersOf(call(1))['X-BDB-User']).toBeUndefined();
    });

    it.each([
      ['no answer', new AxiosError('timeout')],
      ['a 5xx', botError(500, 'internal_error')],
      ['429', botError(429, 'rate_limited')],
      ['409 in_progress', botError(409, 'in_progress')],
    ])('%s is unknown (safe to ask again)', async (_, error) => {
      request.mockRejectedValue(error);
      await expect(service.getCollect('col-1')).resolves.toMatchObject({
        kind: 'unknown',
      });
    });

    it('passes a definite refusal through with its code', async () => {
      request.mockRejectedValue(botError(409, 'request_closed'));
      await expect(service.cancelCollect('col-1')).resolves.toEqual({
        kind: 'refused',
        status: 409,
        code: 'request_closed',
        message: 'msg request_closed',
      });
    });

    it('a 401 or plain-text 403 is our auth', async () => {
      request.mockRejectedValue(
        Object.assign(new AxiosError('Request failed'), {
          response: { status: 403, data: 'Access denied' },
        }),
      );
      await expect(
        service.createCollect('42', 1, 'm', 'order-uuid-1'),
      ).resolves.toMatchObject({ kind: 'refused', code: 'auth' });
    });
  });

  it('fetches bot transaction history with limit/offset', async () => {
    request.mockResolvedValue({
      status: 200,
      data: { success: true, count: 0, transactions: [] },
    });
    await service.getUserTransactions('42', 50, 100);
    expect(call().url).toBe('https://bd.test/api/v1/usertransactions');
    expect(JSON.parse(call().data as string)).toEqual({
      telegram_id: 42,
      limit: 50,
      offset: 100,
    });
  });

  it('names a member without Telegram by account_id in balance and history', async () => {
    request.mockResolvedValue({
      status: 200,
      data: { success: true, count: 0, transactions: [] },
    });
    await service.getUserBalance(APP_MEMBER);
    await service.getUserTransactions(APP_MEMBER, 10, 0);
    expect(JSON.parse(call(0).data as string)).toEqual({
      account_id: APP_MEMBER,
    });
    expect(JSON.parse(call(1).data as string)).toEqual({
      account_id: APP_MEMBER,
      limit: 10,
      offset: 0,
    });
  });

  it('sends to a member without Telegram by account ID, and to nobody else', async () => {
    request.mockResolvedValue({ status: 200, data: { success: true } });
    await service.transferFunds(5, APP_MEMBER, 'm');
    expect(JSON.parse(call().data as string)).toMatchObject({
      to: APP_MEMBER,
    });
    request.mockClear();
    for (const bad of ['alice', 'lnbc1...', 'a@b.lk']) {
      await expect(service.transferFunds(5, bad, 'm')).resolves.toMatchObject({
        success: false,
      });
    }
    await expect(service.getUserBalance('alice')).resolves.toMatchObject({
      success: false,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('waits the default timeout for a balance, or a shorter one when asked', async () => {
    request.mockResolvedValue({ status: 200, data: { success: true } });
    await service.getUserBalance('42');
    await service.getUserBalance('42', 2000);
    expect(call(0).timeout).toBe(10000);
    expect(call(1).timeout).toBe(2000);
  });

  it('returns a failure when the balance API fails', async () => {
    request.mockRejectedValue(apiError(503, 'down'));
    await expect(service.getUserBalance('42')).resolves.toMatchObject({
      success: false,
    });
  });

  it('refuses to call the bot when not configured', async () => {
    process.env.BITCOINDEEPA_PRIVATE_KEY_PEM = '';
    const unconfigured = new BitcoinDeepaService();
    await expect(
      unconfigured.transferFunds(1, '42', 'm'),
    ).resolves.toMatchObject({
      success: false,
      outcome_unknown: true,
    });
    expect(request).not.toHaveBeenCalled();
  });
});
