import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import type { JSONWebKeySet } from 'jose';
import type { AdminAuth } from '../admin/auth/admin-auth.config';
import type { KnexService } from '../knex/knex.service';
import { McpAuthGuard, verifyMcpAccessToken } from './mcp-auth.guard';
import { importEsm } from '../../common/import-esm';
import {
  type AdminAccess,
  emptyPermissionMap,
  fullPermissionMap,
} from '../admin/iam/admin-access';

const withMcp: AdminAccess = {
  roleId: 'r1',
  roleName: 'Admin',
  isSuperAdmin: false,
  permissions: { ...emptyPermissionMap(), mcp: { read: true, write: false } },
};
const mockLoadAdminAccess = jest.fn<Promise<AdminAccess>, unknown[]>();
jest.mock('../admin/iam/admin-access', () => ({
  ...jest.requireActual<typeof import('../admin/iam/admin-access')>(
    '../admin/iam/admin-access',
  ),
  loadAdminAccess: (...args: unknown[]) => mockLoadAdminAccess(...args),
}));

const importJose = () => importEsm<typeof import('jose')>('jose');

const ISSUER = 'https://api.example.com/api/admin-auth';
const RESOURCE = 'https://api.example.com/mcp';
const CLIENT = 'claude-client';

let jwks: JSONWebKeySet;
let sign: (
  claims: Record<string, unknown>,
  opts?: { issuer?: string; audience?: string | string[]; exp?: string },
) => Promise<string>;
let otherKeySign: typeof sign;

beforeAll(async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await importJose();
  const make = async (kid: string) => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', {
      extractable: true,
    });
    const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'EdDSA' };
    const signer: typeof sign = (claims, opts = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'EdDSA', kid })
        .setIssuer(opts.issuer ?? ISSUER)
        .setAudience(opts.audience ?? [RESOURCE, `${ISSUER}/oauth2/userinfo`])
        .setIssuedAt()
        .setExpirationTime(opts.exp ?? '1h')
        .sign(privateKey);
    return { jwk, signer };
  };
  const main = await make('k1');
  const other = await make('k2');
  jwks = { keys: [main.jwk] };
  sign = main.signer;
  otherKeySign = other.signer;
});

const CLAUDE_CIMD = 'https://claude.ai/oauth/mcp-client-metadata';
const check = () => ({
  jwks,
  issuer: ISSUER,
  audience: RESOURCE,
  allowedClientIds: new Set([CLIENT]),
  clientMetadataOrigins: new Set(['https://claude.ai']),
});

describe('verifyMcpAccessToken', () => {
  it('accepts a token for this resource from an allowed client', async () => {
    const token = await sign({ sub: 'admin1', azp: CLIENT, scope: 'openid' });
    await expect(verifyMcpAccessToken(token, check())).resolves.toEqual({
      claims: expect.objectContaining({ sub: 'admin1', azp: CLIENT }),
    });
  });

  it("accepts Claude's metadata-document client with no registration", async () => {
    const token = await sign({ sub: 'admin1', azp: CLAUDE_CIMD });
    await expect(verifyMcpAccessToken(token, check())).resolves.toHaveProperty(
      'claims',
    );
  });

  it.each([
    ['a document on another origin', 'https://evil.example/claude.json'],
    ['a look-alike origin', 'https://claude.ai.evil.example/c.json'],
    ['a non-https document URL', 'http://claude.ai/c.json'],
  ])('refuses a metadata-document client on %s', async (_label, azp) => {
    const token = await sign({ sub: 'admin1', azp });
    await expect(verifyMcpAccessToken(token, check())).resolves.toHaveProperty(
      'error',
    );
  });

  it.each([
    [
      'another audience (a session JWT)',
      { sub: 'admin1', azp: CLIENT },
      { audience: ISSUER },
    ],
    [
      'another issuer',
      { sub: 'admin1', azp: CLIENT },
      { issuer: 'https://evil.example' },
    ],
    ['an unlisted client', { sub: 'admin1', azp: 'look-alike' }, {}],
    ['no azp', { sub: 'admin1' }, {}],
    ['no sub', { azp: CLIENT }, {}],
    [
      'a DPoP-bound token',
      { sub: 'admin1', azp: CLIENT, cnf: { jkt: 'x' } },
      {},
    ],
    ['an expired token', { sub: 'admin1', azp: CLIENT }, { exp: '-1m' }],
  ])('refuses %s', async (_label, claims, opts) => {
    const token = await sign(claims, opts);
    await expect(verifyMcpAccessToken(token, check())).resolves.toHaveProperty(
      'error',
    );
  });

  it('flags a token signed with a key it does not know', async () => {
    const token = await otherKeySign({ sub: 'admin1', azp: CLIENT });
    await expect(verifyMcpAccessToken(token, check())).resolves.toMatchObject({
      unknownKey: true,
    });
  });
});

describe('McpAuthGuard', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });
  beforeEach(() => {
    mockLoadAdminAccess.mockResolvedValue(withMcp);
  });

  function guardWith(admin: Record<string, unknown> | undefined) {
    Object.assign(process.env, {
      MCP_DB_ENABLED: 'true',
      MCP_RESOURCE_URL: RESOURCE,
      ADMIN_APP_URL: 'https://admin.example.com',
      MCP_OAUTH_ALLOWED_CLIENT_IDS: CLIENT,
    });
    const auth = {
      api: {
        getJwks: jest.fn().mockResolvedValue(jwks),
        getOAuthServerConfig: jest.fn().mockResolvedValue({ issuer: ISSUER }),
      },
    } as unknown as AdminAuth;
    const knexService = {
      knex: () => ({ where: () => ({ first: () => Promise.resolve(admin) }) }),
    } as unknown as KnexService;
    return new McpAuthGuard(auth, knexService);
  }

  function context(authorization?: string) {
    const req: Record<string, unknown> = {
      headers: authorization ? { authorization } : {},
    };
    const res = { setHeader: jest.fn() };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    return { ctx, req, res };
  }

  const admin = {
    id: 'admin1',
    email: 'a@x.io',
    name: 'A',
    role: 'admin',
    banned: false,
    ban_expires: null,
  };

  it('challenges a request without a token', async () => {
    const { ctx, res } = context();
    await expect(guardWith(admin).canActivate(ctx)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it('attaches the admin for a valid token', async () => {
    const { ctx, req } = context(
      `Bearer ${await sign({ sub: 'admin1', azp: CLIENT })}`,
    );
    await expect(guardWith(admin).canActivate(ctx)).resolves.toBe(true);
    expect(req.mcpAdmin).toEqual({
      adminUserId: 'admin1',
      email: 'a@x.io',
      name: 'A',
      clientId: CLIENT,
    });
  });

  it('marks a refused token invalid_token', async () => {
    const { ctx, res } = context(
      `Bearer ${await sign({ sub: 'admin1', azp: 'nope' })}`,
    );
    await expect(guardWith(admin).canActivate(ctx)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      expect.stringContaining('error="invalid_token"'),
    );
  });

  it.each([
    ['gone', undefined],
    ['no longer an admin', { ...admin, role: 'user' }],
    ['banned', { ...admin, banned: true }],
  ])('forbids an admin who is %s', async (_label, row) => {
    const { ctx } = context(
      `Bearer ${await sign({ sub: 'admin1', azp: CLIENT })}`,
    );
    await expect(guardWith(row).canActivate(ctx)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("forbids an admin whose role doesn't allow MCP", async () => {
    mockLoadAdminAccess.mockResolvedValue({
      ...withMcp,
      permissions: {
        ...fullPermissionMap(),
        mcp: { read: false, write: false },
      },
    });
    const { ctx } = context(
      `Bearer ${await sign({ sub: 'admin1', azp: CLIENT })}`,
    );
    await expect(guardWith(admin).canActivate(ctx)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('lets an admin in again once a timed ban is over', async () => {
    const { ctx } = context(
      `Bearer ${await sign({ sub: 'admin1', azp: CLIENT })}`,
    );
    const expired = {
      ...admin,
      banned: true,
      ban_expires: new Date(Date.now() - 1000),
    };
    await expect(guardWith(expired).canActivate(ctx)).resolves.toBe(true);
  });
});
