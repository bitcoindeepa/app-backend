import {
  botUserOf,
  botUserOfRecord,
  primaryWalletKey,
  type WalletRef,
} from './member-wallet';
import { accountIdForTelegramId } from '../user/member-id';

const TG = '100000001';
const TG_ACCOUNT = accountIdForTelegramId(TG);
const APP = '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f';

const telegram = (user_id: string, telegram_id = TG): WalletRef => ({
  user_id,
  kind: 'telegram',
  telegram_id,
  app_account_id: null,
});

describe('member wallets', () => {
  describe('botUserOf', () => {
    it("names a member's own Telegram wallet by user.id, as before", () => {
      expect(botUserOf(telegram(TG))).toBe(TG); // before the re-key
      expect(botUserOf(telegram(TG_ACCOUNT))).toBe(TG_ACCOUNT);
    });

    it("names another Telegram account's wallet by its account ID", () => {
      expect(botUserOf(telegram(APP))).toBe(TG_ACCOUNT);
      expect(botUserOf(telegram(accountIdForTelegramId('42')))).toBe(
        TG_ACCOUNT,
      );
    });

    it('names an app wallet by its account ID', () => {
      expect(
        botUserOf({
          user_id: APP,
          kind: 'web',
          telegram_id: null,
          app_account_id: APP,
        }),
      ).toBe(APP);
    });

    it('refuses a wallet without its ID', () => {
      expect(() => botUserOf(telegram(TG, 'x'))).toThrow();
      expect(() =>
        botUserOf({
          user_id: APP,
          kind: 'web',
          telegram_id: null,
          app_account_id: null,
        }),
      ).toThrow();
    });
  });

  it("a record without a wallet uses the member's own id", () => {
    expect(botUserOfRecord(TG, null)).toBe(TG);
    expect(botUserOfRecord(TG, { kind: undefined })).toBe(TG);
    expect(
      botUserOfRecord(TG_ACCOUNT, {
        kind: 'telegram',
        telegram_id: TG,
        app_account_id: null,
      }),
    ).toBe(TG_ACCOUNT);
  });

  describe('primaryWalletKey', () => {
    it('is the app wallet of a member who joined without Telegram', () => {
      expect(primaryWalletKey({ id: APP, telegram_id: TG })).toEqual({
        kind: 'web',
        app_account_id: APP,
      });
    });

    it("is a Telegram member's Telegram wallet", () => {
      expect(primaryWalletKey({ id: TG_ACCOUNT, telegram_id: TG })).toEqual({
        kind: 'telegram',
        telegram_id: TG,
      });
      // Old shape, column not filled yet
      expect(primaryWalletKey({ id: TG, telegram_id: null })).toEqual({
        kind: 'telegram',
        telegram_id: TG,
      });
    });

    it('is null without either', () => {
      expect(
        primaryWalletKey({ id: TG_ACCOUNT, telegram_id: null }),
      ).toBeNull();
    });
  });
});
