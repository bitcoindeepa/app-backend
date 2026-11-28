import { readMcpOAuthConfig } from './mcp-config.util';

const env = (overrides: Record<string, string | undefined> = {}) => ({
  MCP_DB_ENABLED: 'true',
  MCP_RESOURCE_URL: 'https://api.bitcoindeepa.com/mcp',
  ADMIN_APP_URL: 'https://admin.bitcoindeepa.com/, https://admin2.example.com',
  MCP_OAUTH_ALLOWED_CLIENT_IDS: ' abc , def ,',
  ...overrides,
});

describe('readMcpOAuthConfig', () => {
  it('reads the resource, metadata URL, clients and dashboard pages', () => {
    const config = readMcpOAuthConfig(env());
    expect(config).toEqual({
      resourceUrl: 'https://api.bitcoindeepa.com/mcp',
      resourceMetadataUrl:
        'https://api.bitcoindeepa.com/.well-known/oauth-protected-resource/mcp',
      allowedClientIds: new Set(['abc', 'def']),
      loginPage: 'https://admin.bitcoindeepa.com/login',
      consentPage: 'https://admin.bitcoindeepa.com/oauth/consent',
    });
  });

  it('accepts a trailing slash and http on localhost', () => {
    expect(
      readMcpOAuthConfig(env({ MCP_RESOURCE_URL: 'https://api.x.com/mcp/' }))
        ?.resourceUrl,
    ).toBe('https://api.x.com/mcp');
    expect(
      readMcpOAuthConfig(
        env({ MCP_RESOURCE_URL: 'http://localhost:3000/mcp' }),
      ),
    ).not.toBeNull();
  });

  it.each([
    ['off', { MCP_DB_ENABLED: undefined }],
    ['no resource', { MCP_RESOURCE_URL: undefined }],
    ['http', { MCP_RESOURCE_URL: 'http://api.x.com/mcp' }],
    ['another path', { MCP_RESOURCE_URL: 'https://api.x.com/v1/mcp' }],
    ['a query', { MCP_RESOURCE_URL: 'https://api.x.com/mcp?x=1' }],
    ['credentials', { MCP_RESOURCE_URL: 'https://a:b@api.x.com/mcp' }],
    ['no dashboard', { ADMIN_APP_URL: '' }],
  ])('is null with %s', (_label, overrides) => {
    expect(readMcpOAuthConfig(env(overrides))).toBeNull();
  });
});
