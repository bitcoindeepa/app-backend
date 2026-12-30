import type { Knex } from 'knex';

// member_wallet.ceypass_telegram: whether the member's CeyPass account still
// links this wallet's Telegram account (telegram-unlink.service.ts).
// - null: never confirmed (many members connected CeyPass without it ever
//   learning their Telegram ID): nothing changes for them
// - linked: CeyPass confirmed it (at a Mini App launch, or in `user.updated`)
// - unlinked: it was linked, and they removed it in CeyPass. The wallet and
//   its money stay theirs, but a Mini App opened from that Telegram account
//   must connect CeyPass again (403 ceypass_required) until it is linked
//   again. The web is unaffected.
// Nullable with no default: the previous release never reads or writes it.

export const CEYPASS_TELEGRAM_STATES = ['linked', 'unlinked'] as const;

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('member_wallet', (table) => {
    table
      .enu('ceypass_telegram', [...CEYPASS_TELEGRAM_STATES], {
        useNative: true,
        enumName: 'enum_member_wallet_ceypass_telegram',
      })
      .nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('member_wallet', (table) => {
    table.dropColumn('ceypass_telegram');
  });
  await knex.raw('DROP TYPE IF EXISTS enum_member_wallet_ceypass_telegram');
}
