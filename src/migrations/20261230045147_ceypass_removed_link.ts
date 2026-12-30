import type { Knex } from 'knex';

// CeyPass links support took off a Telegram account (admin-disconnect: a
// taken-over CeyPass account). CeyPass still says the two belong together, so
// without this the next Mini App launch, or the next web sign-in with that
// CeyPass account, would put the link straight back. A row stops that until
// the member connects CeyPass themselves (src/modules/ceypass/removed-link.ts).
// By Telegram ID, not member: a Telegram account can be another member later.
// New table only: the previous release never reads it.

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('ceypass_removed_link', (table) => {
    table.bigInteger('telegram_id').notNullable();
    table.string('link_id', 255).notNullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.primary(['telegram_id', 'link_id']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('ceypass_removed_link');
}
