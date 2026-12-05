import type { Knex } from 'knex';

/**
 * Email invites to the admin dashboard. Only a SHA-256 of the link's token is
 * kept. One open invite per email (not accepted, not revoked).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('admin_invite', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    table.string('email', 254).notNullable();
    table.string('name', 100).notNullable();
    // Deleting a role drops its old invites; open ones block it (service check)
    table
      .uuid('role_id')
      .notNullable()
      .references('id')
      .inTable('admin_role')
      .onDelete('CASCADE');
    table.string('token_hash', 64).notNullable().unique();
    table
      .text('invited_by')
      .nullable()
      .references('id')
      .inTable('admin_user')
      .onDelete('SET NULL');
    table.timestamp('expires_at', { useTz: true }).notNullable();
    table.timestamp('accepted_at', { useTz: true }).nullable();
    table.timestamp('revoked_at', { useTz: true }).nullable();
    table.timestamps(true, true);
  });
  await knex.raw(`
    CREATE UNIQUE INDEX admin_invite_open_email ON admin_invite (lower(email))
      WHERE accepted_at IS NULL AND revoked_at IS NULL
  `);
  // Keeps updated_at current (20261211000000_updated_at_triggers)
  await knex.raw(
    'CREATE TRIGGER admin_invite_set_updated_at BEFORE UPDATE ON admin_invite FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('admin_invite');
}
