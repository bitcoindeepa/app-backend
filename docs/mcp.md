# DB MCP: read-only database access for admins

`POST /mcp` (`src/modules/mcp`) is a read-only MCP server over the BitcoinDeepa
database, for staff to use from Claude. It works like CeyPay-BE's DB MCP, but
sign-in is the **admin dashboard login** (Better Auth email + password), and
since BitcoinDeepa has one admin role, every admin reads the same tables.

## How a request is authorised

1. **Sign-in (OAuth).** `/mcp` is an OAuth 2.1 resource server; the
   authorization server is the admin Better Auth at `BASE_URL/api/admin-auth`
   (`@better-auth/mcp` + the jwt plugin). An unauthenticated call gets `401`
   with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
   The MCP client sends the admin to the dashboard's `/login`, then to
   `/oauth/consent` the first time (once per client), and gets a JWT access
   token (1 hour) plus a refresh token (30 days).
2. **Client check.** Claude identifies itself with a Client ID Metadata
   Document (CIMD, `@better-auth/cimd`): its client_id is an https URL on
   claude.ai (`https://claude.ai/oauth/mcp-oauth-client-metadata` for the
   Claude apps, `https://claude.ai/oauth/claude-code-client-metadata` for
   Claude Code) whose JSON lists its redirect URIs, so there is nothing to
   register. Only documents on `MCP_OAUTH_CLIENT_METADATA_ORIGINS` (default
   `https://claude.ai,https://claude.com`) are fetched, and the code only ever
   goes to a redirect URI in that document. The token's `azp` must be such a
   URL or a pre-registered client in `MCP_OAUTH_ALLOWED_CLIENT_IDS`, and its
   `aud` must be `MCP_RESOURCE_URL`. Dynamic client registration is off and
   nobody can create or change a client through the API; other clients are
   created with `bun run mcp:client:create`.
3. **Admin lookup.** The token's subject must still be an `admin_user` with role
   `admin` and no active ban, checked on every request: banning or removing an
   admin applies to their next call. Otherwise `403`.
4. **Enforcement, twice.**
   - _Application:_ the SQL is parsed (libpg-query) and every table, column and
     function it references is checked (`mcp-sql-guard.util.ts`): one
     SELECT/WITH/VALUES/TABLE statement, no writes, `SELECT INTO` or row locks,
     `public` tables only, no credential columns or blocked tables, no
     `set_config`/`dblink`/`pg_*`/... functions.
   - _Database:_ queries run in a READ ONLY transaction that is always rolled
     back, as the Postgres login `bitcoindeepa_mcp`. It has `SELECT` on every
     table except the blocked ones, and on tables with credential columns only
     on the other columns. It is a member of no role, so it can't `SET ROLE`
     anywhere. If a statement got past the guard it still couldn't write or read
     a credential.
5. **Audit.** Every tool call (refused ones too) is written to the audit trail
   (`audit_log`, source `MCP`, entity `mcp_request`) with the admin, OAuth
   client, tool, SQL, bind parameters, row count or error, IP and user agent.
   The sign-in that connected it and the admin's consent are entries there too.
   Query results are never stored. Read it in the dashboard's Audit Log
   (Source: MCP).

## Never readable

- Credential columns (`isSensitiveColumn`): `*_hash`, `*_secret`, `*_token`,
  `token`, `password`, `passcode`, `private_key`, `challenge` /
  `*_challenge`, `code_verifier`, `rotation_replay_response`. That covers admin
  sessions and passwords, OAuth client secrets and tokens, user session token
  hashes, login state and PKCE verifiers, WebAuthn challenges.
- Whole tables (`EXTRA_SENSITIVE_TABLES`): `admin_verification` (pending
  authorization codes) and `admin_jwks` (token signing keys).

A new table is readable from the next boot (the grants are re-synced on every
boot). Name its credential columns so `isSensitiveColumn` hides them, or add the
table to `EXTRA_SENSITIVE_TABLES`.

## Setup

1. Env (Railway):

   | Variable                            | Meaning                                                                                                          |
   | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
   | `MCP_DB_ENABLED`                    | `true` to mount `/mcp` and the OAuth endpoints                                                                   |
   | `MCP_RESOURCE_URL`                  | Exact public URL, e.g. `https://api.bitcoindeepa.com/mcp` (path `/mcp`)                                          |
   | `MCP_PG_PW`                         | Secret (>= 32 chars) the `bitcoindeepa_mcp` password is derived from (HMAC)                                      |
   | `MCP_OAUTH_CLIENT_METADATA_ORIGINS` | Optional: who may host a client metadata document (default `https://claude.ai,https://claude.com`; empty = none) |
   | `MCP_OAUTH_ALLOWED_CLIENT_IDS`      | Optional: pre-registered client ID(s), for clients other than Claude (step 2)                                    |
   | `MCP_DB_MAX_ROWS`                   | Optional, rows per query (default 500)                                                                           |
   | `MCP_DB_STATEMENT_TIMEOUT_MS`       | Optional (default 15000)                                                                                         |

   `BASE_URL`, `BETTER_AUTH_SECRET` and `ADMIN_APP_URL` are already set for the
   dashboard. The app's own DB user needs `CREATEROLE` (Railway's `postgres`
   has it): it creates `bitcoindeepa_mcp` and sets its password and grants on
   every boot. Deploy the dashboard change (`/oauth/consent`, sign-in that
   resumes the OAuth flow) together with this.

2. Only for an MCP client other than Claude (Claude needs nothing here):
   create an OAuth client with the same env (e.g. `railway run`):

   ```bash
   bun run mcp:client:create --email <your admin email>
   # production build: node dist/src/scripts/create-mcp-client.js --email ...
   ```

   It signs in as that admin (password asked for, or `ADMIN_PASSWORD`) and
   prints a client ID: a public client (PKCE, no secret). Pass that client's
   callback with `--redirect-uri` (repeatable) and its name with `--name`, add
   the ID to `MCP_OAUTH_ALLOWED_CLIENT_IDS` and redeploy. `--skip-consent`
   skips the consent page.

## Connecting from Claude

Add a custom connector with the URL `https://api.bitcoindeepa.com/mcp`
(dev: `https://dev-api.bitcoindeepa.com/mcp`) and leave the OAuth settings
empty ("Use Claude's published identity"). Press Connect, sign in with your
admin email and password, and allow access. Each admin connects their own
account. Claude Code: `claude mcp add --transport http bitcoindeepa <url>`,
then `/mcp` to sign in.

If Claude still asks for a client ID, it read the server's metadata before
this was deployed: remove the connector and add it again a few minutes later.

To cut someone off: ban or remove them in the dashboard (next call is refused).
To stop Claude connecting: set `MCP_OAUTH_CLIENT_METADATA_ORIGINS` to empty
(or turn the MCP off). A pre-registered client: remove its ID from
`MCP_OAUTH_ALLOWED_CLIENT_IDS`.

## Icon

The server names the app icon in `serverInfo.icons`
(`https://<api host>/icon.png`, also served as `/favicon.ico`), for MCP clients
that show it. claude.ai doesn't use that for custom connectors: it shows
Google's favicon for the apex domain, i.e. the bitcoindeepa.com website's
favicon (check with `https://www.google.com/s2/favicons?domain=bitcoindeepa.com&sz=64`).

## Try it locally

With `MCP_DB_ENABLED=true`, `MCP_RESOURCE_URL=http://localhost:3000/mcp`,
`MCP_PG_PW` and `ADMIN_APP_URL=http://localhost:5173` (the dashboard's dev
server), connect Claude Code to `http://localhost:3000/mcp`. For another MCP
client (e.g. `npx @modelcontextprotocol/inspector`), create a client with its
`--redirect-uri` and add it to `MCP_OAUTH_ALLOWED_CLIENT_IDS`.
