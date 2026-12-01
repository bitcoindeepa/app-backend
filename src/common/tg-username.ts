/** Telegram usernames: 4-32 of letters, digits and _ (anything else isn't stored) */
const TG_USERNAME_PATTERN = /^[A-Za-z0-9_]{4,32}$/;

/** "@Kasun_77 " → "Kasun_77"; null when it isn't a Telegram username */
export const cleanTgUsername = (value?: string | null): string | null => {
  const name = value?.trim().replace(/^@/, '');
  return name && TG_USERNAME_PATTERN.test(name) ? name : null;
};
