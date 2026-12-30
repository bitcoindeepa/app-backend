import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { SchedulerRegistry } from '@nestjs/schedule';
import { createHash, createHmac, randomUUID, sign } from 'crypto';
import type { Knex } from 'knex';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { KnexService } from '../../src/modules/knex/knex.service';
import { RedisService } from '../../src/modules/redis/redis.service';
import { BitcoinPriceService } from '../../src/modules/bitcoin-price/bitcoin-price.service';
import {
  BitcoinDeepaService,
  type CollectRequest,
  type CollectResult,
} from '../../src/modules/bitcoindeepa/bitcoindeepa.service';
import { PayHereService } from '../../src/modules/payhere/payhere.service';
import { TransactionService } from '../../src/modules/transaction/transaction.service';
import { DiditService } from '../../src/modules/didit/didit.service';
import { CeyPayService } from '../../src/modules/ceypay/ceypay.service';
import { R2StorageService } from '../../src/modules/storage/r2-storage.service';
import { CoinMarketCapService } from '../../src/modules/coinmarketcap/coinmarketcap.service';
import { P2pBotClient } from '../../src/modules/p2p/p2p-bot.client';
import { TelegramLoggerService } from '../../src/modules/telegram-logger/telegram-logger.service';
import { hashToken } from '../../src/modules/auth/session.service';
import { EmailService } from '../../src/modules/email/email.service';
import { accountIdForTelegramId } from '../../src/modules/user/member-id';

/**
 * Fixed market data so satoshi amounts are deterministic: Ceylon Cash BTC/USD
 * and CeyPay's USDT/LKR => 1 BTC = 21,450,000 LKR (buy, DCA and sell).
 */
export const BTC_USD = 65_000;
export const CEYPAY_USDT_LKR = 330;
export const BTC_LKR = BTC_USD * CEYPAY_USDT_LKR;
export const sats = (netLkr: number) =>
  Math.floor((netLkr / BTC_LKR) * 100_000_000);
export const BANKS = [
  { code: 7010, name: 'Bank of Ceylon' },
  { code: 7056, name: 'Commercial Bank PLC' },
];

export const PACKAGE_WEEKLY = '00000000-0000-0000-0000-000000000001';
export const PACKAGE_MONTHLY = '00000000-0000-0000-0000-000000000004';
export const USER = '100000001';
export const OTHER_USER = '100000002';

/** Fixture users get a real session in resetData; this is its fixed token */
export const sessionTokenFor = (userId: string): string =>
  createHash('sha256').update(`test-session:${userId}`).digest('base64url');
const FIXTURE_USERS = [USER, OTHER_USER];

export interface TestContext {
  app: INestApplication;
  knex: Knex;
  bitcoinDeepa: {
    isConfigured: jest.Mock;
    transferFunds: jest.Mock;
    createCollect: jest.Mock;
    getCollect: jest.Mock;
    cancelCollect: jest.Mock;
    getUserBalance: jest.Mock;
    getUserTransactions: jest.Mock;
    getSendStatus: jest.Mock;
    findSettlementTransfer: jest.Mock;
    getMembersWithWallet: jest.Mock;
  };
  didit: {
    createVerificationSession: jest.Mock;
    getSession: jest.Mock;
    getDecision: jest.Mock;
    createShareToken: jest.Mock;
  };
  ceyPay: {
    isConfigured: jest.Mock;
    getBanks: jest.Mock;
    upsertUser: jest.Mock;
    addBankAccount: jest.Mock;
    listBankAccounts: jest.Mock;
    getQuote: jest.Mock;
    createOfframp: jest.Mock;
    getOfframp: jest.Mock;
    verifyWebhookSignature: jest.Mock;
  };
  storage: {
    isConfigured: jest.Mock;
    presignUpload: jest.Mock;
    presignDownload: jest.Mock;
    head: jest.Mock;
    /** A statement's bytes (the CeyPass import push) */
    getObject: jest.Mock;
  };
  /** Resend (never called): resolves true = "sent"; see lastEmailLink */
  email: { isConfigured: jest.Mock; send: jest.Mock };
  /** The bot's /api/v1/p2p (signed requests are unit-tested) */
  p2pBot: { isConfigured: jest.Mock; request: jest.Mock };
  /** Telegram DMs to users (never sent for real) */
  notifyUser: jest.SpyInstance;
  payHereCancel: jest.SpyInstance;
  /** PayHere's payment lookup used by settlement (see below) */
  payHerePayments: jest.SpyInstance;
  payHereOrderPayments: jest.SpyInstance;
  /** The webhook's check (PayHereService.findPayment): knows every payment by default */
  payHereFindPayment: jest.SpyInstance;
  /**
   * A Bearer token for the user: the fixture users' real session (from
   * resetData), any other id a legacy 7-day JWT (no wallet routes)
   */
  tokenFor: (userId: string) => string;
  /** A legacy 7-day JWT (pre-session), for legacy-path tests */
  legacyTokenFor: (userId: string) => string;
  close: () => Promise<void>;
}

export async function createTestApp(): Promise<TestContext> {
  const bitcoinDeepa = {
    isConfigured: jest.fn().mockReturnValue(true),
    transferFunds: jest.fn().mockResolvedValue({ success: true }),
    createCollect: jest.fn(),
    getCollect: jest.fn(),
    cancelCollect: jest.fn(),
    getUserBalance: jest
      .fn()
      .mockResolvedValue({ success: true, balance: 0, balance_lkr: '0.00' }),
    getUserTransactions: jest.fn().mockResolvedValue({
      success: true,
      transactions: [],
      count: 0,
    }),
    getSendStatus: jest.fn().mockResolvedValue(null),
    findSettlementTransfer: jest.fn().mockResolvedValue(false),
    getMembersWithWallet: jest.fn().mockResolvedValue(0),
  };
  const didit = {
    createVerificationSession: jest.fn(),
    getSession: jest.fn().mockResolvedValue(null),
    getDecision: jest.fn(),
    // The CeyPass import push: a Didit share token for the member's session
    createShareToken: jest.fn().mockResolvedValue('didit.share.token'),
  };

  // CeyPay's API is mocked, but webhook signatures are checked for real
  const realCeyPay = new CeyPayService();
  const ceyPay = {
    isConfigured: jest.fn().mockReturnValue(true),
    getBanks: jest.fn().mockResolvedValue(BANKS),
    upsertUser: jest.fn(),
    addBankAccount: jest.fn(),
    // CeyPay has no bank accounts for the member yet, unless a test says so
    listBankAccounts: jest.fn().mockResolvedValue([]),
    getQuote: jest.fn(quoteAt(CEYPAY_USDT_LKR)),
    createOfframp: jest.fn(),
    getOfframp: jest.fn(),
    verifyWebhookSignature: jest.fn(
      (...args: Parameters<CeyPayService['verifyWebhookSignature']>) =>
        realCeyPay.verifyWebhookSignature(...args),
    ),
  };
  const storage = {
    isConfigured: jest.fn().mockReturnValue(true),
    presignUpload: jest.fn(),
    presignDownload: jest.fn(),
    head: jest.fn(),
    getObject: jest.fn(),
  };

  const p2pBot = {
    isConfigured: jest.fn().mockReturnValue(true),
    request: jest.fn(),
  };
  const email = {
    isConfigured: jest.fn().mockReturnValue(true),
    send: jest.fn().mockResolvedValue(true),
  };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    // 24h change only (display); prices never come from CoinMarketCap
    .overrideProvider(CoinMarketCapService)
    .useValue({
      fetchBitcoinData: jest
        .fn()
        .mockResolvedValue({ price: BTC_USD, percent_change_24h: 1.5 }),
      fetchBitcoinDataResult: jest.fn().mockResolvedValue({
        data: { price: BTC_USD, percent_change_24h: 1.5 },
      }),
    })
    .overrideProvider(BitcoinDeepaService)
    .useValue(bitcoinDeepa)
    .overrideProvider(DiditService)
    .useValue(didit)
    .overrideProvider(CeyPayService)
    .useValue(ceyPay)
    .overrideProvider(R2StorageService)
    .useValue(storage)
    .overrideProvider(P2pBotClient)
    .useValue(p2pBot)
    .overrideProvider(EmailService)
    .useValue(email)
    .compile();

  const app = moduleRef.createNestApplication({ rawBody: true });
  configureApp(app);
  await app.init();
  // One open port for the suite: else supertest opens and closes one for every
  // request, and now and then a request is reset (ECONNRESET)
  await app.listen(0, '127.0.0.1');

  // Crons are triggered explicitly by the tests, never on a timer.
  const scheduler = app.get(SchedulerRegistry);
  scheduler.getCronJobs().forEach((job) => void job.stop());

  // BTC/USD comes from Ceylon Cash's FX API - pin it. (USDT/LKR comes from
  // the CeyPay mock's quotes, see quoteAt.)
  jest
    .spyOn(app.get(BitcoinPriceService), 'getBtcUsd')
    .mockResolvedValue(BTC_USD);
  const notifyUser = jest
    .spyOn(app.get(TelegramLoggerService), 'notifyUser')
    .mockResolvedValue(true);

  const payHereCancel = jest
    .spyOn(app.get(PayHereService), 'cancelSubscription')
    .mockResolvedValue({ status: 1, msg: 'Successfully cancelled' });

  const knex = app.get(KnexService).knex;
  await knex.migrate.latest();

  // PayHere "knows" every SUCCESS payment recorded for the subscription, like
  // the real API would. Tests override it to simulate a forged payment_id.
  const payHerePayments = jest
    .spyOn(app.get(PayHereService), 'getSubscriptionPayments')
    .mockImplementation(async (payhere_sub_id: string) => {
      const rows: { payhere_pay_id: string; gross_amount: string | null }[] =
        await knex('transaction')
          .select('payhere_pay_id', 'gross_amount')
          .where({ payhere_sub_id, status: 'SUCCESS' });
      return rows.map((r) => ({
        payment_id: r.payhere_pay_id,
        status: 'RECEIVED',
        amount: r.gross_amount,
        order_id: null,
      }));
    });

  // Same for one-off checkouts (Retrieval API, by order_id)
  const payHereOrderPayments = jest
    .spyOn(app.get(PayHereService), 'getPaymentsByOrderId')
    .mockImplementation(async (payhere_order_id: string) => {
      const rows: { payhere_pay_id: string; gross_amount: string | null }[] =
        await knex('transaction')
          .select('payhere_pay_id', 'gross_amount')
          .where({ payhere_order_id, status: 'SUCCESS' });
      return rows.map((r) => ({
        payment_id: r.payhere_pay_id,
        status: 'RECEIVED',
        amount: r.gross_amount,
        order_id: payhere_order_id,
      }));
    });

  // The webhook checks each payment_id with PayHere before recording it.
  // By default PayHere "took" every payment a test notifies; tests override
  // it to simulate an invented payment_id. No waits between lookups.
  const payHereFindPayment = jest
    .spyOn(app.get(PayHereService), 'findPayment')
    .mockImplementation(
      async (payment_id: string, order_id: string | null) => ({
        payment_id,
        status: 'RECEIVED',
        amount: null,
        order_id,
      }),
    );
  TransactionService.payHereLookupRetryDelaysMs = [0, 0];

  const jwt = app.get(JwtService);
  return {
    app,
    knex,
    bitcoinDeepa,
    didit,
    ceyPay,
    storage,
    p2pBot,
    email,
    notifyUser,
    payHereCancel,
    payHerePayments,
    payHereOrderPayments,
    payHereFindPayment,
    tokenFor: (userId) =>
      FIXTURE_USERS.includes(userId)
        ? sessionTokenFor(userId)
        : jwt.sign({ id: userId, username: `u${userId}` }),
    legacyTokenFor: (userId) =>
      jwt.sign({ id: userId, username: `u${userId}` }),
    close: () => app.close(),
  };
}

/** Wipe app tables and Redis, then insert the base fixtures. */
export async function resetData(ctx: TestContext): Promise<void> {
  const { knex, app } = ctx;
  const truncate = () =>
    knex.raw(
      'TRUNCATE ceypass_removed_link, user_session, telegram_login_attempt, exchange_rate_log, sell_order, user_bank_account, "transaction", subscription, buy_order, "user", package, admin_user, admin_verification, admin_invite RESTART IDENTITY CASCADE',
    );
  // An audit log write still running from the last test can deadlock with it
  await truncate().catch((error: { code?: string }) => {
    if (error.code !== '40P01') throw error;
    return truncate();
  });
  // Seeded system roles stay; roles a test created go
  await knex('admin_role').where({ is_system: false }).delete();
  await knex('package').insert([
    {
      id: PACKAGE_WEEKLY,
      name: 'Shrimp Weekly',
      frequency: 'weekly',
      amount: 1000,
      currency: 'LKR',
    },
    {
      id: PACKAGE_MONTHLY,
      name: 'Shrimp Monthly',
      frequency: 'monthly',
      amount: 3000,
      currency: 'LKR',
    },
  ]);
  const profile = {
    email: 'test@example.com',
    phone: '0771234567',
    address: 'No.1, Galle Road',
    city: 'Colombo',
    country: 'Sri Lanka',
  };
  await knex('user').insert([
    {
      // Old-shape members (user.id = Telegram ID, as before rekey:members),
      // with the columns migration 20261214000001 filled in
      id: USER,
      account_id: accountIdForTelegramId(USER),
      telegram_id: USER,
      first_name: 'Test',
      last_name: 'User',
      ...profile,
      kyc_status: 'APPROVED',
      kyc_full_name: 'Test User',
      kyc_session_id: KYC_SESSION,
    },
    {
      id: OTHER_USER,
      account_id: accountIdForTelegramId(OTHER_USER),
      telegram_id: OTHER_USER,
      first_name: 'Other',
      last_name: 'User',
      ...profile,
      kyc_status: 'NOT_STARTED',
    },
  ]);
  const day = 24 * 60 * 60 * 1000;
  await knex('user_session').insert(
    FIXTURE_USERS.map((id) => ({
      user_id: id,
      token_hash: hashToken(sessionTokenFor(id)),
      kind: 'miniapp',
      idle_expires_at: new Date(Date.now() + day),
      absolute_expires_at: new Date(Date.now() + 7 * day),
    })),
  );
  await app.get(RedisService).delByPattern('dca:*');
  jest.clearAllMocks();
  ctx.email.send.mockResolvedValue(true);
  ctx.didit.createShareToken.mockReset().mockResolvedValue('didit.share.token');
  ctx.storage.getObject.mockReset().mockResolvedValue(null);
  resetSellMocks(ctx);
}

/** A CeyPay getQuote mock at a fixed USDT/LKR rate. */
export const quoteAt = (rateUsdtLkr: number) => (amountUsdt: string) =>
  Promise.resolve({
    fxLockId: randomUUID(),
    rateUsdtLkr,
    amountUsdt: Number(amountUsdt),
    amountLkr: Math.round(Number(amountUsdt) * rateUsdtLkr * 100) / 100,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });

/** The fixture member's Didit session, and the ID Didit approved on it. */
export const KYC_SESSION = 'sess-approved';
export const approvedDecision = () => ({
  status: 'Approved',
  id_verifications: [
    {
      status: 'Approved',
      document_type: 'Identity Card',
      document_number: '199012345678',
      date_of_birth: '1990-01-15',
      nationality: 'LKA',
      issuing_state: 'LKA',
      full_name: 'Test User',
      address: null,
      formatted_address: null,
    },
  ],
});

/** Default CeyPay / R2 / wallet behaviour for the sell flow. */
export function resetSellMocks(ctx: TestContext): void {
  const { ceyPay, storage, bitcoinDeepa } = ctx;
  ctx.didit.getDecision.mockImplementation(() =>
    Promise.resolve(approvedDecision()),
  );
  ceyPay.getBanks.mockResolvedValue(BANKS);
  ceyPay.upsertUser.mockImplementation((externalUserId: string) =>
    Promise.resolve({ userId: randomUUID(), externalUserId }),
  );
  ceyPay.addBankAccount.mockImplementation(
    (
      _userId: string,
      a: { bankCode: number; accountNumber: string; accountName: string },
    ) => Promise.resolve({ userBankId: randomUUID(), ...a, bankName: 'Bank' }),
  );
  ceyPay.listBankAccounts.mockResolvedValue([]);
  ceyPay.getQuote.mockImplementation(quoteAt(CEYPAY_USDT_LKR));
  ceyPay.createOfframp.mockImplementation((body: { externalRef: string }) =>
    Promise.resolve({
      paymentId: randomUUID(),
      status: 'PENDING',
      externalRef: body.externalRef,
    }),
  );
  storage.presignUpload.mockImplementation((key: string) =>
    Promise.resolve(`https://r2.test/${key}?X-Amz-Signature=put`),
  );
  storage.presignDownload.mockImplementation((key: string) =>
    Promise.resolve(`https://r2.test/${key}?X-Amz-Signature=get`),
  );
  storage.head.mockResolvedValue({
    size: 120_000,
    contentType: 'application/pdf',
  });
  // By default the user approves at once and the payment completes.
  // mockReset: clearAllMocks keeps queued *Once answers a test didn't use
  bitcoinDeepa.createCollect.mockReset();
  bitcoinDeepa.getCollect.mockReset();
  bitcoinDeepa.cancelCollect.mockReset();
  bitcoinDeepa.createCollect.mockResolvedValue(collectOk({ paid: true }));
  bitcoinDeepa.getCollect.mockResolvedValue(collectOk({ paid: true }));
  bitcoinDeepa.cancelCollect.mockResolvedValue(
    collectOk({ status: 'cancelled' }),
  );
  bitcoinDeepa.getUserBalance.mockResolvedValue({
    success: true,
    balance: 0,
    balance_lkr: '0.00',
  });
}

/**
 * The bot's answer about a collect request. Approved and paid by default;
 * `paid: false` with a transfer status for a payment still under way.
 */
export function collectOk(
  overrides: Partial<CollectRequest> & { transferStatus?: string } = {},
): CollectResult {
  const { transferStatus, ...rest } = overrides;
  const status = rest.status ?? 'approved';
  const paid = rest.paid ?? false;
  return {
    kind: 'ok',
    request: {
      id: 'col-test-1',
      status,
      paid,
      amount: 100_000,
      notified: true,
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      ...(status === 'approved'
        ? {
            transfer: {
              id: 'p2p-col-test-1',
              status: transferStatus ?? (paid ? 'completed' : 'processing'),
            },
          }
        : {}),
      ...rest,
    },
  };
}

/** Headers + raw body for a CeyPay webhook signed like CeyPay does. */
export function ceypayWebhook(
  body: Record<string, unknown>,
  timestamp = Date.now(),
) {
  const raw = JSON.stringify(body);
  return {
    raw,
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Timestamp': String(timestamp),
      'X-Webhook-Signature': sign(
        null,
        Buffer.from(`${timestamp}${raw}`),
        process.env.TEST_CEYPAY_WEBHOOK_PRIVATE_KEY!,
      ).toString('base64'),
    },
  };
}

const md5U = (s: string) =>
  createHash('md5').update(s).digest('hex').toUpperCase();

/** A PayHere notify_url payload signed with the test merchant secret. */
export function payhereNotification(fields: {
  order_id: string;
  payment_id: string;
  /** Leave out for a one-off (one-time buy) checkout */
  subscription_id?: string;
  payhere_amount?: string;
  status_code?: string;
  [key: string]: string | undefined;
}): Record<string, string> {
  const n: Record<string, string> = {
    merchant_id: process.env.PAYHERE_MERCHANT_ID!,
    payhere_amount: '1000.00',
    payhere_currency: 'LKR',
    status_code: '2',
    ...Object.fromEntries(
      Object.entries(fields).filter(([, v]) => v !== undefined),
    ),
  } as Record<string, string>;
  n.md5sig ??= md5U(
    n.merchant_id +
      n.order_id +
      n.payhere_amount +
      n.payhere_currency +
      n.status_code +
      md5U(process.env.PAYHERE_MERCHANT_SECRET!),
  );
  return n;
}

/** Headers + raw body for a Didit webhook signed like Didit does. */
export function diditWebhook(body: Record<string, unknown>) {
  const raw = JSON.stringify(body);
  return {
    raw,
    headers: {
      'Content-Type': 'application/json',
      'X-Timestamp': String(Math.floor(Date.now() / 1000)),
      'X-Signature': createHmac('sha256', process.env.DIDIT_WEBHOOK_SECRET!)
        .update(raw)
        .digest('hex'),
    },
  };
}

/** The link in the last email sent to `to` (invites, password resets). */
export function lastEmailLink(ctx: TestContext, to: string): string {
  const sent = ctx.email.send.mock.calls
    .map(([message]: [{ to: string; text: string }]) => message)
    .filter((message) => message.to === to);
  const text = sent.at(-1)?.text ?? '';
  const link = /https?:\/\/\S+/.exec(text)?.[0];
  if (!link) throw new Error(`No email with a link sent to ${to}`);
  return link;
}
