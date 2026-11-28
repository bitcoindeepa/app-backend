import { authAuditEntry } from './admin-auth-audit';

const user = { id: 'a1', email: 'a@x.io' };
const request = { ipAddress: '1.2.3.4', userAgent: 'Mozilla' };

describe('authAuditEntry', () => {
  it('records a sign-in', () => {
    expect(
      authAuditEntry({
        path: '/sign-in/email',
        user,
        body: { email: 'a@x.io', password: 'x' },
        ...request,
      }),
    ).toEqual({
      action: 'SIGN_IN',
      entityType: 'admin_session',
      source: 'ADMIN',
      adminUserId: 'a1',
      actorEmail: 'a@x.io',
      succeeded: true,
      snapshot: { method: 'password' },
      ipAddress: '1.2.3.4',
      userAgent: 'Mozilla',
    });
  });

  it('records a refused sign-in with the email that was tried, never the password', () => {
    const entry = authAuditEntry({
      path: '/sign-in/email',
      body: { email: ' Someone@X.io ', password: 'guess' },
      error: { status: 'UNAUTHORIZED', message: 'Invalid email or password' },
      ...request,
    });
    expect(entry).toMatchObject({
      adminUserId: null,
      actorEmail: 'someone@x.io',
      succeeded: false,
      snapshot: { status: 'UNAUTHORIZED', error: 'Invalid email or password' },
    });
    expect(JSON.stringify(entry)).not.toContain('guess');
  });

  it('notes a sign-in made to connect an MCP client', () => {
    const entry = authAuditEntry({
      path: '/sign-in/email',
      user,
      body: {
        email: 'a@x.io',
        oauth_query: 'client_id=claude&scope=openid&sig=s',
      },
    });
    expect(entry?.snapshot).toEqual({
      method: 'password',
      oauth_client_id: 'claude',
    });
  });

  it('records a consent answer for the client', () => {
    expect(
      authAuditEntry({
        path: '/oauth2/consent',
        user,
        body: {
          accept: false,
          oauth_query:
            'client_id=claude&scope=openid+profile&resource=https%3A%2F%2Fapi.x.com%2Fmcp',
        },
      }),
    ).toMatchObject({
      action: 'CONSENT',
      entityType: 'oauth_consent',
      entityId: 'claude',
      succeeded: true,
      snapshot: {
        accepted: false,
        scope: 'openid profile',
        resource: 'https://api.x.com/mcp',
      },
    });
  });

  it('records a sign-out only with a session', () => {
    expect(authAuditEntry({ path: '/sign-out', user })).toMatchObject({
      action: 'SIGN_OUT',
      adminUserId: 'a1',
    });
    expect(authAuditEntry({ path: '/sign-out' })).toBeNull();
  });

  it('ignores other paths', () => {
    expect(authAuditEntry({ path: '/get-session', user })).toBeNull();
  });
});
