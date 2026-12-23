import type { Knex } from 'knex';

// A Mini App login racing with the switchover could leave an open wallet on
// the member it had just retired (fixed with this release): that Telegram
// account could not sign in again. Such a wallet belongs to the member the
// retired one was joined into. Payment records written in the same moment
// follow, or the member would not see them.
//
// A member may have been joined into one that was itself joined later: the
// last one counts. A retired member also keeps no CeyPass link (unique): that
// CeyPass account could never be used here again.
//
// Short: only rows of retired members, through the user_id indexes.

/** Each retired member with the live one they ended up in */
const KEPT = `WITH RECURSIVE chain(id, next) AS (
    SELECT id, retired_into FROM "user" WHERE retired_at IS NOT NULL
    UNION
    SELECT c.id, u.retired_into
      FROM chain c JOIN "user" u ON u.id = c.next AND u.retired_at IS NOT NULL
  ), kept AS (
    SELECT c.id AS from_id, k.id AS to_id
      FROM chain c JOIN "user" k ON k.id = c.next AND k.retired_at IS NULL
  )`;

const TABLES = ['buy_order', 'subscription', 'transaction'] as const;

/**
 * Active plans of retired members that would be the kept member's second one:
 * PayHere would bill both and the app shows one. Left alone, for support,
 * with their checkout and their payments: the webhook takes the owner from
 * the plan, so the kept member would see payments of a plan they don't own.
 */
const SECOND_PLANS = `
  SELECT s.payhere_sub_id, s.payhere_order_id, s.user_id, kept.to_id
    FROM subscription s JOIN kept ON kept.from_id = s.user_id
   WHERE s.is_active
     AND EXISTS (
       SELECT 1 FROM subscription o
        WHERE o.is_active AND o.payhere_sub_id <> s.payhere_sub_id
          AND (o.user_id = kept.to_id OR o.user_id IN (
                SELECT k.from_id FROM kept k WHERE k.to_id = kept.to_id)))`;

export async function up(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '5s'");
  await knex.raw(`
    ${KEPT}
    UPDATE member_wallet w
       SET user_id = kept.to_id
      FROM kept
     WHERE w.user_id = kept.from_id
       AND w.closed_at IS NULL`);
  const { rows: second } = await knex.raw<{
    rows: {
      payhere_sub_id: string;
      payhere_order_id: string | null;
      user_id: string;
      to_id: string;
    }[];
  }>(`${KEPT} ${SECOND_PLANS}`);
  const secondSubs = second.map((plan) => plan.payhere_sub_id);
  const secondOrders = second.flatMap((plan) =>
    plan.payhere_order_id ? [plan.payhere_order_id] : [],
  );
  /** What stays behind with those plans, per table */
  const stays: Record<(typeof TABLES)[number], [string, string[]]> = {
    subscription: ['payhere_sub_id', secondSubs],
    transaction: ['payhere_sub_id', secondSubs],
    buy_order: ['order_id', secondOrders],
  };
  for (const plan of second) {
    console.warn(
      `Plan ${plan.payhere_sub_id} stays on retired member ${plan.user_id}: ${plan.to_id} would have two active plans. Cancel one at PayHere.`,
    );
  }
  for (const table of TABLES) {
    const [column, keep] = stays[table];
    await knex.raw(
      `${KEPT}
       UPDATE ?? x
          SET user_id = kept.to_id
         FROM kept
        WHERE x.user_id = kept.from_id
          AND x.wallet_id IN (
                SELECT id FROM member_wallet WHERE user_id = kept.to_id)
          AND (x.?? IS NULL OR NOT (x.?? = ANY(?::text[])))`,
      [table, column, column, keep],
    );
  }
  await knex.raw(
    `UPDATE "user" SET ceypass_link_id = NULL, ceypass_state = NULL
      WHERE retired_at IS NOT NULL AND ceypass_link_id IS NOT NULL`,
  );
}

export async function down(): Promise<void> {
  // Data repair: nothing to undo
}
