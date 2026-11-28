/**
 * Register an OAuth client that may connect to the DB MCP endpoint (/mcp).
 *
 *   bun run mcp:client:create --email <admin email>          # Claude (claude.ai, desktop, mobile)
 *   bun run mcp:client:create --email <admin email> --name "Claude Code" \
 *     --redirect-uri http://localhost:33418/callback
 *   node dist/src/scripts/create-mcp-client.js ...   (production build)
 *
 * Signs in as that admin (password asked for, or ADMIN_PASSWORD) and creates
 * a public client (PKCE, no secret); the admin approves it once on the
 * dashboard's consent page when connecting (--skip-consent to not ask).
 * Prints the client ID: add it to MCP_OAUTH_ALLOWED_CLIENT_IDS, and paste it
 * into the Claude connector's advanced settings (OAuth Client ID). Needs the
 * same env as the app (DATABASE_URL, BETTER_AUTH_SECRET, BASE_URL,
 * ADMIN_APP_URL, MCP_DB_ENABLED, MCP_RESOURCE_URL). The running app never
 * lets anyone create or change a client through the API.
 */
import { createAdminAuth } from '../modules/admin/auth/admin-auth.config';
import {
  adminAuthOptions,
  createAdminAuthPool,
} from '../modules/admin/auth/admin-auth.module';
import {
  CLAUDE_HOSTED_CALLBACK,
  readMcpOAuthConfig,
} from '../modules/mcp/mcp-config.util';
import { errorMessage } from '../common/error-message';
import { askHidden } from './ask-hidden';

function args(name: string): string[] {
  const values: string[] = [];
  process.argv.forEach((value, index) => {
    if (value === `--${name}` && process.argv[index + 1]) {
      values.push(process.argv[index + 1]);
    }
  });
  return values;
}

interface CreatedClient {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
}

async function main(): Promise<void> {
  const mcp = readMcpOAuthConfig();
  if (!mcp) {
    throw new Error(
      'Set MCP_DB_ENABLED=true, MCP_RESOURCE_URL (https, path /mcp) and ADMIN_APP_URL first',
    );
  }
  const email = args('email')[0]?.trim().toLowerCase();
  if (!email) {
    throw new Error('Usage: bun run mcp:client:create --email <admin email>');
  }
  const password =
    process.env.ADMIN_PASSWORD ?? (await askHidden(`Password for ${email}: `));
  const name = args('name')[0] ?? 'Claude';
  const redirectUris = args('redirect-uri');
  const uris =
    redirectUris.length > 0 ? redirectUris : [CLAUDE_HOSTED_CALLBACK];
  const native = uris.some((uri) => {
    const { protocol, hostname } = new URL(uri);
    return protocol !== 'https:' || hostname === 'localhost';
  });

  const pool = createAdminAuthPool();
  try {
    const options = adminAuthOptions(pool, {
      get: (key: string) => process.env[key],
    });
    const auth = await createAdminAuth({
      ...options,
      mcp: { ...options.mcp!, allowClientCreation: true },
    });
    // Creating a client takes an admin session
    const signIn = await auth.api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    });
    const headers = new Headers({
      cookie: signIn.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .join('; '),
    });
    const api = auth.api as unknown as {
      adminCreateOAuthClient(input: {
        body: Record<string, unknown>;
        headers: Headers;
      }): Promise<CreatedClient>;
    };
    // Server-side call: the admin endpoint is SERVER_ONLY
    let client: CreatedClient;
    try {
      client = await api.adminCreateOAuthClient({
        headers,
        body: {
          client_name: name,
          redirect_uris: uris,
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: 'openid profile email offline_access',
          application_type: native ? 'native' : 'web',
          require_pkce: true,
          // The admin approves each client once on the dashboard's consent page
          skip_consent: process.argv.includes('--skip-consent'),
          resources: [mcp.resourceUrl],
        },
      });
    } finally {
      // Don't leave the script's admin session behind
      await auth.api.signOut({ headers }).catch(() => undefined);
    }
    console.log(`Created OAuth client "${name}"`);
    console.log(`  client_id:     ${client.client_id}`);
    console.log(`  redirect_uris: ${client.redirect_uris.join(', ')}`);
    console.log(
      '\nAdd the client_id to MCP_OAUTH_ALLOWED_CLIENT_IDS and redeploy, then use it as the\n' +
        "connector's OAuth Client ID in Claude (no client secret).",
    );
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`Could not create the MCP client: ${errorMessage(error)}`);
  process.exit(1);
});
