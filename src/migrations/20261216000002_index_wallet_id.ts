import type { Knex } from 'knex';
import { WALLET_TABLES } from './20261216000001_create_member_wallet';

// An index on (user_id, wallet_id) for each money table: history is read per
// member and wallet, and deleting a member_wallet row (ON DELETE SET NULL)
// would otherwise scan the whole table.

const indexName = (table: string) => `${table}_user_id_wallet_id_index`;

export async function up(knex: Knex): Promise<void> {
  for (const name of WALLET_TABLES) {
    await knex.schema.alterTable(name, (table) => {
      table.index(['user_id', 'wallet_id'], indexName(name));
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const name of WALLET_TABLES) {
    await knex.schema.alterTable(name, (table) => {
      table.dropIndex(['user_id', 'wallet_id'], indexName(name));
    });
  }
}
