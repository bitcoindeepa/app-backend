import {
  clientMetadataOrigin,
  isAllowedMcpClient,
  readMcpOAuthConfig,
} from './mcp-config.util';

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
      clientMetadataOrigins: new Set([
        'https://claude.ai',
        'https://claude.com',
      ]),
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

  it('takes the metadata-document origins from the env, or none', () => {
    expect(
      readMcpOAuthConfig(
        env({
          MCP_OAUTH_CLIENT_METADATA_ORIGINS:
            'https://Claude.ai/, https://x.example',
        }),
      )?.clientMetadataOrigins,
    ).toEqual(new Set(['https://claude.ai', 'https://x.example']));
    expect(
      readMcpOAuthConfig(env({ MCP_OAUTH_CLIENT_METADATA_ORIGINS: '' }))
        ?.clientMetadataOrigins.size,
    ).toBe(0);
  });
});

describe('isAllowedMcpClient', () => {
  const config = {
    allowedClientIds: new Set(['pre-registered']),
    clientMetadataOrigins: new Set(['https://claude.ai']),
  };

  it.each([
    ['pre-registered', true],
    ['https://claude.ai/oauth/mcp-client-metadata', true],
    ['https://claude.ai/oauth/claude-code-client-metadata', true],
    ['https://claude.com/oauth/mcp-client-metadata', false],
    ['https://claude.ai.evil.example/x', false],
    ['https://user:pw@claude.ai/x', false],
    ['http://claude.ai/x', false],
    ['some-other-id', false],
  ])('%s -> %s', (clientId, allowed) => {
    expect(isAllowedMcpClient(config, clientId)).toBe(allowed);
  });

  it('reads the origin of a metadata-document client id only', () => {
    expect(clientMetadataOrigin('https://claude.ai/a/b')).toBe(
      'https://claude.ai',
    );
    expect(clientMetadataOrigin('opaque-id')).toBeNull();
  });
});
