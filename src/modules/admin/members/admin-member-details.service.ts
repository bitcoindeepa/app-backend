import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { errorMessage } from '../../../common/error-message';
import {
  CeyPassApiService,
  type CeyPassBankAccount,
} from '../../ceypass/ceypass-api.service';
import type { CeyPassState } from '../../ceypass/ceypass-state';
import { KnexService } from '../../knex/knex.service';

export interface AdminMemberWallet {
  id: string;
  kind: 'telegram' | 'web';
  /** Telegram account of a 'telegram' wallet */
  telegramId: string | null;
  label: string | null;
  /** Whether their CeyPass account links this Telegram account; null = never confirmed */
  ceypassTelegram: 'linked' | 'unlinked' | null;
  createdAt: string;
  /** No longer used (its member was retired); null = open */
  closedAt: string | null;
}

export interface AdminMemberBankAccount {
  /** CeyPass account id, or our row id for an account kept here */
  id: string;
  bankName: string;
  /** Last 4 digits only, as ••••1234 */
  accountNumber: string;
  holderName: string;
  status: string;
  rejectionReason: string | null;
  /** CeyPass's default for the member; null for an account kept here */
  isDefault: boolean | null;
  /** Sells pay out to this one */
  payout: boolean;
  /** Came from CeyPass (a pointer kept here, or read live) */
  fromCeyPass: boolean;
}

export interface AdminMemberDetails {
  wallets: AdminMemberWallet[];
  /**
   * Read live from CeyPass for a connected member, else the accounts kept
   * here: added before CeyPass, or the CeyPass ones last chosen while the
   * link worked (`fromCeyPass`). null = CeyPass couldn't be read
   */
  bankAccounts: AdminMemberBankAccount[] | null;
  /** Where `bankAccounts` came from */
  bankSource: 'ceypass' | 'stored';
}

interface WalletRow {
  id: string;
  kind: 'telegram' | 'web';
  telegram_id: string | null;
  label: string | null;
  ceypass_telegram: 'linked' | 'unlinked' | null;
  created_at: Date;
  closed_at: Date | null;
}

interface StoredBankRow {
  id: string;
  bank_name: string;
  account_number: string;
  account_name: string;
  status: string;
  rejection_reason: string | null;
  ceypass_bank_account_id: string | null;
  ceypay_user_bank_id: string | null;
}

/** ••••1234, whatever the source (a full number here, a masked one from CeyPass) */
const lastFour = (number: string) =>
  `••••${number.replace(/\D/g, '').slice(-4)}`;

/**
 * One member's wallets and bank accounts, for the admin details sheet. Read
 * only: unlike the member's own payout picker, it never moves their payout
 * account, registers one with CeyPay or retires a row.
 */
@Injectable()
export class AdminMemberDetailsService {
  private readonly logger = new Logger(AdminMemberDetailsService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly ceypass: CeyPassApiService,
  ) {}

  private get knex() {
    return this.knexService.knex;
  }

  async details(memberId: string): Promise<AdminMemberDetails> {
    const member = await this.knex('user').where({ id: memberId }).first<
      | {
          id: string;
          ceypass_link_id: string | null;
          ceypass_state: CeyPassState | null;
        }
      | undefined
    >('id', 'ceypass_link_id', 'ceypass_state');
    if (!member) throw new NotFoundException('Member not found');

    const [wallets, stored] = await Promise.all([
      this.knex('member_wallet')
        .where({ user_id: member.id })
        // Open ones first, then oldest first
        .orderByRaw('closed_at is not null, created_at asc')
        .select<WalletRow[]>(
          'id',
          'kind',
          'telegram_id',
          'label',
          'ceypass_telegram',
          'created_at',
          'closed_at',
        ),
      this.knex('user_bank_account')
        .where({ user_id: member.id, is_active: true })
        .orderBy('created_at', 'desc')
        .select<
          StoredBankRow[]
        >('id', 'bank_name', 'account_number', 'account_name', 'status', 'rejection_reason', 'ceypass_bank_account_id', 'ceypay_user_bank_id'),
    ]);
    // Sells pay out to the active verified row: for a connected member the one
    // pointing at their chosen CeyPass account and registered with CeyPay
    // (as the payout picker's ensureChosen reads it)
    const payoutRow =
      stored.find(
        (row) =>
          row.status === 'VERIFIED' &&
          row.ceypass_bank_account_id &&
          row.ceypay_user_bank_id,
      ) ??
      (member.ceypass_link_id
        ? undefined
        : stored.find((row) => row.status === 'VERIFIED'));

    // Connected and fine: CeyPass has the accounts. A dead or held link can't
    // be read (404 / 403), so show what we kept
    const live =
      member.ceypass_link_id &&
      !member.ceypass_state &&
      this.ceypass.isEnabled();
    let bankAccounts: AdminMemberBankAccount[] | null;
    if (live) {
      bankAccounts = await this.ceypass
        .listBankAccounts(member.ceypass_link_id!)
        .then((accounts) =>
          accounts.map((account) => fromCeyPass(account, payoutRow)),
        )
        .catch((error: unknown) => {
          this.logger.warn(
            `Admin member details: CeyPass bank accounts unreadable for ${member.id} (${errorMessage(error)})`,
          );
          return null;
        });
    } else {
      bankAccounts = stored.map((row) => ({
        id: row.id,
        bankName: row.bank_name,
        accountNumber: lastFour(row.account_number),
        holderName: row.account_name,
        status: row.status,
        rejectionReason: row.rejection_reason,
        isDefault: null,
        payout: row.id === payoutRow?.id,
        fromCeyPass: row.ceypass_bank_account_id !== null,
      }));
    }

    return {
      wallets: wallets.map((row) => ({
        id: row.id,
        kind: row.kind,
        telegramId: row.telegram_id === null ? null : String(row.telegram_id),
        label: row.label,
        ceypassTelegram: row.ceypass_telegram,
        createdAt: new Date(row.created_at).toISOString(),
        closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
      })),
      bankAccounts,
      bankSource: live ? 'ceypass' : 'stored',
    };
  }
}

const fromCeyPass = (
  account: CeyPassBankAccount,
  payoutRow: StoredBankRow | undefined,
): AdminMemberBankAccount => ({
  id: account.id,
  bankName: account.bankName,
  accountNumber: lastFour(account.accountNumberMasked),
  holderName: account.holderName,
  status: account.status,
  rejectionReason: account.rejectionReason,
  isDefault: account.isDefault,
  // As the payout picker sees it: a chosen account CeyPass no longer has
  // verified isn't paid to (the member's next read moves payouts off it)
  payout:
    account.status === 'VERIFIED' &&
    account.id === payoutRow?.ceypass_bank_account_id,
  fromCeyPass: true,
});
