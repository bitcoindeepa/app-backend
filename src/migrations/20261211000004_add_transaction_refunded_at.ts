import type { Knex } from 'knex';

// A held one-time buy an admin refunded in PayHere instead of releasing it
// (POST /admin/settlement-reviews/payments/:id/mark-refunded). hold_reason
// stays set, so settlement never pays it; refunded_at takes it off the review
// page and the reminder, and out of the unsettled totals. refunded_by names
// the admin.
//
// Nullable, no default: no table rewrite, and the previous release ignores
// them (it keeps listing such a buy as held, which is safe).
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('transaction', (table) => {
    table.timestamp('refunded_at', { useTz: true }).nullable();
    table.text('refunded_by').nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('transaction', (table) => {
    table.dropColumn('refunded_by');
    table.dropColumn('refunded_at');
  });
}
