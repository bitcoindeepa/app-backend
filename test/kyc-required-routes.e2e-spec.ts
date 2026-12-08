import * as request from 'supertest';
import { randomUUID } from 'crypto';
import {
  createTestApp,
  resetData,
  TestContext,
  OTHER_USER,
  PACKAGE_WEEKLY,
} from './support/test-app';

// Every KYC-only route refuses a member whose KYC isn't APPROVED (#128).
// OTHER_USER is NOT_STARTED. Add new KYC-only routes here.
describe('KYC-only routes (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(() => resetData(ctx));

  const routes: [string, string, object][] = [
    ['post', '/subscription/payhere-link', { package_id: PACKAGE_WEEKLY }],
    ['post', '/buy/payhere-link', { amount_lkr: 1000 }],
    [
      'post',
      '/bank-accounts/statement-upload',
      { contentType: 'application/pdf', size: 1000 },
    ],
    [
      'post',
      '/bank-accounts',
      {
        bankCode: '7010',
        accountNumber: '1234567890',
        accountName: 'Other User',
        statementKey: `bank-statements/${OTHER_USER}/x.pdf`,
      },
    ],
    ['post', '/sell/quote', { sats: 10_000 }],
    ['post', `/sell/orders/${randomUUID()}/confirm`, {}],
  ];

  it.each(routes)(
    '%s %s answers 403 before KYC',
    async (method, path, body) => {
      const res = await http()
        [method as 'post'](path)
        .set('Authorization', `Bearer ${ctx.tokenFor(OTHER_USER)}`)
        .send(body)
        .expect(403);
      expect(String(res.body.message)).toMatch(/KYC verification/);
    },
  );

  it('lets the same member through once KYC is approved', async () => {
    await ctx
      .knex('user')
      .where('id', OTHER_USER)
      .update({ kyc_status: 'APPROVED' });
    await http()
      .post('/subscription/payhere-link')
      .set('Authorization', `Bearer ${ctx.tokenFor(OTHER_USER)}`)
      .send({ package_id: PACKAGE_WEEKLY })
      .expect(201);
  });
});
