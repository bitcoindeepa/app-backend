import type { Knex } from 'knex';

// 1. Better Auth's OAuth provider for the DB MCP endpoint (src/modules/mcp):
//    the jwt plugin's signing keys and the oauth-provider tables, snake_case
//    with the admin_ prefix like the other admin auth tables. Column names come
//    from adminSnakeCaseSchema() in admin-auth.config.ts; this is the DDL
//    Better Auth generates for that mapping (better-auth 1.7.28).
// 2. audit_log: who did what as an admin (src/modules/audit) - dashboard
//    requests, sign-ins and sign-outs, OAuth consents and DB MCP calls.
//
// New tables only, so the previous release keeps working against this schema.

const OAUTH_TABLES = [
  'admin_jwks',
  'admin_oauth_client',
  'admin_oauth_resource',
  'admin_oauth_client_resource',
  'admin_oauth_refresh_token',
  'admin_oauth_access_token',
  'admin_oauth_consent',
  'admin_oauth_client_assertion',
];

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    create table "admin_jwks" (
      "id" text not null primary key,
      "public_key" text not null,
      "private_key" text not null,
      "created_at" timestamptz not null,
      "expires_at" timestamptz,
      "alg" text,
      "crv" text
    );

    create table "admin_oauth_client" (
      "id" text not null primary key,
      "client_id" text not null unique,
      "client_secret" text,
      "client_discovery_id" text,
      "disabled" boolean,
      "skip_consent" boolean,
      "enable_end_session" boolean,
      "subject_type" text,
      "scopes" jsonb,
      "client_credentials_scopes" jsonb,
      "user_id" text references "admin_user" ("id") on delete cascade,
      "created_at" timestamptz,
      "updated_at" timestamptz,
      "name" text,
      "uri" text,
      "icon" text,
      "contacts" jsonb,
      "tos" text,
      "policy" text,
      "software_id" text,
      "software_version" text,
      "software_statement" text,
      "redirect_uris" jsonb not null,
      "post_logout_redirect_uris" jsonb,
      "backchannel_logout_uri" text,
      "backchannel_logout_session_required" boolean,
      "token_endpoint_auth_method" text,
      "application_type" text,
      "jwks" text,
      "jwks_uri" text,
      "grant_types" jsonb,
      "response_types" jsonb,
      "require_pkce" boolean,
      "dpop_bound_access_tokens" boolean,
      "reference_id" text,
      "metadata" jsonb
    );

    create table "admin_oauth_resource" (
      "id" text not null primary key,
      "identifier" text not null unique,
      "name" text not null,
      "access_token_ttl" integer,
      "refresh_token_ttl" integer,
      "signing_algorithm" text,
      "signing_key_id" text,
      "allowed_scopes" jsonb,
      "custom_claims" jsonb,
      "dpop_bound_access_tokens_required" boolean,
      "disabled" boolean,
      "created_at" timestamptz,
      "updated_at" timestamptz,
      "policy_version" integer,
      "metadata" jsonb
    );

    create table "admin_oauth_client_resource" (
      "id" text not null primary key,
      "client_id" text not null references "admin_oauth_client" ("client_id") on delete cascade,
      "resource_id" text not null references "admin_oauth_resource" ("identifier") on delete cascade,
      "metadata" jsonb,
      "created_at" timestamptz
    );

    create table "admin_oauth_refresh_token" (
      "id" text not null primary key,
      "token" text not null unique,
      "client_id" text not null references "admin_oauth_client" ("client_id") on delete cascade,
      "session_id" text references "admin_session" ("id") on delete set null,
      "user_id" text not null references "admin_user" ("id") on delete cascade,
      "reference_id" text,
      "authorization_code_id" text,
      "resources" jsonb,
      "requested_user_info_claims" jsonb,
      "expires_at" timestamptz not null,
      "created_at" timestamptz not null,
      "revoked" timestamptz,
      "rotated_at" timestamptz,
      "rotation_replay_response" text,
      "rotation_replay_expires_at" timestamptz,
      "auth_time" timestamptz,
      "confirmation" jsonb,
      "scopes" jsonb not null
    );

    create table "admin_oauth_access_token" (
      "id" text not null primary key,
      "token" text not null unique,
      "client_id" text not null references "admin_oauth_client" ("client_id") on delete cascade,
      "session_id" text references "admin_session" ("id") on delete set null,
      "user_id" text references "admin_user" ("id") on delete cascade,
      "reference_id" text,
      "authorization_code_id" text,
      "resources" jsonb,
      "requested_user_info_claims" jsonb,
      "refresh_id" text references "admin_oauth_refresh_token" ("id") on delete cascade,
      "expires_at" timestamptz not null,
      "created_at" timestamptz not null,
      "revoked" timestamptz,
      "confirmation" jsonb,
      "scopes" jsonb not null
    );

    create table "admin_oauth_consent" (
      "id" text not null primary key,
      "client_id" text not null references "admin_oauth_client" ("client_id") on delete cascade,
      "user_id" text references "admin_user" ("id") on delete cascade,
      "reference_id" text,
      "resources" jsonb,
      "requested_user_info_claims" jsonb,
      "scopes" jsonb not null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null
    );

    create table "admin_oauth_client_assertion" (
      "id" text not null primary key,
      "expires_at" timestamptz not null
    );

    create index "admin_oauth_client_user_id_idx" on "admin_oauth_client" ("user_id");
    create index "admin_oauth_client_resource_client_id_idx" on "admin_oauth_client_resource" ("client_id");
    create index "admin_oauth_client_resource_resource_id_idx" on "admin_oauth_client_resource" ("resource_id");
    create unique index "admin_oauth_client_resource_client_id_resource_id_uidx" on "admin_oauth_client_resource" ("client_id", "resource_id");
    create index "admin_oauth_refresh_token_client_id_idx" on "admin_oauth_refresh_token" ("client_id");
    create index "admin_oauth_refresh_token_session_id_idx" on "admin_oauth_refresh_token" ("session_id");
    create index "admin_oauth_refresh_token_user_id_idx" on "admin_oauth_refresh_token" ("user_id");
    create index "admin_oauth_refresh_token_authorization_code_id_idx" on "admin_oauth_refresh_token" ("authorization_code_id");
    create index "admin_oauth_access_token_client_id_idx" on "admin_oauth_access_token" ("client_id");
    create index "admin_oauth_access_token_session_id_idx" on "admin_oauth_access_token" ("session_id");
    create index "admin_oauth_access_token_user_id_idx" on "admin_oauth_access_token" ("user_id");
    create index "admin_oauth_access_token_authorization_code_id_idx" on "admin_oauth_access_token" ("authorization_code_id");
    create index "admin_oauth_access_token_refresh_id_idx" on "admin_oauth_access_token" ("refresh_id");
    create index "admin_oauth_consent_client_id_idx" on "admin_oauth_consent" ("client_id");
    create index "admin_oauth_consent_user_id_idx" on "admin_oauth_consent" ("user_id");
  `);

  await knex.schema.createTable('audit_log', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    // READ / CREATE / UPDATE / DELETE, or SIGN_IN / SIGN_OUT / CONSENT
    table
      .enu('action', [
        'READ',
        'CREATE',
        'UPDATE',
        'DELETE',
        'SIGN_IN',
        'SIGN_OUT',
        'CONSENT',
      ])
      .notNullable();
    // What it was about: admin_request, mcp_request, admin_session,
    // oauth_consent, or the row's table (user_bank_account, admin_user, ...)
    table.text('entity_type').notNullable();
    table.text('entity_id');
    // ADMIN = the dashboard (and its sign-in), MCP = the DB MCP connector
    table.enu('source', ['ADMIN', 'MCP']).notNullable();
    // Kept after the admin is removed: actor_email says who it was (for a
    // failed sign-in, the email that was tried)
    table
      .text('admin_user_id')
      .references('id')
      .inTable('admin_user')
      .onDelete('SET NULL');
    table.text('actor_email');
    table.boolean('succeeded').notNullable();
    // Details: method, path, query, redacted body and status; or the MCP
    // tool, SQL, params and row count / error. Never results.
    table.jsonb('snapshot').notNullable().defaultTo('{}');
    table.text('ip_address');
    table.text('user_agent');
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.index(['created_at'], 'audit_log_created_at_idx');
    table.index(['admin_user_id', 'created_at'], 'audit_log_admin_idx');
    table.index(['source', 'created_at'], 'audit_log_source_idx');
  });

  // The analytics role gets SELECT on new tables by default privileges. These
  // hold signing keys, client secrets, tokens and staff activity: take it back.
  await knex.raw(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analytics_readonly') THEN
        REVOKE ALL ON ${[...OAUTH_TABLES, 'audit_log'].join(', ')}
          FROM analytics_readonly;
      END IF;
    END
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('audit_log');
  // Reverse order: referencing tables go first
  for (const table of [...OAUTH_TABLES].reverse()) {
    await knex.schema.dropTableIfExists(table);
  }
}
