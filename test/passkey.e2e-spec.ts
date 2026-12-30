import * as request from 'supertest';
import { rekeyMember } from '../src/modules/user/rekey-members';
import { accountIdForTelegramId } from '../src/modules/user/member-id';
import { createHash, randomUUID } from 'crypto';
import {
  createTestApp,
  resetData,
  TestContext,
  USER,
  OTHER_USER,
} from './support/test-app';
import { hashToken, UNLOCK_TTL_MS } from '../src/modules/auth/session.service';
import { softPasskey, type SoftPasskey } from './support/soft-authenticator';
import { PasskeyService } from '../src/modules/passkey/passkey.service';

const ORIGIN = 'https://app.bitcoindeepa.test';
const RP_ID = 'app.bitcoindeepa.test';

describe('Passkeys (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const miniApp = (userId = USER) => ({
    Authorization: `Bearer ${ctx.tokenFor(userId)}`,
  });
  const sendBody = {
    to_telegram_id: Number(OTHER_USER),
    amount: 1000,
    idempotency_key: 'passkey-test-1',
  };
  /** A route gated only by the session lock: 404 when unlocked (no such account) */
  const removeBank = (auth: Record<string, string>) =>
    http().delete(`/bank-accounts/${randomUUID()}`).set(auth);

  /** A web session (Log In with Telegram) for the user; returns its Bearer header */
  const webSession = async (userId = USER) => {
    const token = createHash('sha256')
      .update(`web-session:${userId}:${randomUUID()}`)
      .digest('base64url');
    await ctx.knex('user_session').insert({
      user_id: userId,
      token_hash: hashToken(token),
      kind: 'web',
      idle_expires_at: new Date(Date.now() + 86_400_000),
      absolute_expires_at: new Date(Date.now() + 30 * 86_400_000),
    });
    return { Authorization: `Bearer ${token}` };
  };

  /** Register a new soft passkey from this session */
  const register = async (auth: Record<string, string>, name?: string) => {
    const key = softPasskey(RP_ID);
    const options = await http()
      .post('/passkey/register/options')
      .set(auth)
      .expect(200);
    const res = await http()
      .post('/passkey/register')
      .set(auth)
      .send({ response: key.create(options.body, ORIGIN), name })
      .expect(200);
    return { key, status: res.body };
  };

  const unlock = async (
    auth: Record<string, string>,
    key: SoftPasskey,
    expected = 200,
  ) => {
    const options = await http()
      .post('/passkey/unlock/options')
      .set(auth)
      .expect(200);
    return http()
      .post('/passkey/unlock')
      .set(auth)
      .send({ response: key.get(options.body, ORIGIN) })
      .expect(expected);
  };

  /** An approval for one action, as the X-Passkey-Assertion header */
  const approve = async (
    auth: Record<string, string>,
    key: SoftPasskey,
    action: Record<string, unknown>,
  ) => {
    const options = await http()
      .post('/passkey/approve/options')
      .set(auth)
      .send(action)
      .expect(200);
    const assertion = key.get(options.body, ORIGIN);
    return {
      'X-Passkey-Assertion': Buffer.from(JSON.stringify(assertion)).toString(
        'base64url',
      ),
    };
  };
  const sendAction = (body = sendBody) => ({ action: 'p2p_send', ...body });

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    process.env.APP_URL = ORIGIN;
    await resetData(ctx);
    ctx.p2pBot.isConfigured.mockReturnValue(true);
    ctx.p2pBot.request.mockReset();
    ctx.p2pBot.request.mockResolvedValue({
      status: 200,
      body: { status: 'completed' },
    });
  });
  afterEach(() => {
    delete process.env.APP_URL;
    delete process.env.WEBAUTHN_RP_ID;
  });

  describe('lock and settings', () => {
    it('receiving needs no passkey: a web session without one can create an invoice', async () => {
      const web = await webSession();
      ctx.p2pBot.isConfigured.mockReturnValue(true);
      ctx.p2pBot.request.mockResolvedValueOnce({
        status: 200,
        body: { payment_hash: 'cd'.repeat(32), invoice: 'lnbc1', amount: 10 },
      });
      await http()
        .post('/p2p/invoice/create')
        .set(web)
        .send({ amount: 10 })
        .expect(200);
    });

    it('is off by default; without one the web app can read but not send', async () => {
      const web = await webSession();
      const res = await http().get('/passkey').set(web).expect(200);
      expect(res.body).toEqual({
        enabled: false,
        unlocked: true,
        available: true,
        lock_on_open: false,
        passkeys: [],
      });
      await removeBank(web).expect(404);
      const send = await http()
        .post('/p2p/send')
        .set(web)
        .send(sendBody)
        .expect(403);
      expect(send.body.code).toBe('passkey_setup_required');
      const options = await http()
        .post('/passkey/approve/options')
        .set(web)
        .send(sendAction())
        .expect(403);
      expect(options.body.code).toBe('passkey_setup_required');
      await http().get('/passkey').expect(401);
    });

    it('registers a passkey bound to the RP ID, storing only its public key', async () => {
      const web = await webSession();
      const options = await http()
        .post('/passkey/register/options')
        .set(web)
        .expect(200);
      expect(options.body.rp).toEqual({ id: RP_ID, name: 'Bitcoin Deepa' });
      expect(options.body.authenticatorSelection.userVerification).toBe(
        'required',
      );
      // The user handle isn't the Telegram id
      expect(
        Buffer.from(options.body.user.id, 'base64url').toString(),
      ).not.toContain(USER);

      const key = softPasskey(RP_ID);
      const res = await http()
        .post('/passkey/register')
        .set(web)
        .send({ response: key.create(options.body, ORIGIN), name: 'MacBook' })
        .expect(200);
      expect(res.body).toMatchObject({ enabled: true, unlocked: true });
      expect(res.body.passkeys).toEqual([
        expect.objectContaining({ name: 'MacBook', last_used_at: null }),
      ]);
      const row = await ctx
        .knex('user_passkey')
        .where({ user_id: USER })
        .first();
      expect(row.credential_id).toBe(key.credentialId);
      expect(Buffer.isBuffer(row.public_key)).toBe(true);

      // The challenge was used up: the same response can't register twice
      const replay = await http()
        .post('/passkey/register')
        .set(web)
        .send({ response: key.create(options.body, ORIGIN) })
        .expect(400);
      expect(replay.body.code).toBe('challenge_expired');
    });

    it('refuses a response from another origin or for another challenge', async () => {
      const web = await webSession();
      const key = softPasskey(RP_ID);
      let options = await http()
        .post('/passkey/register/options')
        .set(web)
        .expect(200);
      const phishing = await http()
        .post('/passkey/register')
        .set(web)
        .send({ response: key.create(options.body, 'https://evil.test') })
        .expect(400);
      expect(phishing.body.code).toBe('passkey_not_verified');

      options = await http()
        .post('/passkey/register/options')
        .set(web)
        .expect(200);
      const forged = await http()
        .post('/passkey/register')
        .set(web)
        .send({
          response: key.create({ challenge: 'bm90LXRoaXMtb25l' }, ORIGIN),
        })
        .expect(400);
      expect(forged.body.code).toBe('passkey_not_verified');
      expect(await ctx.knex('user_passkey').count('* as n').first()).toEqual({
        n: '0',
      });
    });

    it('locks other web sessions until they unlock; gated routes answer 403 passkey_required', async () => {
      const laptop = await webSession();
      const browser = await webSession();
      const { key } = await register(laptop);

      // The session that registered stays unlocked
      await removeBank(laptop).expect(404);

      const status = await http().get('/passkey').set(browser).expect(200);
      expect(status.body).toMatchObject({ enabled: true, unlocked: false });
      const refused = await removeBank(browser).expect(403);
      expect(refused.body.code).toBe('passkey_required');
      // Reads still work
      await http().get('/user/me').set(browser).expect(200);

      const unlocked = await unlock(browser, key);
      expect(unlocked.body.unlocked).toBe(true);
      await removeBank(browser).expect(404);
      const row = await ctx
        .knex('user_passkey')
        .where({ user_id: USER })
        .first();
      expect(Number(row.counter)).toBe(1);
      expect(row.last_used_at).not.toBeNull();
    });

    it('never locks the Mini App, which also cannot manage passkeys or needs approvals', async () => {
      const web = await webSession();
      await register(web);

      await http().post('/p2p/send').set(miniApp()).send(sendBody).expect(200);
      await removeBank(miniApp()).expect(404);
      const status = await http().get('/passkey').set(miniApp()).expect(200);
      expect(status.body).toMatchObject({
        enabled: true,
        unlocked: true,
        available: false,
      });
      const refused = await http()
        .post('/passkey/register/options')
        .set(miniApp())
        .expect(403);
      expect(refused.body.code).toBe('passkey_unavailable');
    });

    it('locks again once the unlock is older than the TTL', async () => {
      const web = await webSession();
      await register(web);
      await ctx
        .knex('user_session')
        .where({ user_id: USER, kind: 'web' })
        .update({ unlocked_at: new Date(Date.now() - UNLOCK_TTL_MS - 1000) });
      const res = await removeBank(web).expect(403);
      expect(res.body.code).toBe('passkey_required');
    });

    it("refuses another member's passkey, a reused challenge and a wrong RP", async () => {
      const mine = await webSession();
      const theirs = await webSession(OTHER_USER);
      await register(mine);
      const { key: otherKey } = await register(theirs);

      const browser = await webSession();
      const options = await http()
        .post('/passkey/unlock/options')
        .set(browser)
        .expect(200);
      await http()
        .post('/passkey/unlock')
        .set(browser)
        .send({ response: otherKey.get(options.body, ORIGIN) })
        .expect(400);

      // The challenge is gone after one try, even a failed one
      const again = await http()
        .post('/passkey/unlock')
        .set(browser)
        .send({ response: otherKey.get(options.body, ORIGIN) })
        .expect(400);
      expect(again.body.code).toBe('challenge_expired');

      const { key } = await register(mine, 'second');
      const wrongRp = await http()
        .post('/passkey/unlock/options')
        .set(browser)
        .expect(200);
      await http()
        .post('/passkey/unlock')
        .set(browser)
        .send({
          response: key.get(wrongRp.body, ORIGIN, { rpId: 'evil.test' }),
        })
        .expect(400);
      await removeBank(browser).expect(403);
    });

    it('needs an unlocked session to add another passkey or remove one', async () => {
      const laptop = await webSession();
      const { key, status } = await register(laptop);
      const browser = await webSession();

      const add = await http()
        .post('/passkey/register/options')
        .set(browser)
        .expect(403);
      expect(add.body.code).toBe('passkey_required');
      const id = status.passkeys[0].id;
      await http().delete(`/passkey/${id}`).set(browser).expect(403);

      await unlock(browser, key);
      await register(browser, 'Phone');
      const list = await http().get('/passkey').set(browser).expect(200);
      expect(list.body.passkeys.map((p: { name: string }) => p.name)).toEqual([
        'Passkey',
        'Phone',
      ]);

      // Removing every passkey turns the lock off (and sending needs one again)
      for (const p of list.body.passkeys) {
        await http().delete(`/passkey/${p.id}`).set(browser).expect(200);
      }
      const other = await webSession();
      const off = await http().get('/passkey').set(other).expect(200);
      expect(off.body).toMatchObject({ enabled: false, unlocked: true });
      await removeBank(other).expect(404);
      const send = await http()
        .post('/p2p/send')
        .set(other)
        .send(sendBody)
        .expect(403);
      expect(send.body.code).toBe('passkey_setup_required');
    });

    it('does not unlock with a passkey removed while its assertion was being checked', async () => {
      const laptop = await webSession();
      const { key } = await register(laptop);
      const browser = await webSession();

      // The laptop removes the passkey (and holds the member's row) while the
      // browser's unlock is in flight
      const trx = await ctx.knex.transaction();
      await trx('user').where('id', USER).forNoKeyUpdate().first('id');
      await trx('user_passkey').where({ user_id: USER }).del();
      const pending = unlock(browser, key, 400);
      // wait until the unlock is blocked behind those locks
      for (let i = 0; i < 100; i++) {
        const [{ n }] = await ctx.knex
          .from('pg_stat_activity')
          .where({ wait_event_type: 'Lock' })
          .count<{ n: string }[]>('* as n');
        if (Number(n) > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await trx.commit();

      const res = await pending;
      expect(res.body.code).toBe('passkey_not_verified');
      // Only the laptop (which registered) is unlocked
      const unlocked = await ctx
        .knex('user_session')
        .where({ user_id: USER })
        .whereNotNull('unlocked_at')
        .count<{ n: string }[]>('* as n');
      expect(Number(unlocked[0].n)).toBe(1);
    });

    it('rechecks the limit and the lock when the passkey is stored', async () => {
      const web = await webSession();
      const { status } = await register(web);

      // Options were fine at 9; by the time the response arrives there are 10
      await ctx.knex('user_passkey').insert(
        Array.from({ length: 8 }, (_, i) => ({
          user_id: USER,
          credential_id: `filler-${i}`,
          public_key: Buffer.from('x'),
          name: `Filler ${i}`,
        })),
      );
      let key = softPasskey(RP_ID);
      let options = await http()
        .post('/passkey/register/options')
        .set(web)
        .expect(200);
      await ctx.knex('user_passkey').insert({
        user_id: USER,
        credential_id: 'filler-last',
        public_key: Buffer.from('x'),
        name: 'Filler last',
      });
      const full = await http()
        .post('/passkey/register')
        .set(web)
        .send({ response: key.create(options.body, ORIGIN) })
        .expect(400);
      expect(full.body.code).toBe('passkey_limit');
      await ctx.knex('user_passkey').where('name', 'like', 'Filler%').del();

      // The session locked after asking for options: storing is refused
      key = softPasskey(RP_ID);
      options = await http()
        .post('/passkey/register/options')
        .set(web)
        .expect(200);
      await ctx
        .knex('user_session')
        .where({ user_id: USER, kind: 'web' })
        .update({ unlocked_at: null });
      const locked = await http()
        .post('/passkey/register')
        .set(web)
        .send({ response: key.create(options.body, ORIGIN) })
        .expect(403);
      expect(locked.body.code).toBe('passkey_required');
      const list = await http().get('/passkey').set(miniApp()).expect(200);
      expect(list.body.passkeys.map((p: { id: string }) => p.id)).toEqual([
        status.passkeys[0].id,
      ]);
    });

    it('answers 400, not 500, for a response without a usable credential id', async () => {
      const web = await webSession();
      await register(web);
      const browser = await webSession();
      for (const id of [undefined, '', 42, { toString: null }, ['x']]) {
        const res = await http()
          .post('/passkey/unlock')
          .set(browser)
          .send({ response: { id, response: {} } })
          .expect(400);
        expect(res.body.code).toBe('passkey_not_verified');
      }
    });

    it('uses WEBAUTHN_RP_ID when set', async () => {
      process.env.WEBAUTHN_RP_ID = 'bitcoindeepa.test';
      const web = await webSession();
      const options = await http()
        .post('/passkey/register/options')
        .set(web)
        .expect(200);
      expect(options.body.rp.id).toBe('bitcoindeepa.test');
      const key = softPasskey('bitcoindeepa.test');
      await http()
        .post('/passkey/register')
        .set(web)
        .send({ response: key.create(options.body, ORIGIN) })
        .expect(200);
    });

    it('support can remove them with the admin key', async () => {
      const web = await webSession();
      await register(web);
      await http().post(`/passkey/admin-reset/${USER}`).expect(403);
      const res = await http()
        .post(`/passkey/admin-reset/${USER}`)
        .set('x-admin-key', process.env.ADMIN_API_KEY!)
        .expect(200);
      expect(res.body).toEqual({ removed: 1 });
      await http()
        .post(`/passkey/admin-reset/${USER}`)
        .set('x-admin-key', process.env.ADMIN_API_KEY!)
        .expect(404);
    });

    it('a legacy JWT can neither use passkeys nor spend once one is set', async () => {
      const legacy = { Authorization: `Bearer ${ctx.legacyTokenFor(USER)}` };
      const res = await http().get('/passkey').set(legacy).expect(403);
      expect(res.body.code).toBe('relogin_required');
      await register(await webSession());
      const bank = await removeBank(legacy).expect(403);
      expect(bank.body.code).toBe('relogin_required');
    });
  });

  describe('asking for the passkey when the app opens', () => {
    const settings = (auth: Record<string, string>, lockOnOpen: unknown) =>
      http()
        .patch('/passkey/settings')
        .set(auth)
        .send({ lock_on_open: lockOnOpen });

    it('is on once the first passkey is set, and the member can turn it off', async () => {
      const web = await webSession();
      const { status } = await register(web);
      expect(status.lock_on_open).toBe(true);

      const off = await settings(web, false).expect(200);
      expect(off.body).toMatchObject({
        enabled: true,
        unlocked: true,
        lock_on_open: false,
      });
      // Every session of the member sees the setting
      const other = await webSession();
      const seen = await http().get('/passkey').set(other).expect(200);
      expect(seen.body).toMatchObject({ lock_on_open: false, unlocked: false });

      const on = await settings(other, true).expect(200);
      expect(on.body.lock_on_open).toBe(true);
    });

    it('still needs an approval for each send, and an unlock for bank accounts, when off', async () => {
      const laptop = await webSession();
      const { key } = await register(laptop);
      await settings(laptop, false).expect(200);

      const browser = await webSession();
      const refused = await removeBank(browser).expect(403);
      expect(refused.body.code).toBe('passkey_required');
      const send = await http()
        .post('/p2p/send')
        .set(browser)
        .send(sendBody)
        .expect(403);
      expect(send.body.code).toBe('passkey_approval_required');

      const approval = await approve(browser, key, sendAction());
      await http()
        .post('/p2p/send')
        .set({ ...browser, ...approval })
        .send(sendBody)
        .expect(200);
    });

    it('needs an unlocked session to turn it off, not to turn it on', async () => {
      const laptop = await webSession();
      const { key } = await register(laptop);
      const browser = await webSession();

      const refused = await settings(browser, false).expect(403);
      expect(refused.body.code).toBe('passkey_required');
      await settings(browser, true).expect(200);

      await unlock(browser, key);
      await settings(browser, false).expect(200);
    });

    it('rechecks the session when turning it off, not the lock read at sign-in', async () => {
      const laptop = await webSession();
      await register(laptop);
      // A session that read as unlocked when it signed in, locked since then
      // (e.g. the member's first passkey was added meanwhile)
      const browser = await webSession();
      const row = await ctx
        .knex('user_session')
        .where({ token_hash: hashToken(browser.Authorization.slice(7)) })
        .first('id');
      const stale = {
        id: USER,
        sessionId: row.id as string,
        sessionKind: 'web' as const,
        locked: false,
      };
      const passkeys = ctx.app.get(PasskeyService);
      await expect(passkeys.setLockOnOpen(stale, false)).rejects.toMatchObject({
        response: { code: 'passkey_required' },
      });
      const user = await ctx
        .knex('user')
        .where({ id: USER })
        .first('passkey_lock_on_open');
      expect(user.passkey_lock_on_open).toBe(true);
    });

    it('turns on again when the member sets a passkey after removing them all', async () => {
      const web = await webSession();
      const { status } = await register(web);
      await settings(web, false).expect(200);
      await http()
        .delete(`/passkey/${status.passkeys[0].id}`)
        .set(web)
        .expect(200);

      const none = await http().get('/passkey').set(web).expect(200);
      expect(none.body.lock_on_open).toBe(false);
      const again = await register(web);
      expect(again.status.lock_on_open).toBe(true);
    });

    it('needs a passkey, a web session and a boolean', async () => {
      const web = await webSession();
      const none = await settings(web, true).expect(404);
      expect(none.body.code).toBe('passkey_not_set');

      await register(web);
      await settings(web, 'no').expect(400);
      await http().patch('/passkey/settings').set(web).send({}).expect(400);

      const mini = await settings(miniApp(), false).expect(403);
      expect(mini.body.code).toBe('passkey_unavailable');
    });
  });

  describe('approving sends and sale payments (web)', () => {
    it('sends with an approval for exactly that send, once', async () => {
      const web = await webSession();
      const { key } = await register(web);

      const missing = await http()
        .post('/p2p/send')
        .set(web)
        .send(sendBody)
        .expect(403);
      expect(missing.body.code).toBe('passkey_approval_required');
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();

      const approval = await approve(web, key, sendAction());
      await http()
        .post('/p2p/send')
        .set(web)
        .set(approval)
        .send(sendBody)
        .expect(200);
      expect(ctx.p2pBot.request).toHaveBeenCalledTimes(1);

      // Used up: the same approval can't send again
      const replay = await http()
        .post('/p2p/send')
        .set(web)
        .set(approval)
        .send(sendBody)
        .expect(403);
      expect(replay.body.code).toBe('passkey_approval_required');
      expect(ctx.p2pBot.request).toHaveBeenCalledTimes(1);
    });

    it('pays an invoice with an approval for exactly that invoice, once', async () => {
      const web = await webSession();
      const { key } = await register(web);
      const invoiceBody = {
        invoice: 'lnbc210u1pcoffee',
        idempotency_key: 'a1b2c3d4-e5f6',
      };
      const missing = await http()
        .post('/p2p/invoice/pay')
        .set(web)
        .send(invoiceBody)
        .expect(403);
      expect(missing.body.code).toBe('passkey_approval_required');

      // Approved for another invoice: refused
      const other = await approve(web, key, {
        action: 'p2p_invoice',
        ...invoiceBody,
        invoice: 'lnbc990u1pother',
      });
      await http()
        .post('/p2p/invoice/pay')
        .set(web)
        .set(other)
        .send(invoiceBody)
        .expect(403);
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();

      // A send's approval can't pay an invoice
      const send = await approve(web, key, sendAction());
      await http()
        .post('/p2p/invoice/pay')
        .set(web)
        .set(send)
        .send(invoiceBody)
        .expect(403);

      const approval = await approve(web, key, {
        action: 'p2p_invoice',
        ...invoiceBody,
      });
      await http()
        .post('/p2p/invoice/pay')
        .set(web)
        .set(approval)
        .send({ ...invoiceBody, invoice: 'lightning:LNBC210U1PCOFFEE' })
        .expect(200);
      expect(ctx.p2pBot.request).toHaveBeenCalledTimes(1);

      await http()
        .post('/p2p/invoice/pay')
        .set(web)
        .set(approval)
        .send(invoiceBody)
        .expect(403);
      expect(ctx.p2pBot.request).toHaveBeenCalledTimes(1);

      await http()
        .post('/passkey/approve/options')
        .set(web)
        .send({ action: 'p2p_invoice', idempotency_key: 'k1234567' })
        .expect(400);
    });

    it('matches the send however its numbers are written', async () => {
      const web = await webSession();
      const { key } = await register(web);
      const approval = await approve(web, key, sendAction());
      await http()
        .post('/p2p/send')
        .set(web)
        .set(approval)
        .send({ ...sendBody, amount: '1e3', to_telegram_id: `${OTHER_USER}.0` })
        .expect(200);
      expect(ctx.p2pBot.request).toHaveBeenCalledTimes(1);
    });

    it('refuses an approval for another amount, recipient or payment key', async () => {
      const web = await webSession();
      const { key } = await register(web);
      for (const changed of [
        { ...sendBody, amount: 99_000 },
        { ...sendBody, to_telegram_id: 100000099 },
        { ...sendBody, idempotency_key: 'another-payment' },
      ]) {
        const approval = await approve(web, key, sendAction());
        const res = await http()
          .post('/p2p/send')
          .set(web)
          .set(approval)
          .send(changed)
          .expect(403);
        expect(res.body.code).toBe('passkey_approval_required');
      }
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
    });

    it("refuses another member's passkey, a malformed header and a wrong origin", async () => {
      const web = await webSession();
      const { key } = await register(web);
      const { key: otherKey } = await register(await webSession(OTHER_USER));

      let options = await http()
        .post('/passkey/approve/options')
        .set(web)
        .send(sendAction())
        .expect(200);
      const foreign = Buffer.from(
        JSON.stringify(otherKey.get(options.body, ORIGIN)),
      ).toString('base64url');
      await http()
        .post('/p2p/send')
        .set(web)
        .set('X-Passkey-Assertion', foreign)
        .send(sendBody)
        .expect(400);

      await http()
        .post('/p2p/send')
        .set(web)
        .set('X-Passkey-Assertion', 'not-json')
        .send(sendBody)
        .expect(403);

      options = await http()
        .post('/passkey/approve/options')
        .set(web)
        .send(sendAction())
        .expect(200);
      const phished = Buffer.from(
        JSON.stringify(key.get(options.body, 'https://evil.test')),
      ).toString('base64url');
      await http()
        .post('/p2p/send')
        .set(web)
        .set('X-Passkey-Assertion', phished)
        .send(sendBody)
        .expect(400);
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
    });

    it('approves from a locked session too, and unlocks it', async () => {
      const laptop = await webSession();
      const { key } = await register(laptop);
      const browser = await webSession();
      await removeBank(browser).expect(403);

      const approval = await approve(browser, key, sendAction());
      await http()
        .post('/p2p/send')
        .set(browser)
        .set(approval)
        .send(sendBody)
        .expect(200);
      await removeBank(browser).expect(404);
    });

    it('needs an approval for that order to pay a sale', async () => {
      const web = await webSession();
      const { key } = await register(web);
      const orderId = randomUUID();

      const missing = await http()
        .post(`/sell/orders/${orderId}/pay`)
        .set(web)
        .expect(403);
      expect(missing.body.code).toBe('passkey_approval_required');

      const forOther = await approve(web, key, {
        action: 'sell_pay',
        order_id: randomUUID(),
      });
      await http()
        .post(`/sell/orders/${orderId}/pay`)
        .set(web)
        .set(forOther)
        .expect(403);

      // The right approval gets past the guard (no such order: 404)
      const approval = await approve(web, key, {
        action: 'sell_pay',
        order_id: orderId,
      });
      await http()
        .post(`/sell/orders/${orderId}/pay`)
        .set(web)
        .set(approval)
        .expect(404);

      // The Mini App pays without one
      await http()
        .post(`/sell/orders/${orderId}/pay`)
        .set(miniApp())
        .expect(404);
    });

    it("binds a send's approval to the tab's wallet, and shows it", async () => {
      const web = await webSession();
      const { key } = await register(web);
      // Their own Telegram wallet and a second Telegram account's
      await ctx
        .knex('member_wallet')
        .insert({ user_id: USER, kind: 'telegram', telegram_id: USER })
        .onConflict(ctx.knex.raw('(telegram_id) WHERE closed_at IS NULL'))
        .ignore();
      const own = await ctx
        .knex('member_wallet')
        .where({ telegram_id: USER })
        .whereNull('closed_at')
        .first<{ id: string }>('id');
      const [second] = await ctx
        .knex('member_wallet')
        .insert({ user_id: USER, kind: 'telegram', telegram_id: '100000071' })
        .returning<{ id: string }[]>('id');
      const tabA = { ...web, 'X-Wallet-Id': own.id };
      const tabB = { ...web, 'X-Wallet-Id': second.id };

      // Approved in tab A, for A's wallet; the sheet names it
      const options = await http()
        .post('/passkey/approve/options')
        .set(tabA)
        .send(sendAction())
        .expect(200);
      expect(options.body.wallet).toEqual({
        id: own.id,
        kind: 'telegram',
        label: 'Telegram',
      });
      const approval = {
        'X-Passkey-Assertion': Buffer.from(
          JSON.stringify(key.get(options.body, ORIGIN)),
        ).toString('base64url'),
      };

      // The same approval can't send from wallet B
      const moved = await http()
        .post('/p2p/send')
        .set(tabB)
        .set(approval)
        .send(sendBody)
        .expect(403);
      expect(moved.body.code).toBe('passkey_approval_required');
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();

      // Tab B's own approval sends from B
      const fresh = await approve(tabB, key, sendAction());
      await http()
        .post('/p2p/send')
        .set(tabB)
        .set(fresh)
        .send(sendBody)
        .expect(200);
      expect(ctx.p2pBot.request.mock.calls[0][2]).toEqual({
        kind: 'user',
        userId: accountIdForTelegramId('100000071'),
      });

      // A sale's approval sheet names the sale's own wallet (none: unknown)
      const sale = await http()
        .post('/passkey/approve/options')
        .set(web)
        .send({ action: 'sell_pay', order_id: randomUUID() })
        .expect(200);
      expect(sale.body.wallet).toBeNull();
    });

    it('validates the approval request', async () => {
      const web = await webSession();
      await register(web);
      await http()
        .post('/passkey/approve/options')
        .set(web)
        .send({ action: 'p2p_send', amount: 1000 })
        .expect(400);
      await http()
        .post('/passkey/approve/options')
        .set(web)
        .send({ action: 'withdraw_everything' })
        .expect(400);
      const mini = await http()
        .post('/passkey/approve/options')
        .set(miniApp())
        .send(sendAction())
        .expect(403);
      expect(mini.body.code).toBe('passkey_unavailable');
    });
  });

  describe('signing in with a passkey (web)', () => {
    const signIn = async (key: SoftPasskey, origin = ORIGIN) => {
      const start = await http().post('/auth/passkey/options').expect(200);
      expect(start.body.options.rpId).toBe(RP_ID);
      expect(start.body.options.allowCredentials ?? []).toEqual([]);
      const response = key.get(start.body.options, origin);
      return {
        attempt: start.body.attempt_id as string,
        response,
        res: await http()
          .post('/auth/passkey/login')
          .send({ attempt_id: start.body.attempt_id, response }),
      };
    };
    const sessionCookie = (res: request.Response) =>
      ([] as string[])
        .concat(res.headers['set-cookie'] ?? [])
        .find((c) => c.startsWith('sid='))
        ?.split(';')[0];

    it('keeps working across the re-key: same user handle, signs in as the account ID', async () => {
      const handle = createHash('sha256')
        .update(`bdb-user:${OTHER_USER}`)
        .digest('base64url');
      const before = await http()
        .post('/passkey/register/options')
        .set(await webSession(OTHER_USER))
        .expect(200);
      expect(before.body.user.id).toBe(handle);
      const { key } = await register(await webSession(OTHER_USER));

      await rekeyMember(ctx.knex, OTHER_USER, { execute: true });
      const accountId = accountIdForTelegramId(OTHER_USER);
      const { res } = await signIn(key);
      expect(res.status).toBe(200);
      // `telegram_id` is the member id under its old name
      expect(res.body).toEqual({ user: { telegram_id: accountId } });
      // A second passkey gets the same handle as the first
      const unlocked = await webSession(accountId);
      await unlock(unlocked, key);
      const after = await http()
        .post('/passkey/register/options')
        .set(unlocked)
        .expect(200);
      expect(after.body.user.id).toBe(handle);
    });

    it("starts an unlocked web session for the passkey's owner", async () => {
      const { key } = await register(await webSession(OTHER_USER));
      const { res } = await signIn(key);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ user: { telegram_id: OTHER_USER } });
      const cookie = sessionCookie(res);
      expect(cookie).toBeDefined();

      const me = await http()
        .get('/auth/me')
        .set('Cookie', cookie!)
        .expect(200);
      expect(me.body).toMatchObject({
        user: { telegram_id: OTHER_USER },
        session: { kind: 'web' },
      });
      const status = await http()
        .get('/passkey')
        .set('Cookie', cookie!)
        .expect(200);
      expect(status.body).toMatchObject({ enabled: true, unlocked: true });
      // Unlocked: the lock-gated routes work (writes need the app's Origin)
      await http()
        .delete(`/bank-accounts/${randomUUID()}`)
        .set('Cookie', cookie!)
        .set('Origin', ORIGIN)
        .expect(404);
    });

    it('uses each attempt once', async () => {
      const { key } = await register(await webSession());
      const { attempt, response, res } = await signIn(key);
      expect(res.status).toBe(200);
      const again = await http()
        .post('/auth/passkey/login')
        .send({ attempt_id: attempt, response })
        .expect(400);
      expect(again.body.code).toBe('challenge_expired');
    });

    it("refuses a passkey we don't know, another origin, or a bad request", async () => {
      await register(await webSession());
      const stranger = softPasskey(RP_ID);
      const unknown = await signIn(stranger);
      expect(unknown.res.status).toBe(400);
      expect(unknown.res.body.code).toBe('passkey_not_verified');
      expect(sessionCookie(unknown.res)).toBeUndefined();

      const { key } = await register(await webSession(OTHER_USER));
      const phished = await signIn(key, 'https://evil.test');
      expect(phished.res.status).toBe(400);
      expect(sessionCookie(phished.res)).toBeUndefined();

      await http()
        .post('/auth/passkey/login')
        .send({ attempt_id: 'nope', response: {} })
        .expect(400);
      const expired = await http()
        .post('/auth/passkey/login')
        .send({ attempt_id: randomUUID(), response: { id: key.credentialId } })
        .expect(400);
      expect(expired.body.code).toBe('challenge_expired');
    });

    it('is unavailable without APP_URL', async () => {
      delete process.env.APP_URL;
      const res = await http().post('/auth/passkey/options').expect(503);
      expect(res.body.code).toBe('passkey_unavailable');
    });
  });
});
