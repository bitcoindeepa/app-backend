import type { Knex } from 'knex';

// user.ceypass_state: what CeyPass last told us about the member's linked
// account (ceypass-account.service.ts). null = fine.
// - needs_reconnect: they stopped sharing with Bitcoin Deepa, or deleted
//   their CeyPass account. The link stays (CeyPass gives the same link back
//   when they connect the same account again); they connect again to go on.
// - on_hold: CeyPass suspended the account. Until it is restored, only what
//   lets them stop paying and see their money stays open.
// Nullable with no default: the previous release never reads or writes it.

export const CEYPASS_STATES = ['needs_reconnect', 'on_hold'] as const;

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table
      .enu('ceypass_state', [...CEYPASS_STATES], {
        useNative: true,
        enumName: 'enum_user_ceypass_state',
      })
      .nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('ceypass_state');
  });
  await knex.raw('DROP TYPE IF EXISTS enum_user_ceypass_state');
}
