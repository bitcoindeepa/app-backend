import {
  accountIdForTelegramId,
  accountIdOf,
  botUserRef,
  botUserSelector,
  isAccountId,
  isAppAccountId,
  isTelegramAccountId,
  isTelegramId,
  stableMemberRef,
  telegramIdOf,
  telegramIdOfMember,
} from './member-id';

// Same vectors as the bot (internal/telegram/account_test.go), checked with
// Python: uuid.uuid5(UUID("484eb627-3584-4d97-af4a-5f90609c1f57"), "111")
const ALICE = '5e687c9e-1a1f-5f4c-8f72-a92e9e6e07db';
const APP_ONLY = '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f';

describe('member ids', () => {
  it('computes the same account ID as the bot', () => {
    expect(accountIdForTelegramId('111')).toBe(ALICE);
    expect(accountIdForTelegramId('123456789')).toBe(
      '59606dd9-7d92-5754-88de-3fc0ad8e251d',
    );
  });

  it('refuses to compute an account ID from anything but a Telegram ID', () => {
    for (const bad of ['', '0', '0111', '-1', '1e3', ALICE]) {
      expect(() => accountIdForTelegramId(bad)).toThrow();
    }
  });

  it('tells Telegram IDs and account IDs apart', () => {
    expect(isTelegramId('111')).toBe(true);
    expect(isTelegramId(String(Number.MAX_SAFE_INTEGER))).toBe(true);
    // Above 2^53 a JS number (and the bot's JSON) can't hold it exactly
    expect(isTelegramId('9007199254740993')).toBe(false);
    expect(isTelegramId('12345678901234567')).toBe(false);
    expect(isTelegramId(ALICE)).toBe(false);
    expect(isAccountId(ALICE)).toBe(true);
    expect(isAccountId(ALICE.toUpperCase())).toBe(false);
    expect(isAccountId('111')).toBe(false);
  });

  it('reads a Telegram member', () => {
    expect(telegramIdOf('111')).toBe('111');
    expect(accountIdOf('111')).toBe(ALICE);
    expect(botUserRef('111')).toBe('111');
    expect(botUserSelector('111')).toEqual({ telegram_id: 111 });
  });

  it('reads a member without Telegram', () => {
    expect(telegramIdOf(APP_ONLY)).toBeNull();
    expect(accountIdOf(APP_ONLY)).toBe(APP_ONLY);
    expect(botUserRef(APP_ONLY)).toBe(APP_ONLY);
    expect(botUserSelector(APP_ONLY)).toEqual({ account_id: APP_ONLY });
  });

  it('never names the bot user with anything else', () => {
    for (const bad of ['', 'alice', '@alice', ' 111', ALICE.toUpperCase()]) {
      expect(() => botUserRef(bad)).toThrow();
      expect(() => accountIdOf(bad)).toThrow();
    }
  });

  it('tells Telegram (v5) and app (v4) account IDs apart', () => {
    expect(isTelegramAccountId(ALICE)).toBe(true);
    expect(isAppAccountId(ALICE)).toBe(false);
    expect(isAppAccountId(APP_ONLY)).toBe(true);
    expect(isTelegramAccountId(APP_ONLY)).toBe(false);
    expect(isAppAccountId('111')).toBe(false);
  });

  it('reads the Telegram ID from telegram_id, or an old-shape id', () => {
    expect(telegramIdOfMember({ id: ALICE, telegram_id: '111' })).toBe('111');
    expect(telegramIdOfMember({ id: '111', telegram_id: null })).toBe('111');
    expect(telegramIdOfMember({ id: APP_ONLY, telegram_id: null })).toBeNull();
    // A web member who added Telegram later
    expect(telegramIdOfMember({ id: APP_ONLY, telegram_id: 222 })).toBe('222');
  });

  it('keeps the id outside records were given before the re-key', () => {
    expect(stableMemberRef({ id: '111' })).toBe('111');
    expect(stableMemberRef({ id: ALICE, telegram_id: '111' })).toBe('111');
    expect(stableMemberRef({ id: APP_ONLY, telegram_id: null })).toBe(APP_ONLY);
    // Telegram added to a member who joined without it: still their own id
    expect(stableMemberRef({ id: APP_ONLY, telegram_id: '222' })).toBe(
      APP_ONLY,
    );
  });
});
