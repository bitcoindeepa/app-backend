import * as request from 'supertest';
import { RedisService } from '../src/modules/redis/redis.service';
import {
  MEMBER_COUNT_DOWN_KEY,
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
    const redis = ctx.app.get(RedisService);
    await redis.del(MEMBER_COUNT_KEY);
    await redis.del(MEMBER_COUNT_LAST_KEY);
    await redis.del(MEMBER_COUNT_DOWN_KEY);
    ctx.bitcoinDeepa.getMembersWithWallet.mockReset();
  });

  it("answers the bot's users with a wallet, without signing in", async () => {
    ctx.bitcoinDeepa.getMembersWithWallet.mockResolvedValue(12840);
    const res = await get().expect(200);
    expect(res.body).toEqual({ count: 12840 });
  });

  it('asks the bot once, then answers from the cache', async () => {
    ctx.bitcoinDeepa.getMembersWithWallet.mockResolvedValue(500);
    await get().expect(200);
    ctx.bitcoinDeepa.getMembersWithWallet.mockResolvedValue(999);
    const again = await get().expect(200);
    expect(again.body).toEqual({ count: 500 });
    expect(ctx.bitcoinDeepa.getMembersWithWallet).toHaveBeenCalledTimes(1);
  });

  it('answers the last known count when the bot fails', async () => {
    ctx.bitcoinDeepa.getMembersWithWallet.mockResolvedValue(700);
    await get().expect(200);
    // The 10-minute copy has run out; the last known one is still there
    await ctx.app.get(RedisService).del(MEMBER_COUNT_KEY);
    ctx.bitcoinDeepa.getMembersWithWallet.mockRejectedValue(new Error('down'));
    const res = await get().expect(200);
    expect(res.body).toEqual({ count: 700 });
    expect(await ctx.app.get(RedisService).get(MEMBER_COUNT_LAST_KEY)).toBe(
      700,
    );
  });

  it('answers null when the bot has never given a count', async () => {
    ctx.bitcoinDeepa.getMembersWithWallet.mockRejectedValue(new Error('down'));
    const res = await get().expect(200);
    expect(res.body).toEqual({ count: null });
  });

  it('does not ask the bot again for a minute after it failed', async () => {
    ctx.bitcoinDeepa.getMembersWithWallet.mockRejectedValue(new Error('down'));
    await get().expect(200);
    ctx.bitcoinDeepa.getMembersWithWallet.mockResolvedValue(800);
    const again = await get().expect(200);
    expect(again.body).toEqual({ count: null });
    expect(ctx.bitcoinDeepa.getMembersWithWallet).toHaveBeenCalledTimes(1);
    // A minute later (the marker has run out) it asks again
    await ctx.app.get(RedisService).del(MEMBER_COUNT_DOWN_KEY);
    const later = await get().expect(200);
    expect(later.body).toEqual({ count: 800 });
  });
});
