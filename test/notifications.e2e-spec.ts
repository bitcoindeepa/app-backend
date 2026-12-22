import * as request from 'supertest';
import { createECDH } from 'crypto';
import {
  createTestApp,
  diditWebhook,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import {
  generateVapidKeys,
  type PushRequest,
} from '../src/modules/notification/web-push';
import {
  MAX_DEVICES_PER_MEMBER,
  PushService,
} from '../src/modules/notification/push.service';
import { InboxService } from '../src/modules/notification/inbox.service';

// Push is on for this file: PushService reads the keys on first use
const VAPID = generateVapidKeys();
process.env.VAPID_PUBLIC_KEY = VAPID.publicKey;
process.env.VAPID_PRIVATE_KEY = VAPID.privateKey;

/** A browser's PushSubscription.toJSON(), flattened as the app sends it */
function device(id: string) {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
    p256dh: keys.getPublicKey().toString('base64url'),
    auth: Buffer.alloc(16, 3).toString('base64url'),
    platform: 'android',
  };
}

describe('Push notifications (e2e)', () => {
  let ctx: TestContext;
  let inbox: InboxService;
  /** The push service's answers; records each request */
  let post: jest.SpyInstance<
    Promise<{ status: number; reason?: string | null }>,
    [PushRequest]
  >;
  const http = () => request(ctx.app.getHttpServer());
  const auth = (userId = USER) => ({
    Authorization: `Bearer ${ctx.tokenFor(userId)}`,
  });
  const register = (body: ReturnType<typeof device>, userId = USER) =>
    http().post('/push').set(auth(userId)).send(body);
  const subs = () => ctx.knex('push_subscription').orderBy('created_at');

  beforeAll(async () => {
    ctx = await createTestApp();
    inbox = ctx.app.get(InboxService);
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    await resetData(ctx);
    post = jest
      .spyOn(
        ctx.app.get(PushService) as unknown as {
          post: (
            r: PushRequest,
          ) => Promise<{ status: number; reason?: string | null }>;
        },
        'post',
      )
      .mockResolvedValue({ status: 201 });
  });

  it('gives the app the public key to subscribe with', async () => {
    const res = await http().get('/push/key').set(auth()).expect(200);
    expect(res.body).toEqual({ key: VAPID.publicKey });
  });

  it('registers a device with every category on, once per endpoint', async () => {
    const phone = device('phone');
    const res = await register(phone).expect(200);
    expect(res.body).toEqual({
      endpoint: phone.endpoint,
      platform: 'android',
      categories: { MONEY: true, ACCOUNT: true },
    });
    // The app registers again on every start: still one row
    await register(phone).expect(200);
    expect(await subs()).toEqual([
      expect.objectContaining({ user_id: USER, endpoint: phone.endpoint }),
    ]);
  });

  it('refuses an endpoint that is not a browser push service', async () => {
    await register({
      ...device('x'),
      endpoint: 'https://api.bitcoindeepa.com/admin',
    }).expect(400);
    await register({
      ...device('x'),
      endpoint: 'http://fcm.googleapis.com/x',
    }).expect(400);
    expect(await subs()).toHaveLength(0);
  });

  it('needs a signed-in member', async () => {
    await http().get('/push/key').expect(401);
    await http().post('/push').send(device('x')).expect(401);
    await http().get('/notifications').expect(401);
  });

  it('moves a device to the member who signs in on it, with the categories reset', async () => {
    const phone = device('shared');
    await register(phone).expect(200);
    await http()
      .patch('/push')
      .set(auth())
      .send({ endpoint: phone.endpoint, money: false })
      .expect(200);
    const res = await register(phone, OTHER_USER).expect(200);
    expect(res.body.categories).toEqual({ MONEY: true, ACCOUNT: true });
    expect(await subs()).toEqual([
      expect.objectContaining({ user_id: OTHER_USER }),
    ]);
    // The first member can't change it any more
    await http()
      .patch('/push')
      .set(auth())
      .send({ endpoint: phone.endpoint, money: true })
      .expect(404);
  });

  it('sends an encrypted push with VAPID to the test device', async () => {
    const phone = device('test');
    await register(phone).expect(200);
    const res = await http()
      .post('/push/test')
      .set(auth())
      .send({ endpoint: phone.endpoint })
      .expect(200);
    expect(res.body).toEqual({ delivered: true });
    expect(post).toHaveBeenCalledTimes(1);
    const [sent] = post.mock.calls[0];
    expect(sent.url).toBe(phone.endpoint);
    expect(sent.headers).toMatchObject({
      'Content-Encoding': 'aes128gcm',
      Authorization: expect.stringMatching(
        new RegExp(
          `^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${VAPID.publicKey}$`,
        ),
      ),
    });
    // Not twice in a row
    await http()
      .post('/push/test')
      .set(auth())
      .send({ endpoint: phone.endpoint })
      .expect(429);
  });

  describe('inbox', () => {
    const notice = {
      kind: 'BUY_SETTLED',
      category: 'MONEY' as const,
      sourceId: 'P1',
      title: 'Bitcoin bought',
      body: '1,000 sats are now in your wallet.',
      url: '/dashboard/activity',
    };

    it('writes the notification once and pushes it to every device that wants it', async () => {
      const phone = device('phone');
      const laptop = device('laptop');
      await register(phone).expect(200);
      await register(laptop).expect(200);
      await http()
        .patch('/push')
        .set(auth())
        .send({ endpoint: laptop.endpoint, money: false })
        .expect(200);

      expect(await inbox.notify(USER, notice)).toBe(true);
      // A retried webhook or a second settlement path: no second notice
      expect(await inbox.notify(USER, notice)).toBe(false);

      expect(post).toHaveBeenCalledTimes(1);
      expect(post.mock.calls[0][0].url).toBe(phone.endpoint);
      expect(post.mock.calls[0][0].headers.Urgency).toBe('high');

      const list = await http().get('/notifications').set(auth()).expect(200);
      expect(list.body).toEqual({
        items: [
          expect.objectContaining({
            kind: 'BUY_SETTLED',
            category: 'MONEY',
            title: 'Bitcoin bought',
            url: '/dashboard/activity',
            read: false,
          }),
        ],
        unread: 1,
        next: null,
      });
      // Only the member's own
      const other = await http()
        .get('/notifications')
        .set(auth(OTHER_USER))
        .expect(200);
      expect(other.body).toEqual({ items: [], unread: 0, next: null });

      const read = await http()
        .post('/notifications/read')
        .set(auth())
        .send({ ids: [list.body.items[0].id] })
        .expect(200);
      expect(read.body).toEqual({ unread: 0 });
    });

    it('pages newest first', async () => {
      for (const id of ['A', 'B', 'C']) {
        await inbox.notify(USER, { ...notice, sourceId: id, title: id });
      }
      const first = await http()
        .get('/notifications?limit=2')
        .set(auth())
        .expect(200);
      expect(first.body.items.map((i: { title: string }) => i.title)).toEqual([
        'C',
        'B',
      ]);
      const rest = await http()
        .get(`/notifications?limit=2&before=${first.body.next}`)
        .set(auth())
        .expect(200);
      expect(rest.body.items.map((i: { title: string }) => i.title)).toEqual([
        'A',
      ]);
      expect(rest.body.next).toBeNull();
    });

    it('forgets a device the push service says is gone', async () => {
      await register(device('gone')).expect(200);
      post.mockResolvedValue({ status: 410 });
      await inbox.notify(USER, notice);
      expect(await subs()).toHaveLength(0);
      // The notice itself stays in the inbox
      expect(await inbox.unreadCount(USER)).toBe(1);
    });

    it('keeps a device after a passing failure', async () => {
      await register(device('flaky')).expect(200);
      post.mockRejectedValue(new Error('timeout'));
      await inbox.notify(USER, notice);
      expect(await subs()).toEqual([
        expect.objectContaining({ failed_at: expect.any(Date) }),
      ]);
    });
  });

  it('tells the member about a new identity verification result', async () => {
    await ctx
      .knex('user')
      .where({ id: OTHER_USER })
      .update({ kyc_status: 'IN_PROGRESS', kyc_session_id: 'sess-push' });
    await register(device('kyc'), OTHER_USER).expect(200);
    const { raw, headers } = diditWebhook({
      session_id: 'sess-push',
      status: 'Declined',
      webhook_type: 'status.updated',
    });
    await http().post('/didit/webhook').set(headers).send(raw).expect(201);
    expect(
      await ctx.knex('notification').where({ user_id: OTHER_USER }),
    ).toEqual([
      expect.objectContaining({
        kind: 'KYC_DECLINED',
        category: 'ACCOUNT',
        source_id: 'sess-push',
        url: '/dashboard/profile',
      }),
    ]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  describe('dead devices and ended sessions', () => {
    const notice = {
      kind: 'SELL_COMPLETED',
      category: 'MONEY' as const,
      sourceId: 'S1',
      title: 'Rupees sent to your bank',
      body: 'x',
      url: '/dashboard/sell/S1',
    };

    it('ties the device to the session that registered it', async () => {
      await register(device('tied')).expect(200);
      const [row] = await subs();
      const session = await ctx
        .knex('user_session')
        .where({ user_id: USER })
        .first('id');
      expect(row.session_id).toBe(session.id);
    });

    it('stops pushing once the member logs out of all devices', async () => {
      await register(device('lost-phone')).expect(200);
      await http().post('/auth/logout-all').set(auth()).expect(200);
      await inbox.notify(USER, notice);
      expect(post).not.toHaveBeenCalled();
      // Still in the inbox for when they sign in again
      expect(await inbox.unreadCount(USER)).toBe(1);
    });

    it('stops pushing to a device whose session expired', async () => {
      await register(device('expired')).expect(200);
      await ctx
        .knex('user_session')
        .where({ user_id: USER })
        .update({ idle_expires_at: new Date(Date.now() - 1000) });
      await inbox.notify(USER, notice);
      expect(post).not.toHaveBeenCalled();
    });

    it('forgets a device made with another key (403)', async () => {
      await register(device('old-key')).expect(200);
      post.mockResolvedValue({ status: 403 });
      await inbox.notify(USER, notice);
      expect(await subs()).toHaveLength(0);
    });

    it('keeps the device when a 403 blames our own VAPID token (Apple BadJwtToken)', async () => {
      await register(device('iphone')).expect(200);
      post.mockResolvedValue({ status: 403, reason: 'BadJwtToken' });
      await inbox.notify(USER, notice);
      expect(await subs()).toEqual([
        expect.objectContaining({ failing_since: expect.any(Date) }),
      ]);
    });

    it('drops a device after a week of failures, not before', async () => {
      await register(device('failing')).expect(200);
      post.mockResolvedValue({ status: 500 });
      await inbox.notify(USER, notice);
      const [first] = await subs();
      expect(first.failing_since).toEqual(expect.any(Date));

      // A success resets it
      post.mockResolvedValue({ status: 201 });
      await inbox.notify(USER, { ...notice, sourceId: 'S2' });
      expect((await subs())[0].failing_since).toBeNull();

      post.mockResolvedValue({ status: 500 });
      await ctx
        .knex('push_subscription')
        .update({ failing_since: new Date(Date.now() - 8 * 86_400_000) });
      await inbox.notify(USER, { ...notice, sourceId: 'S3' });
      expect(await subs()).toHaveLength(0);
    });

    it('keeps the most recently registered devices', async () => {
      for (let i = 0; i < MAX_DEVICES_PER_MEMBER; i++) {
        await register(device(`d${i}`)).expect(200);
      }
      // d0 registers again (the app does on every start): it is kept
      await ctx
        .knex('push_subscription')
        .update({ registered_at: new Date(Date.now() - 60_000) });
      await register(device('d0')).expect(200);
      await register(device('extra')).expect(200);
      const endpoints = (await subs()).map((s: { endpoint: string }) =>
        s.endpoint.split('/').pop(),
      );
      expect(endpoints).toHaveLength(MAX_DEVICES_PER_MEMBER);
      expect(endpoints).toEqual(expect.arrayContaining(['d0', 'extra']));
    });
  });

  it('stops pushing to a device the member switched off', async () => {
    const phone = device('off');
    await register(phone).expect(200);
    await http()
      .post('/push/remove')
      .set(auth())
      .send({ endpoint: phone.endpoint })
      .expect(204);
    expect(await subs()).toHaveLength(0);
    await inbox.notify(USER, {
      kind: 'KYC_APPROVED',
      category: 'ACCOUNT',
      sourceId: 's',
      title: "You're verified",
      body: 'x',
      url: '/dashboard/profile',
    });
    expect(post).not.toHaveBeenCalled();
  });
});
