import type { Knex } from 'knex';

// Members who joined with Sign in with CeyPass before 20261214000005 have no
// telegram_question, so the app never asks them whether they also use
// Telegram. Mark them 'pending' like a new one: not retired, no Telegram ID
// (neither telegram_id nor an old-shape id), a CeyPass link, and not asked
// yet (telegram_question IS NULL; an answered member is null too, but nobody
// could answer before this release).
//
// Safe with the previous release running: it never reads or writes
// telegram_question, and only these rows' telegram_question changes. Batched
// (1,000 rows per UPDATE) so no statement is large; knex still runs the
// migration in one transaction, so the rows stay locked until it commits.
// There are few such members (CeyPass sign-in is recent), and lock_timeout
// makes it fail fast (and retry at the next start) rather than wait on a row
// a request holds.

const BATCH = 1000;

export async function up(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '5s'");
  for (;;) {
    const { rowCount } = await knex.raw<{ rowCount: number }>(
      `UPDATE "user" SET telegram_question = 'pending'
        WHERE id IN (
          SELECT id FROM "user"
           WHERE retired_at IS NULL
             AND telegram_id IS NULL
             -- an old-shape Telegram member (id = Telegram ID, telegram_id
             -- not filled yet) has Telegram
             AND id !~ '^[1-9][0-9]{0,15}$'
             AND ceypass_link_id IS NOT NULL
             AND telegram_question IS NULL
           LIMIT ?
        )`,
      [BATCH],
    );
    if (!rowCount || rowCount < BATCH) break;
  }
}

// No-op: after this runs, 'pending' from here and 'pending' from a new
// sign-up can't be told apart, and clearing all of them would stop the app
// asking members who never answered. Rolling back to 20261214000005 leaves
// the column as it was meant to be used.
export async function down(): Promise<void> {}
