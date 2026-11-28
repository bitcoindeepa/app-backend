import {
  adminCookieAttributes,
  adminSnakeCaseSchema,
} from './admin-auth.config';

describe('adminCookieAttributes', () => {
  it('is Lax by default, Secure in production', () => {
    expect(adminCookieAttributes(true, undefined)).toEqual({
      sameSite: 'lax',
      secure: true,
    });
    expect(adminCookieAttributes(false, undefined)).toEqual({
      sameSite: 'lax',
      secure: false,
    });
  });

  it('allows SameSite=None (always Secure) outside production', () => {
    expect(adminCookieAttributes(false, 'none')).toEqual({
      sameSite: 'none',
      secure: true,
    });
  });

  it('never uses None in production, whatever the env says', () => {
    expect(adminCookieAttributes(true, 'none')).toEqual({
      sameSite: 'lax',
      secure: true,
    });
  });
});

describe('adminSnakeCaseSchema', () => {
  it('maps plugin models to admin_ tables with snake_case columns', () => {
    expect(
      adminSnakeCaseSchema({
        oauthRefreshToken: {
          fields: { token: {}, clientId: {}, requirePKCE: {}, jwksUri: {} },
        },
      }),
    ).toEqual({
      oauthRefreshToken: {
        modelName: 'admin_oauth_refresh_token',
        fields: {
          token: 'token',
          clientId: 'client_id',
          requirePKCE: 'require_pkce',
          jwksUri: 'jwks_uri',
        },
      },
    });
  });
});
