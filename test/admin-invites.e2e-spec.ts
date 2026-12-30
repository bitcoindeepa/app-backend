import * as request from 'supertest';
import type { App } from 'supertest/types';
import { ADMIN_AUTH_BASE_PATH } from '../src/modules/admin/auth/admin-auth.constants';
import { SYSTEM_ROLE_IDS } from '../src/modules/admin/iam/iam.constants';
import {
  createTestApp,
  lastEmailLink,
  resetData,
  TestContext,
} from './support/test-app';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';

interface InviteView {
  id: string;
  email: string;
  name: string;
  roleName: string;
  invitedBy: string | null;
  expired: boolean;
  emailSent: boolean;
  link: string | null;
}

const tokenOf = (link: string) => new URL(link).searchParams.get('token')!;

describe('Admin invites and password reset (e2e)', () => {
  let ctx: TestContext;
  let cookies: string[];
  const server = () => ctx.app.getHttpServer() as App;
  const me = {
    get: (url: string) =>
      request(server())
        .get(url)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies),
    post: (url: string, body: object = {}) =>
      request(server())
        .post(url)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies)
        .send(body),
    delete: (url: string) =>
      request(server())
        .delete(url)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies),
  };
  // The invitee has no session
  const anon = (url: string, body: object) =>
    request(server()).post(url).set('Origin', ADMIN_ORIGIN).send(body);
  const signIn = (email: string, password: string) =>
    anon(`${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { email, password });

  const invite = {
    email: ' New.Admin@Example.com ',
    name: ' New Admin ',
    roleId: SYSTEM_ROLE_IDS.support,
  };
  const PASSWORD = 'a-brand-new-password';

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    await resetData(ctx);
    cookies = await signInAdmin(ctx);
  });

  describe('invites', () => {
    it('emails an invite; accepting it creates the admin with the role', async () => {
      const res = await me.post('/admin/iam/invites', invite).expect(201);
      expect(res.body).toMatchObject({
        email: 'new.admin@example.com',
        name: 'New Admin',
        roleName: 'Support',
        invitedBy: 'Admin',
        expired: false,
        emailSent: true,
        link: null,
      });
      const link = lastEmailLink(ctx, 'new.admin@example.com');
      expect(link).toMatch(/^http:\/\/localhost:5173\/accept-invite\?token=/);

      const list = await me.get('/admin/iam/invites').expect(200);
      expect((list.body as InviteView[]).map((i) => i.email)).toEqual([
        'new.admin@example.com',
      ]);

      const token = tokenOf(link);
      const preview = await anon('/admin/invites/lookup', { token }).expect(
        200,
      );
      expect(preview.body).toEqual({
        email: 'new.admin@example.com',
        name: 'New Admin',
        roleName: 'Support',
      });

      await anon('/admin/invites/accept', { token, password: 'short' }).expect(
        400,
      );
      await anon('/admin/invites/accept', { token, password: PASSWORD })
        .expect(200)
        .expect({ email: 'new.admin@example.com' });

      // Signed in with the role; the link is spent and the invite gone
      const session = await signIn('new.admin@example.com', PASSWORD).expect(
        200,
      );
      const meRes = await request(server())
        .get('/admin/me')
        .set('Cookie', session.headers['set-cookie'] as unknown as string[])
        .expect(200);
      expect(meRes.body).toMatchObject({ role: 'Support' });
      await anon('/admin/invites/accept', { token, password: PASSWORD }).expect(
        404,
      );
      expect((await me.get('/admin/iam/invites')).body).toEqual([]);
    });

    it('returns the link to pass on when the email is not sent', async () => {
      ctx.email.send.mockResolvedValue(false);
      const res = await me.post('/admin/iam/invites', invite).expect(201);
      const body = res.body as InviteView;
      expect(body.emailSent).toBe(false);
      expect(body.link).toMatch(/\/accept-invite\?token=/);
      await anon('/admin/invites/lookup', {
        token: tokenOf(body.link!),
      }).expect(200);
    });

    it('also returns the link when Resend fails', async () => {
      ctx.email.send.mockRejectedValue(new Error('Resend down'));
      const res = await me.post('/admin/iam/invites', invite).expect(201);
      expect((res.body as InviteView).link).toMatch(/\/accept-invite/);
    });

    it('refuses an existing admin, a second open invite and bad input', async () => {
      await me
        .post('/admin/iam/invites', { ...invite, email: 'ADMIN@example.com' })
        .expect(409);
      await me.post('/admin/iam/invites', invite).expect(201);
      await me
        .post('/admin/iam/invites', {
          ...invite,
          email: 'new.admin@EXAMPLE.com',
        })
        .expect(409);
      await me
        .post('/admin/iam/invites', { ...invite, email: 'nope' })
        .expect(400);
      await me
        .post('/admin/iam/invites', {
          ...invite,
          email: 'other@example.com',
          roleId: '11111111-1111-4111-8111-111111111111',
        })
        .expect(400);
    });

    it('resending replaces the link; revoking kills it', async () => {
      const created = await me.post('/admin/iam/invites', invite).expect(201);
      const id = (created.body as InviteView).id;
      const first = tokenOf(lastEmailLink(ctx, 'new.admin@example.com'));

      await me.post(`/admin/iam/invites/${id}/resend`).expect(200);
      const second = tokenOf(lastEmailLink(ctx, 'new.admin@example.com'));
      expect(second).not.toBe(first);
      await anon('/admin/invites/lookup', { token: first }).expect(404);
      await anon('/admin/invites/lookup', { token: second }).expect(200);

      await me.delete(`/admin/iam/invites/${id}`).expect(200);
      await anon('/admin/invites/lookup', { token: second }).expect(404);
      await me.delete(`/admin/iam/invites/${id}`).expect(404);
      // Revoked: the email can be invited again
      await me.post('/admin/iam/invites', invite).expect(201);
    });

    it('refuses an expired link until it is resent', async () => {
      const created = await me.post('/admin/iam/invites', invite).expect(201);
      const id = (created.body as InviteView).id;
      const token = tokenOf(lastEmailLink(ctx, 'new.admin@example.com'));
      await ctx
        .knex('admin_invite')
        .where({ id })
        .update({ expires_at: new Date(Date.now() - 1000) });

      await anon('/admin/invites/accept', { token, password: PASSWORD }).expect(
        410,
      );
      const list = await me.get('/admin/iam/invites').expect(200);
      expect((list.body as InviteView[])[0].expired).toBe(true);

      await me.post(`/admin/iam/invites/${id}/resend`).expect(200);
      await anon('/admin/invites/accept', {
        token: tokenOf(lastEmailLink(ctx, 'new.admin@example.com')),
        password: PASSWORD,
      }).expect(200);
    });

    it('needs iam write to invite, and blocks deleting a role with open invites', async () => {
      const support = await signInAdmin(ctx, {
        email: 'support@example.com',
        roleId: SYSTEM_ROLE_IDS.support,
      });
      await request(server())
        .post('/admin/iam/invites')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', support)
        .send(invite)
        .expect(403);

      const role = await me
        .post('/admin/iam/roles', { name: 'Temp', permissions: {} })
        .expect(201);
      const roleId = (role.body as { id: string }).id;
      const created = await me
        .post('/admin/iam/invites', { ...invite, roleId })
        .expect(201);
      await me.delete(`/admin/iam/roles/${roleId}`).expect(409);
      await me
        .delete(`/admin/iam/invites/${(created.body as InviteView).id}`)
        .expect(200);
      await me.delete(`/admin/iam/roles/${roleId}`).expect(200);
    });
    it("closes an invite whose email became an admin, so it can't block a new one", async () => {
      await me.post('/admin/iam/invites', invite).expect(201);
      const token = tokenOf(lastEmailLink(ctx, 'new.admin@example.com'));
      await signInAdmin(ctx, { email: 'new.admin@example.com' });
      await anon('/admin/invites/accept', { token, password: PASSWORD }).expect(
        409,
      );
      await anon('/admin/invites/lookup', { token }).expect(404);
      const list = await me.get('/admin/iam/invites').expect(200);
      expect(list.body).toEqual([]);
    });

    it('stamps updated_at on every change', async () => {
      const created = await me.post('/admin/iam/invites', invite).expect(201);
      const id = (created.body as InviteView).id;
      const before = await ctx
        .knex('admin_invite')
        .where({ id })
        .first<{ updated_at: Date }>('updated_at');
      await ctx
        .knex('admin_invite')
        .where({ id })
        .update({ updated_at: new Date('2020-01-01') });
      await me.delete(`/admin/iam/invites/${id}`).expect(200);
      const after = await ctx
        .knex('admin_invite')
        .where({ id })
        .first<{ updated_at: Date }>('updated_at');
      expect(after.updated_at.getTime()).toBeGreaterThanOrEqual(
        before.updated_at.getTime(),
      );
    });

    it("doesn't let iam write invite above itself, or resend or revoke such an invite", async () => {
      const role = await me
        .post('/admin/iam/roles', {
          name: 'Admin manager',
          permissions: { iam: { write: true }, member: { read: true } },
        })
        .expect(201);
      const managerRoleId = (role.body as { id: string }).id;
      const manager = await signInAdmin(ctx, {
        email: 'manager@example.com',
        roleId: managerRoleId,
      });
      const as = (method: 'post' | 'delete', url: string, body?: object) =>
        request(server())
          [method](url)
          .set('Origin', ADMIN_ORIGIN)
          .set('Cookie', manager)
          .send(body);

      await as('post', '/admin/iam/invites', {
        ...invite,
        roleId: SYSTEM_ROLE_IDS.superAdmin,
      }).expect(403);
      // Support reads transactions, which the manager can't
      await as('post', '/admin/iam/invites', invite).expect(403);
      await as('post', '/admin/iam/invites', {
        ...invite,
        roleId: managerRoleId,
      }).expect(201);

      // A Super Admin invite: a resend would hand the manager the new link
      ctx.email.send.mockResolvedValue(false);
      const sup = await me
        .post('/admin/iam/invites', {
          ...invite,
          email: 'super@example.com',
          roleId: SYSTEM_ROLE_IDS.superAdmin,
        })
        .expect(201);
      const supId = (sup.body as InviteView).id;
      await as('post', `/admin/iam/invites/${supId}/resend`).expect(403);
      await as('delete', `/admin/iam/invites/${supId}`).expect(403);
      await me.post(`/admin/iam/invites/${supId}/resend`).expect(200);
    });
  });

  describe('password reset', () => {
    const requestReset = (email: string) =>
      anon(`${ADMIN_AUTH_BASE_PATH}/request-password-reset`, {
        email,
        redirectTo: `${ADMIN_ORIGIN}/reset-password`,
      });

    it('emails a link that sets a new password and signs out everywhere', async () => {
      await requestReset('admin@example.com').expect(200);
      const link = lastEmailLink(ctx, 'admin@example.com');
      expect(link).toMatch(/^http:\/\/localhost:5173\/reset-password\?token=/);

      await anon(`${ADMIN_AUTH_BASE_PATH}/reset-password`, {
        token: tokenOf(link),
        newPassword: PASSWORD,
      }).expect(200);

      // Old session gone, old password refused, new one works
      await me.get('/admin/me').expect(401);
      await signIn('admin@example.com', 'correct-horse-battery').expect(401);
      await signIn('admin@example.com', PASSWORD).expect(200);
      // The link works once
      await anon(`${ADMIN_AUTH_BASE_PATH}/reset-password`, {
        token: tokenOf(link),
        newPassword: 'yet-another-password',
      }).expect(400);
    });

    it('answers the same for an unknown or deactivated admin, without emailing', async () => {
      await requestReset('nobody@example.com').expect(200);
      await signInAdmin(ctx, { email: 'gone@example.com' });
      await ctx
        .knex('admin_user')
        .where({ email: 'gone@example.com' })
        .update({ banned: true });
      await requestReset('gone@example.com').expect(200);
      expect(ctx.email.send).not.toHaveBeenCalled();
    });

    it('answers the same when the email fails', async () => {
      ctx.email.send.mockRejectedValue(new Error('Resend down'));
      await requestReset('admin@example.com').expect(200);
    });
  });
});
