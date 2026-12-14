import type { Knex } from 'knex';

// Every foreign key to "user"(id) follows a change of the member's id (ON
// UPDATE CASCADE), so `bun run rekey:members` can move a Telegram member's
// user.id from their Telegram ID to their account ID in one UPDATE. Each
// keeps its name and ON DELETE rule. Harmless to the previous release:
// nothing it does changes user.id.
//
// Found in the catalog rather than listed by name, so a constraint named
// differently in some database is still covered (today: subscription,
// buy_order, transaction, user_bank_account, sell_order, user_session,
// user_passkey).
//
// Locks: knex runs a migration in one transaction, so every lock taken here
// is held until it commits. Dropping and adding a constraint takes ACCESS
// EXCLUSIVE on each referencing table (and SHARE ROW EXCLUSIVE on "user"),
// so those tables are blocked for reads and writes for the whole migration,
// validation scans included (NOT VALID + VALIDATE doesn't shorten that
// inside one transaction; the tables are small, so it's seconds). To not
// queue behind a long transaction (and make every query queue behind us),
// lock_timeout is 5 s: if a table can't be locked in time the migration
// fails and rolls back, nothing changes, the new build doesn't start and the
// previous release keeps serving; the next start tries again.

interface MemberFk {
  table: string;
  name: string;
  column: string;
  /** pg_constraint.confdeltype */
  onDelete: string;
}

const DELETE_RULES: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};

async function memberFks(knex: Knex): Promise<MemberFk[]> {
  const { rows } = await knex.raw<{ rows: MemberFk[] }>(
    `SELECT c.conrelid::regclass::text AS "table",
            c.conname AS name,
            a.attname AS "column",
            c.confdeltype AS "onDelete"
       FROM pg_constraint c
       JOIN pg_attribute a
         ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f'
        AND c.confrelid = '"user"'::regclass
        AND array_length(c.conkey, 1) = 1
      ORDER BY 1, 2`,
  );
  return rows;
}

async function recreate(knex: Knex, onUpdate: string): Promise<void> {
  const fks = await memberFks(knex);
  for (const fk of fks) {
    const onDelete = DELETE_RULES[fk.onDelete] ?? 'NO ACTION';
    await knex.raw(
      `ALTER TABLE ${fk.table} DROP CONSTRAINT ??,
         ADD CONSTRAINT ?? FOREIGN KEY (??) REFERENCES "user"(id)
           ON UPDATE ${onUpdate} ON DELETE ${onDelete} NOT VALID`,
      [fk.name, fk.name, fk.column],
    );
  }
  for (const fk of fks) {
    await knex.raw(`ALTER TABLE ${fk.table} VALIDATE CONSTRAINT ??`, [fk.name]);
  }
}

export async function up(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '5s'");
  await recreate(knex, 'CASCADE');
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '5s'");
  await recreate(knex, 'NO ACTION');
}
