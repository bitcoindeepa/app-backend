import type { Knex } from 'knex';

// How and when a plan ended, and whether PayHere stopped billing it.
//
// - ended_at / ended_reason: set wherever a plan is turned off (a switch, a
//   duplicate checkout, the member cancelling, PayHere stopping it). Plans
//   that ended before this release keep them null.
// - replaced_by_payhere_sub_id: the plan that replaced this one in a switch.
//   buy_order.replaces_payhere_sub_id is what the member asked for (also set
//   on abandoned checkouts); this is what actually happened.
// - payhere_cancelled_at: when PayHere confirmed it stopped billing (its
//   cancel API said yes, or it notified us the plan stopped). A switched or
//   duplicate plan without it may still be billed: the review reminder lists
//   those until POST /transaction/payhere-cancel/:subId records it.
//
// All nullable, no default: no table rewrite, and the previous release
// ignores them.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('subscription', (table) => {
    table.timestamp('ended_at', { useTz: true }).nullable();
    table.string('ended_reason').nullable();
    table
      .string('replaced_by_payhere_sub_id')
      .nullable()
      .references('payhere_sub_id')
      .inTable('subscription')
      .onDelete('RESTRICT');
    table.timestamp('payhere_cancelled_at', { useTz: true }).nullable();
  });
  await knex.raw(`
    ALTER TABLE subscription ADD CONSTRAINT subscription_ended_reason_check
    CHECK (ended_reason IN ('SWITCHED', 'DUPLICATE', 'CANCELLED_BY_MEMBER', 'STOPPED_BY_PAYHERE'))
  `);
  // The review reminder's query: ended switch/duplicate plans PayHere hasn't
  // confirmed it stopped billing
  await knex.raw(`
    CREATE INDEX subscription_payhere_cancel_pending_idx ON subscription (ended_at)
    WHERE payhere_cancelled_at IS NULL AND ended_reason IN ('SWITCHED', 'DUPLICATE')
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    'DROP INDEX IF EXISTS subscription_payhere_cancel_pending_idx',
  );
  await knex.raw(
    'ALTER TABLE subscription DROP CONSTRAINT IF EXISTS subscription_ended_reason_check',
  );
  await knex.schema.alterTable('subscription', (table) => {
    table.dropColumn('payhere_cancelled_at');
    table.dropColumn('replaced_by_payhere_sub_id');
    table.dropColumn('ended_reason');
    table.dropColumn('ended_at');
  });
}
