import * as request from 'supertest';
import type { AdminAuth } from '../../src/modules/admin/auth/admin-auth.config';
import {
  ADMIN_AUTH,
  ADMIN_AUTH_BASE_PATH,
} from '../../src/modules/admin/auth/admin-auth.constants';
import { SYSTEM_ROLE_IDS } from '../../src/modules/admin/iam/iam.constants';
import type { TestContext } from './test-app';

export const ADMIN_ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';

/**
 * Create an admin with an RBAC role (Super Admin by default) and sign in;
 * returns the session cookies.
 */
export async function signInAdmin(
  ctx: TestContext,
  {
    email = 'admin@example.com',
    roleId = SYSTEM_ROLE_IDS.superAdmin as string | null,
  }: { email?: string; roleId?: string | null } = {},
): Promise<string[]> {
  const { user } = await ctx.app.get<AdminAuth>(ADMIN_AUTH).api.createUser({
    body: { email, password: PASSWORD, name: 'Admin', role: 'admin' },
  });
  await ctx
    .knex('admin_user')
    .where({ id: user.id })
    .update({ role_id: roleId });
  const res = await request(ctx.app.getHttpServer())
    .post(`${ADMIN_AUTH_BASE_PATH}/sign-in/email`)
    .set('Origin', ADMIN_ORIGIN)
    .send({ email, password: PASSWORD })
    .expect(200);
  return res.headers['set-cookie'] as unknown as string[];
}
