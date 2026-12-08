import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { KnexService } from '../../knex/knex.service';
import { type AdminAccess, emptyPermissionMap } from '../iam/admin-access';
import { AdminSessionGuard } from './admin-session.guard';
import type { AdminAuth } from './admin-auth.config';
import {
  ADMIN_FEATURE_KEY,
  ADMIN_PERMISSION_KEY,
  ADMIN_PUBLIC_KEY,
} from './admin-permission.decorator';

const mockLoadAdminAccess = jest.fn<Promise<AdminAccess>, unknown[]>();
jest.mock('../iam/admin-access', () => ({
  ...jest.requireActual<typeof import('../iam/admin-access')>(
    '../iam/admin-access',
  ),
  loadAdminAccess: (...args: unknown[]) => mockLoadAdminAccess(...args),
}));

const session = { user: { id: 'u1', role: 'admin', banned: false } };
const auth = {
  api: { getSession: jest.fn().mockResolvedValue(session) },
} as unknown as AdminAuth;

function access(
  grants: Partial<AdminAccess['permissions']> = {},
  isSuperAdmin = false,
): AdminAccess {
  return {
    roleId: 'r1',
    roleName: 'Role',
    isSuperAdmin,
    permissions: { ...emptyPermissionMap(), ...grants },
  };
}

function context(
  method: string,
  origin: string | undefined,
  metadata: Record<string, unknown>,
): ExecutionContext {
  const req = {
    method,
    headers: origin ? { origin } : {},
    header: (name: string) => (name === 'origin' ? origin : undefined),
  };
  const handler = () => undefined;
  for (const [key, value] of Object.entries(metadata)) {
    Reflect.defineMetadata(key, value, handler);
  }
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => handler,
    getClass: () => class {},
  } as unknown as ExecutionContext;
}

const ORIGIN = 'https://admin.example.com';
const member = { [ADMIN_FEATURE_KEY]: 'member' };

describe('AdminSessionGuard', () => {
  const guard = new AdminSessionGuard(auth, new Reflector(), {
    knex: {},
  } as unknown as KnexService);

  beforeEach(() => {
    process.env.ADMIN_APP_URL = ORIGIN;
    mockLoadAdminAccess.mockResolvedValue(
      access({ member: { read: true, write: true } }),
    );
  });

  it('lets reads through from any origin', async () => {
    await expect(
      guard.canActivate(context('GET', undefined, member)),
    ).resolves.toBe(true);
  });

  it('accepts a write from the dashboard origin', async () => {
    await expect(
      guard.canActivate(context('POST', ORIGIN, member)),
    ).resolves.toBe(true);
  });

  it.each([undefined, 'https://evil.example', 'https://t.me'])(
    'refuses a write from origin %s (CSRF)',
    async (origin) => {
      await expect(
        guard.canActivate(context('POST', origin, member)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  describe('permissions', () => {
    it('needs read for GET and write for other methods', async () => {
      mockLoadAdminAccess.mockResolvedValue(
        access({ member: { read: true, write: false } }),
      );
      await expect(
        guard.canActivate(context('GET', undefined, member)),
      ).resolves.toBe(true);
      await expect(
        guard.canActivate(context('POST', ORIGIN, member)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a feature the role has no grant for', async () => {
      await expect(
        guard.canActivate(
          context('GET', undefined, { [ADMIN_FEATURE_KEY]: 'iam' }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('uses an explicit @AdminPermission level', async () => {
      mockLoadAdminAccess.mockResolvedValue(
        access({ bank_review: { read: true, write: false } }),
      );
      await expect(
        guard.canActivate(
          context('GET', undefined, {
            [ADMIN_PERMISSION_KEY]: { feature: 'bank_review', level: 'write' },
          }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('lets Super Admin through any feature', async () => {
      mockLoadAdminAccess.mockResolvedValue(access({}, true));
      await expect(
        guard.canActivate(
          context('POST', ORIGIN, { [ADMIN_FEATURE_KEY]: 'iam' }),
        ),
      ).resolves.toBe(true);
    });

    it('lets any admin through @AdminPublic, even with no role', async () => {
      mockLoadAdminAccess.mockResolvedValue(access({}));
      await expect(
        guard.canActivate(
          context('GET', undefined, { [ADMIN_PUBLIC_KEY]: true }),
        ),
      ).resolves.toBe(true);
    });

    it('refuses a route that declares no permission (fail closed)', async () => {
      mockLoadAdminAccess.mockResolvedValue(access({}, true));
      await expect(
        guard.canActivate(context('GET', undefined, {})),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
