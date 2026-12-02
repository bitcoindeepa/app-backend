import * as request from 'supertest';
import type { App } from 'supertest/types';
import { ADMIN_AUTH_BASE_PATH } from '../src/modules/admin/auth/admin-auth.constants';
import { SYSTEM_ROLE_IDS } from '../src/modules/admin/iam/iam.constants';
import { createTestApp, resetData, TestContext } from './support/test-app';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';

interface AdminView {
  id: string;
  email: string;
  active: boolean;
  roleId: string | null;
  roleName: string | null;
}
interface RoleView {
  id: string;
  name: string;
  isSystem: boolean;
  isSuperAdmin: boolean;
  adminCount: number;
  permissions: Record<string, { read: boolean; write: boolean }>;
}

describe('Admin IAM and RBAC (e2e)', () => {
  let ctx: TestContext;
  let cookies: string[];
  const server = () => ctx.app.getHttpServer() as App;
  const as = (c: string[]) => ({
    get: (url: string) =>
      request(server()).get(url).set('Origin', ADMIN_ORIGIN).set('Cookie', c),
    post: (url: string, body: object = {}) =>
      request(server())
        .post(url)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', c)
        .send(body),
    patch: (url: string, body: object) =>
      request(server())
        .patch(url)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', c)
        .send(body),
    delete: (url: string) =>
      request(server())
        .delete(url)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', c),
  });
  const me = () => as(cookies);
  const newAdmin = {
    email: ' New.Admin@Example.com ',
    name: ' New Admin ',
    password: 'another-long-password',
    roleId: SYSTEM_ROLE_IDS.support,
  };
  const adminId = async (email: string) =>
    (await ctx.knex('admin_user').where({ email }).first<{ id: string }>('id'))
      .id;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    await resetData(ctx);
    cookies = await signInAdmin(ctx);
  });

  describe('admins', () => {
    it('creates an admin with a role who can then sign in', async () => {
      const res = await me().post('/admin/iam/users', newAdmin).expect(201);
      expect(res.body).toMatchObject({
        email: 'new.admin@example.com',
        name: 'New Admin',
        active: true,
        roleId: SYSTEM_ROLE_IDS.support,
        roleName: 'Support',
      });

      const list = await me().get('/admin/iam/users').expect(200);
      expect(
        (list.body as AdminView[]).map((a) => [a.email, a.roleName]),
      ).toEqual([
        ['admin@example.com', 'Super Admin'],
        ['new.admin@example.com', 'Support'],
      ]);

      await request(server())
        .post(`${ADMIN_AUTH_BASE_PATH}/sign-in/email`)
        .set('Origin', ADMIN_ORIGIN)
        .send({ email: 'new.admin@example.com', password: newAdmin.password })
        .expect(200);
    });

    it('refuses a duplicate email, bad input and an unknown role', async () => {
      await me()
        .post('/admin/iam/users', { ...newAdmin, email: 'ADMIN@example.com' })
        .expect(409);
      await me()
        .post('/admin/iam/users', { ...newAdmin, password: 'short' })
        .expect(400);
      await me()
        .post('/admin/iam/users', { ...newAdmin, email: 'not-an-email' })
        .expect(400);
      await me()
        .post('/admin/iam/users', {
          ...newAdmin,
          roleId: '11111111-1111-4111-8111-111111111111',
        })
        .expect(400);
    });

    it("doesn't let an admin change their own role or deactivate themselves", async () => {
      const id = await adminId('admin@example.com');
      await me()
        .patch(`/admin/iam/users/${id}/role`, {
          roleId: SYSTEM_ROLE_IDS.support,
        })
        .expect(403);
      await me()
        .patch(`/admin/iam/users/${id}/active`, { active: false })
        .expect(403);
    });

    it('keeps at least one active Super Admin', async () => {
      // A custom role that may manage admins, without being Super Admin
      const manager = await me()
        .post('/admin/iam/roles', {
          name: 'Admin manager',
          permissions: { iam: { write: true } },
        })
        .expect(201);
      const other = await signInAdmin(ctx, {
        email: 'other@example.com',
        roleId: (manager.body as RoleView).id,
      });
      const superId = await adminId('admin@example.com');

      // admin@example.com is the only Super Admin
      await as(other)
        .patch(`/admin/iam/users/${superId}/role`, {
          roleId: SYSTEM_ROLE_IDS.admin,
        })
        .expect(409);
      await as(other)
        .patch(`/admin/iam/users/${superId}/active`, { active: false })
        .expect(409);

      // With a second Super Admin, either change is fine
      await signInAdmin(ctx, { email: 'second@example.com' });
      await as(other)
        .patch(`/admin/iam/users/${superId}/role`, {
          roleId: SYSTEM_ROLE_IDS.admin,
        })
        .expect(200);
    });

    it('deactivating signs the admin out and blocks sign-in until reactivated', async () => {
      const other = await signInAdmin(ctx, {
        email: 'other@example.com',
        roleId: SYSTEM_ROLE_IDS.support,
      });
      const otherId = await adminId('other@example.com');
      await as(other).get('/admin/members').expect(200);

      const res = await me()
        .patch(`/admin/iam/users/${otherId}/active`, { active: false })
        .expect(200);
      expect((res.body as AdminView).active).toBe(false);
      await as(other).get('/admin/members').expect(401);
      await request(server())
        .post(`${ADMIN_AUTH_BASE_PATH}/sign-in/email`)
        .set('Origin', ADMIN_ORIGIN)
        .send({ email: 'other@example.com', password: 'correct-horse-battery' })
        .expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));

      await me()
        .patch(`/admin/iam/users/${otherId}/active`, { active: true })
        .expect(200);
      await request(server())
        .post(`${ADMIN_AUTH_BASE_PATH}/sign-in/email`)
        .set('Origin', ADMIN_ORIGIN)
        .send({ email: 'other@example.com', password: 'correct-horse-battery' })
        .expect(200);
    });
  });

  describe('permissions', () => {
    it('lets a role read only what it grants', async () => {
      const support = await signInAdmin(ctx, {
        email: 'support@example.com',
        roleId: SYSTEM_ROLE_IDS.support,
      });
      await as(support).get('/admin/members').expect(200);
      await as(support).get('/admin/transactions').expect(200);
      await as(support).get('/admin/audit-log').expect(403);
      await as(support).get('/admin/iam/users').expect(403);
      // read-only on bank reviews: approving is a write
      await as(support)
        .post(
          '/admin/bank-reviews/11111111-1111-4111-8111-111111111111/reject',
          { reason: 'no' },
        )
        .expect(403);
    });

    it('gives an admin without a role nothing but their profile', async () => {
      const none = await signInAdmin(ctx, {
        email: 'none@example.com',
        roleId: null,
      });
      await as(none).get('/admin/members').expect(403);
      await as(none).get('/admin/analytics/summary').expect(403);
      const res = await as(none).get('/admin/me').expect(200);
      expect(res.body).toMatchObject({
        email: 'none@example.com',
        role: null,
        isSuperAdmin: false,
        permissions: { member: { read: false, write: false } },
      });
    });

    it('returns the role and permissions on /admin/me', async () => {
      const res = await me().get('/admin/me').expect(200);
      expect(res.body).toMatchObject({
        role: 'Super Admin',
        roleId: SYSTEM_ROLE_IDS.superAdmin,
        isSuperAdmin: true,
        permissions: { iam: { read: true, write: true } },
      });
      expect(
        (res.body as { features: { key: string }[] }).features.map(
          (f) => f.key,
        ),
      ).toContain('mcp');
    });

    it("turns off Better Auth's own admin routes", async () => {
      await request(server())
        .post(`${ADMIN_AUTH_BASE_PATH}/admin/set-role`)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies)
        .send({ userId: 'x', role: 'admin' })
        .expect(404);
      await request(server())
        .get(`${ADMIN_AUTH_BASE_PATH}/admin/list-users`)
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies)
        .expect(404);
    });
  });

  describe('roles', () => {
    const create = (body: object) => me().post('/admin/iam/roles', body);

    it('lists the system roles first', async () => {
      const res = await me().get('/admin/iam/roles').expect(200);
      const roles = res.body as RoleView[];
      expect(roles.map((r) => r.name)).toEqual([
        'Super Admin',
        'Admin',
        'Bank Reviewer',
        'Support',
      ]);
      expect(roles[0]).toMatchObject({ isSuperAdmin: true, adminCount: 1 });
      expect(roles[1].permissions.iam).toEqual({ read: false, write: false });
    });

    it('creates, edits and deletes a custom role', async () => {
      const created = await create({
        name: ' Auditor ',
        description: 'Reads the log',
        permissions: { log: { read: true }, member: { write: true } },
      }).expect(201);
      const role = created.body as RoleView;
      expect(role).toMatchObject({ name: 'Auditor', isSystem: false });
      expect(role.permissions.log).toEqual({ read: true, write: false });
      expect(role.permissions.member).toEqual({ read: true, write: true });

      const updated = await me()
        .patch(`/admin/iam/roles/${role.id}`, {
          name: 'Log reader',
          permissions: { log: { read: true } },
        })
        .expect(200);
      expect((updated.body as RoleView).name).toBe('Log reader');
      expect((updated.body as RoleView).permissions.member).toEqual({
        read: false,
        write: false,
      });

      // An admin with the role gets exactly its permissions
      const reader = await signInAdmin(ctx, {
        email: 'reader@example.com',
        roleId: role.id,
      });
      await as(reader).get('/admin/audit-log').expect(200);
      await as(reader).get('/admin/members').expect(403);

      // In use: can't delete until nobody has it
      await me().delete(`/admin/iam/roles/${role.id}`).expect(409);
      await ctx
        .knex('admin_user')
        .where({ email: 'reader@example.com' })
        .update({ role_id: null });
      await me().delete(`/admin/iam/roles/${role.id}`).expect(200);
      await me().get(`/admin/iam/roles/${role.id}`).expect(404);
    });

    it('refuses duplicate names and unknown features', async () => {
      await create({ name: 'support', permissions: {} }).expect(409);
      await create({
        name: 'Odd',
        permissions: { nope: { read: true } },
      }).expect(400);
    });

    it('protects system roles', async () => {
      await me()
        .patch(`/admin/iam/roles/${SYSTEM_ROLE_IDS.superAdmin}`, {
          permissions: {},
        })
        .expect(403);
      await me()
        .patch(`/admin/iam/roles/${SYSTEM_ROLE_IDS.support}`, {
          name: 'Helpdesk',
        })
        .expect(403);
      await me()
        .delete(`/admin/iam/roles/${SYSTEM_ROLE_IDS.support}`)
        .expect(403);
    });
  });
});
