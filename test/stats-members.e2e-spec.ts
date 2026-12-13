import * as request from 'supertest';
import { RedisService } from '../src/modules/redis/redis.service';
import {
  MEMBER_COUNT_KEY,
  MEMBER_COUNT_LAST_KEY,
} from '../src/modules/stats/stats.service';
import { createTestApp, resetData, TestContext } from './support/test-app';

describe('GET /stats/members (e2e)', () => {
  let ctx: TestContext;
  const get = () => request(ctx.app.getHttpServer()).get('/stats/members');

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    await resetData(ctx);
    ctx.bitcoinDeepa.getMemberTotal.mockReset();
  });

  it('answers the bot user total, without signing in', async () => {
    ctx.bitcoinDeepa.getMemberTotal.mockResolvedValue(12840);
    const res = await get().expect(200);
    expect(res.body).toEqual({ count: 12840 });
  });

  it('asks the bot once, then answers from the cache', async () => {
    ctx.bitcoinDeepa.getMemberTotal.mockResolvedValue(500);
    await get().expect(200);
    ctx.bitcoinDeepa.getMemberTotal.mockResolvedValue(999);
    const again = await get().expect(200);
    expect(again.body).toEqual({ count: 500 });
    expect(ctx.bitcoinDeepa.getMemberTotal).toHaveBeenCalledTimes(1);
  });

  it('answers the last known count when the bot fails', async () => {
    ctx.bitcoinDeepa.getMemberTotal.mockResolvedValue(700);
    await get().expect(200);
    // The 10-minute copy has run out; the last known one is still there
    await ctx.app.get(RedisService).del(MEMBER_COUNT_KEY);
    ctx.bitcoinDeepa.getMemberTotal.mockRejectedValue(new Error('down'));
    const res = await get().expect(200);
    expect(res.body).toEqual({ count: 700 });
    expect(await ctx.app.get(RedisService).get(MEMBER_COUNT_LAST_KEY)).toBe(
      700,
    );
  });

  it('answers null when the bot has never given a count', async () => {
    ctx.bitcoinDeepa.getMemberTotal.mockRejectedValue(new Error('down'));
    const res = await get().expect(200);
    expect(res.body).toEqual({ count: null });
  });
});
