import type { Knex } from 'knex';

// Push notifications, as in CeyFi (CeyPay-BE ceyfi_push_subscription /
// ceyfi_notification):
// - push_subscription: one row per browser / installed PWA (Web Push). The
//   endpoint is unique: signing in to another member on the same device
//   moves the row to that member. Each row belongs to the session that last
//   registered it: pushes go only to devices whose session is still live
//   (not revoked, not expired), so logout, "log out of all devices" and an
//   expired session stop them at once, and the row goes with the session
//   when the daily cleanup deletes it (ON DELETE CASCADE). The keys and
//   endpoint are bearer secrets for the device: the analytics role never
//   gets this table and the DB MCP blocks it (EXTRA_SENSITIVE_TABLES).
// - notification: the member's inbox, one row per event, idempotent on
//   (user_id, kind, source_id) so a retried webhook or cron never notifies
//   twice. A push carries the row's id.
// Both follow a change of the member's id (ON UPDATE CASCADE, like every FK
// to "user") and go with the member (ON DELETE CASCADE). New tables only: the
// previous release never reads them.

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('push_subscription', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    table
      .string('user_id')
      .notNullable()
      .references('id')
      .inTable('user')
      .onUpdate('CASCADE')
      .onDelete('CASCADE');
    table
      .uuid('session_id')
      .notNullable()
      .references('id')
      .inTable('user_session')
      .onDelete('CASCADE');
    table.text('endpoint').notNullable().unique();
    table.text('p256dh').notNullable();
    table.text('auth').notNullable();
    table
      .string('platform', 16)
      .notNullable()
      .comment('ios_pwa | android | desktop | browser');
    table.text('user_agent').nullable();
    table
      .jsonb('categories')
      .notNullable()
      .defaultTo(JSON.stringify({ MONEY: true, ACCOUNT: true }))
      .comment('Per-device switches; SYSTEM always follows the subscription');
    table
      .timestamp('registered_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now())
      .comment('Last registration by the app (only POST /push writes it)');
    table.timestamp('last_sent_at', { useTz: true }).nullable();
    table
      .timestamp('failed_at', { useTz: true })
      .nullable()
      .comment('Last delivery error that did not end the subscription');
    table
      .timestamp('failing_since', { useTz: true })
      .nullable()
      .comment('First failure since the last delivery; dropped after 7 days');
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.index(['user_id']);
    table.index(['session_id']);
  });
  // updated_at follows every change (deliveries too); the device cap goes by
  // registered_at
  await knex.raw(
    'CREATE TRIGGER push_subscription_set_updated_at BEFORE UPDATE ON push_subscription FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
  );

  await knex.schema.createTable('notification', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    table
      .string('user_id')
      .notNullable()
      .references('id')
      .inTable('user')
      .onUpdate('CASCADE')
      .onDelete('CASCADE');
    table.string('kind', 48).notNullable();
    table
      .string('category', 16)
      .notNullable()
      .comment('MONEY | ACCOUNT | SYSTEM');
    table
      .text('source_id')
      .notNullable()
      .comment(
        'What it is about (payment, sell order, bank account, KYC session)',
      );
    table.text('title').notNullable();
    table.text('body').notNullable();
    table.text('url').notNullable().comment('App path opened on tap');
    table.timestamp('read_at', { useTz: true }).nullable();
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.unique(['user_id', 'kind', 'source_id']);
    table.index(['user_id', 'created_at']);
  });
  await knex.raw(
    `ALTER TABLE notification ADD CONSTRAINT notification_category_check
       CHECK (category IN ('MONEY', 'ACCOUNT', 'SYSTEM'))`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('notification');
  await knex.schema.dropTableIfExists('push_subscription');
}
