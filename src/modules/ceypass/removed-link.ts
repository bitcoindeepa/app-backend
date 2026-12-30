import type { Knex } from 'knex';

const TABLE = 'ceypass_removed_link';

/**
 * Support disconnected this CeyPass link from this Telegram account (see the
 * migration): nothing may link or join them by itself again, whatever CeyPass
 * says. Only the member connecting CeyPass from their own session does.
 */
export async function isRemovedLink(
  db: Knex,
  telegramId: string | null,
  linkId: string,
): Promise<boolean> {
  if (!telegramId) return false;
  return !!(await db(TABLE)
    .where({ telegram_id: telegramId, link_id: linkId })
    .first('link_id'));
}

export async function rememberRemovedLink(
  db: Knex,
  telegramIds: string[],
  linkId: string,
): Promise<void> {
  if (telegramIds.length === 0) return;
  await db(TABLE)
    .insert(telegramIds.map((id) => ({ telegram_id: id, link_id: linkId })))
    .onConflict(['telegram_id', 'link_id'])
    .ignore();
}

/** Support checked this Telegram account is the link's owner's after all */
export async function forgetRemovedLinksOf(
  db: Knex,
  telegramId: string,
): Promise<number> {
  return db(TABLE).where({ telegram_id: telegramId }).del();
}

/** The member connected it themselves: it is theirs again */
export async function forgetRemovedLink(
  db: Knex,
  telegramId: string | null,
  linkId: string,
): Promise<void> {
  if (!telegramId) return;
  await db(TABLE).where({ telegram_id: telegramId, link_id: linkId }).del();
}
