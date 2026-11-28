import type { Knex } from 'knex';

// 1. Better Auth's OAuth provider for the DB MCP endpoint (src/modules/mcp):
//    the jwt plugin's signing keys and the oauth-provider tables, snake_case
//    with the admin_ prefix like the other admin auth tables. Column names come
//    from adminSnakeCaseSchema() in admin-auth.config.ts; this is the DDL
//    Better Auth generates for that mapping (better-auth 1.7.28).
// 2. mcp_audit_log: every MCP tool call, under the admin who made it.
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

  await knex.schema.createTable('mcp_audit_log', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    // Kept after the admin is removed: admin_email says who it was
    table
      .text('admin_user_id')
      .references('id')
      .inTable('admin_user')
      .onDelete('SET NULL')
      .index();
    table.text('admin_email').notNullable();
    table.text('client_id');
    table.text('tool').notNullable();
    table.text('sql');
    table.text('params');
    table.jsonb('arguments');
    table.integer('row_count');
    table.text('error');
    table.integer('duration_ms').notNullable();
    table.text('ip_address');
    table.text('user_agent');
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now())
      .index();
  });

  // The analytics role gets SELECT on new tables by default privileges. These
  // hold signing keys, client secrets, tokens and staff queries: take it back.
  await knex.raw(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analytics_readonly') THEN
        REVOKE ALL ON ${[...OAUTH_TABLES, 'mcp_audit_log'].join(', ')}
          FROM analytics_readonly;
      END IF;
    END
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('mcp_audit_log');
  // Reverse order: referencing tables go first
  for (const table of [...OAUTH_TABLES].reverse()) {
    await knex.schema.dropTableIfExists(table);
  }
}
