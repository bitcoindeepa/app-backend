import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import {
  CeyPayBank,
  type CeyPayBankAccount,
  CeyPayService,
  ceyPayTimeoutMs,
} from '../ceypay/ceypay.service';
import { R2StorageService } from '../storage/r2-storage.service';
import {
  TelegramLoggerService,
  userField,
} from '../telegram-logger/telegram-logger.service';
import { type User, UserService } from '../user/user.service';
import { KycStatus } from '../user/enums/kyc-status.enum';
import { DiditService } from '../didit/didit.service';
import { CeyPassKycService } from '../ceypass/ceypass-kyc.service';
import {
  CeyPassApiError,
  CeyPassApiService,
  type CeyPassBankAccount,
} from '../ceypass/ceypass-api.service';
import { CeyPassEventsService } from '../ceypass/ceypass-events.service';
import { safeReturnTo } from '../auth/login-redirect';
import { CeyPayOriginatorService } from '../ceypay/ceypay-originator.service';
import { OriginatorUnavailableError } from '../ceypay/originator';
import { errorMessage } from '../../common/error-message';
import { escapeHtml } from '../../common/escape-html';
// Only the status list: an account can't be removed under a sale in flight
import { IN_FLIGHT_SELL_STATUSES } from '../sell/sell.constants';
import {
  BankAccountStatus,
  STATEMENT_CONTENT_TYPES,
  STATEMENT_MAX_BYTES,
  statementKeyPrefix,
  type StatementContentType,
} from './bank-account.constants';
import { matchAccountName } from './name-match.util';
import { adminDashboardUrl } from '../admin/auth/admin-auth.constants';
import type {
  AddBankAccountDto,
  StatementUploadDto,
} from './dto/bank-account.dto';

const BANK_LIST_CACHE_TTL_SECONDS = 60 * 60;

const beingApproved = () =>
  new ConflictException(
    'This bank account is being approved. Try again in a minute.',
  );
/**
 * How long an approve holds its claim on an account (`approving_at`): its
 * CeyPay calls (at most 3) take up to 3 × `CEYPAY_TIMEOUT`, plus a 30s margin
 * for the bounded DB steps around them, and never less than 120s. A claim
 * older than this is taken to be from an approve that crashed, and another
 * approve may take it.
 *
 * Not a hard guarantee: an approve stalled past the claim by something
 * outside these bounds (an exhausted DB pool, a statement timeout) can be
 * taken over while still running. Our record stays right (step 3 only writes
 * under its own claim), but CeyPay doesn't dedupe, so both may add the
 * account there: a duplicate CeyPay bank account, not a wrong payout.
 */
export const approvalClaimSeconds = (): number =>
  Math.max(120, Math.ceil((3 * ceyPayTimeoutMs()) / 1000) + 30);

/** Accounts not held by a live approve (no claim, or one that has expired). */
const withoutLiveClaim =
  (claimSeconds: number) =>
  (q: Knex.QueryBuilder): void =>
    void q
      .whereNull('approving_at')
      .orWhereRaw('approving_at <= now() - make_interval(secs => ?)', [
        claimSeconds,
      ]);

/** Same bank and number, compared as CeyPay could return them. */
const sameAccount = (
  b: CeyPayBankAccount,
  account: Pick<BankAccountRow, 'bank_code' | 'account_number'>,
): boolean =>
  String(b.bankCode) === String(account.bank_code) &&
  String(b.accountNumber).replace(/\D/g, '') ===
    account.account_number.replace(/\D/g, '');

/** Ignoring case and spacing; a missing name never matches. */
const sameName = (a: string | null | undefined, b: string): boolean => {
  const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
  return !!a && norm(a) === norm(b);
};

export interface BankAccountRow {
  id: string;
  user_id: string;
  bank_code: number;
  bank_name: string;
  account_number: string;
  account_name: string;
  status: BankAccountStatus;
  name_match_score: string | null;
  /** Null for an account added on CeyPass (CeyPass keeps its statement) */
  statement_key: string | null;
  /** The account on CeyPass; then `account_number` holds only its last 4 digits */
  ceypass_bank_account_id: string | null;
  rejection_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  ceypay_user_bank_id: string | null;
  /** Set while an approve is talking to CeyPay (its claim); null otherwise */
  approving_at: Date | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface UserBankAccountView {
  id: string;
  bankCode: number;
  bankName: string;
  /** Last 4 digits only */
  accountNumber: string;
  accountName: string;
  status: BankAccountStatus;
  rejectionReason: string | null;
  createdAt: string;
  reviewedAt: string | null;
  /** Added on CeyPass: CeyPass reviews it */
  onCeyPass: boolean;
}

/** A bank account verified on CeyPass (for another app) that the member can use here */
export interface CeyPassAccountOption {
  ceypassId: string;
  bankCode: number;
  bankName: string;
  /** Last 4 digits only */
  accountNumber: string;
  accountName: string;
}

/** How often a list of the member's accounts may ask CeyPass (its webhook keeps us current between) */
const CEYPASS_SYNC_EVERY_SECONDS = 10;

const lastFour = (masked: string) => masked.replace(/\D/g, '').slice(-4);

const ceypassRequired = (message: string) =>
  new ConflictException({ code: 'ceypass_required', message });

export const maskAccountNumber = (n: string) =>
  n.length <= 4 ? n : `${'•'.repeat(Math.min(n.length - 4, 6))}${n.slice(-4)}`;

const toUserView = (row: BankAccountRow): UserBankAccountView => ({
  id: row.id,
  bankCode: row.bank_code,
  bankName: row.bank_name,
  accountNumber: maskAccountNumber(row.account_number),
  accountName: row.account_name,
  status: row.status,
  rejectionReason: row.rejection_reason,
  createdAt: new Date(row.created_at).toISOString(),
  reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
  onCeyPass: row.ceypass_bank_account_id !== null,
});

const STATEMENT_KEY_PATTERN =
  /^bank-statements\/[^/]+\/[0-9a-f-]{36}\.(pdf|jpg|png)$/;

/**
 * Users' payout bank accounts. Every new account starts PENDING_REVIEW and
 * only an admin can verify it (statement vs KYC name). Verified accounts are
 * registered with CeyPay at approval time, so payouts can be sent to them.
 */
@Injectable()
export class BankAccountService implements OnModuleInit {
  private readonly logger = new Logger(BankAccountService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly redisService: RedisService,
    private readonly ceyPayService: CeyPayService,
    private readonly storage: R2StorageService,
    private readonly userService: UserService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly diditService: DiditService,
    private readonly originator: CeyPayOriginatorService,
    private readonly ceypassKyc: CeyPassKycService,
    private readonly ceypass: CeyPassApiService,
    private readonly ceypassEvents: CeyPassEventsService,
  ) {}

  onModuleInit(): void {
    // CeyPass decided (or the member removed) an account: read them again
    this.ceypassEvents.on('bank_account.updated', (userId, linkId) =>
      this.syncFromCeyPass(userId, linkId),
    );
  }

  /**
   * The name read from the member's ID, or null when it can't be read now.
   * While CeyPass runs KYC: live from CeyPass (kyc.profile, once verified;
   * a Didit approval no longer counts). Otherwise the stored Didit name,
   * fetched (and stored) if missing. first_name / last_name are the
   * Telegram profile name, which the member can change, so they are never
   * used to judge whose account this is.
   */
  async verifiedNameFor(user: User): Promise<string | null> {
    if (this.ceypassKyc.isEnabled()) {
      const kyc = await this.ceypassKyc.kycFor(user).catch((error: unknown) => {
        this.logger.warn(
          `Could not fetch the verified name for user ${user.id}: ${errorMessage(error)}`,
        );
        return null;
      });
      return kyc?.full_name ?? null;
    }
    if (user.kyc_full_name) return user.kyc_full_name;
    if (!user.kyc_session_id) return null;
    const session = await this.diditService
      .getSession(user.kyc_session_id)
      .catch((error) => {
        this.logger.warn(
          `Could not fetch the verified name for user ${user.id}: ${errorMessage(error)}`,
        );
        return null;
      });
    const name = session?.status === 'Approved' ? session.verifiedName : null;
    if (name) {
      await this.knex('user')
        .where('id', user.id)
        .update({ kyc_full_name: name });
    }
    return name;
  }

  /**
   * The member's KYC status read live from CeyPass while it runs KYC, or
   * null: then the stored (Didit) status is the answer.
   */
  private async liveKycStatus(userId: string): Promise<KycStatus | null> {
    if (!this.ceypassKyc.isEnabled()) return null;
    const user = await this.userService.getUserOrThrow(userId);
    return (await this.ceypassKyc.kycFor(user)).status;
  }

  private get knex(): Knex {
    return this.knexService.knex;
  }

  async getBanks(): Promise<CeyPayBank[]> {
    const banks = await this.redisService.getOrSet(
      CacheKeys.sell.banks(),
      BANK_LIST_CACHE_TTL_SECONDS,
      async () => {
        try {
          return await this.ceyPayService.getBanks();
        } catch (error) {
          this.logger.error(`Bank list fetch failed: ${errorMessage(error)}`);
          return null;
        }
      },
    );
    if (!banks) {
      throw new ServiceUnavailableException(
        'Bank list is unavailable, please try again shortly',
      );
    }
    return banks;
  }

  async createStatementUpload(userId: string, dto: StatementUploadDto) {
    await this.refuseWhenOnCeyPass(userId);
    if (!this.storage.isConfigured()) {
      throw new ServiceUnavailableException('Uploads are not available');
    }
    const ext = STATEMENT_CONTENT_TYPES[dto.contentType];
    const key = `${statementKeyPrefix(userId)}${randomUUID()}.${ext}`;
    const uploadUrl = await this.storage.presignUpload(
      key,
      dto.contentType,
      dto.size,
    );
    return {
      key,
      uploadUrl,
      method: 'PUT' as const,
      headers: { 'Content-Type': dto.contentType },
      maxBytes: STATEMENT_MAX_BYTES,
    };
  }

  async listForUser(userId: string): Promise<UserBankAccountView[]> {
    await this.refreshFromCeyPass(userId);
    const rows = await this.knex<BankAccountRow>('user_bank_account')
      .where({ user_id: userId, is_active: true })
      .orderBy('created_at', 'desc');
    return rows.map(toUserView);
  }

  /** The user's active, verified account, or undefined. */
  getVerifiedAccount(
    userId: string,
    db: Knex | Knex.Transaction = this.knex,
  ): Promise<BankAccountRow | undefined> {
    return db<BankAccountRow>('user_bank_account')
      .where({
        user_id: userId,
        is_active: true,
        status: BankAccountStatus.VERIFIED,
      })
      .first();
  }

  async submit(
    userId: string,
    dto: AddBankAccountDto,
  ): Promise<UserBankAccountView> {
    await this.refuseWhenOnCeyPass(userId);
    await this.assertStatementUploaded(userId, dto.statementKey);

    const bank = (await this.getBanks()).find((b) => b.code === dto.bankCode);
    if (!bank) throw new BadRequestException('Unknown bank');

    const user = await this.userService.getUserOrThrow(userId);
    const kycName = await this.verifiedNameFor(user);
    if (!kycName) {
      throw new ServiceUnavailableException(
        "We couldn't confirm the name on your verified ID yet. Please try again in a few minutes.",
      );
    }
    const { score } = matchAccountName(dto.accountName, kycName);

    const row = await this.knex.transaction(async (trx) => {
      // Serialize submissions per user
      await trx('user').where('id', userId).forUpdate().first();

      const active = await trx<BankAccountRow>('user_bank_account').where({
        user_id: userId,
        is_active: true,
      });
      if (
        active.some((a) =>
          [
            BankAccountStatus.PENDING_REVIEW,
            BankAccountStatus.VERIFIED,
          ].includes(a.status),
        )
      ) {
        throw new ConflictException(
          'You already have a bank account in review or verified. Remove it before adding another.',
        );
      }
      // A rejected copy of the same account is retired so it can be resubmitted
      const rejectedSame = active.filter(
        (a) =>
          a.bank_code === dto.bankCode &&
          a.account_number === dto.accountNumber,
      );
      if (rejectedSame.length > 0) {
        await trx('user_bank_account')
          .whereIn(
            'id',
            rejectedSame.map((a) => a.id),
          )
          .update({ is_active: false });
      }

      const [inserted] = await trx<BankAccountRow>('user_bank_account')
        .insert({
          user_id: userId,
          bank_code: dto.bankCode,
          bank_name: bank.name,
          account_number: dto.accountNumber,
          account_name: dto.accountName,
          status: BankAccountStatus.PENDING_REVIEW,
          name_match_score: String(score),
          statement_key: dto.statementKey,
        })
        .returning('*');
      return inserted;
    });

    const reviewLink = adminDashboardUrl('/bank-reviews');
    await this.telegramLogger.logAlert(
      'Bank review',
      // plain text: logAlert escapes it
      `New bank account to review\n` +
        `Name on ID: ${kycName}\n` +
        `Account name: ${dto.accountName}\n` +
        `Bank: ${bank.name}\n` +
        `Name match: ${Math.round(score * 100)}%` +
        (reviewLink ? `\n${reviewLink}` : ''),
      { fields: [userField(userId)] },
    );

    return toUserView(row);
  }

  async remove(userId: string, id: string): Promise<void> {
    await this.knex.transaction(async (trx) => {
      const row = await trx<BankAccountRow>('user_bank_account')
        .where({ id, user_id: userId, is_active: true })
        .forUpdate()
        .first();
      if (!row) throw new NotFoundException('Bank account not found');

      const inFlight = await trx('sell_order')
        .select('id')
        .where('user_bank_account_id', id)
        .whereIn('status', IN_FLIGHT_SELL_STATUSES)
        .first<{ id: string } | undefined>();
      if (inFlight) {
        throw new ConflictException(
          'This account has a sale in progress. Try again once it finishes.',
        );
      }
      const removed = await trx('user_bank_account')
        .where('id', id)
        .where(withoutLiveClaim(approvalClaimSeconds()))
        .update({
          is_active: false,
          approving_at: null,
        });
      if (removed === 0) throw beingApproved();
    });
  }

  private async assertStatementUploaded(userId: string, key: string) {
    if (
      !key.startsWith(statementKeyPrefix(userId)) ||
      !STATEMENT_KEY_PATTERN.test(key)
    ) {
      throw new BadRequestException('Invalid statement');
    }
    if (!this.storage.isConfigured()) {
      throw new ServiceUnavailableException('Uploads are not available');
    }
    const object = await this.storage.head(key);
    if (!object) {
      throw new BadRequestException('Statement upload not found');
    }
    const type = (object.contentType || '').split(';')[0].trim();
    if (
      object.size <= 0 ||
      object.size > STATEMENT_MAX_BYTES ||
      !(type in STATEMENT_CONTENT_TYPES) ||
      !key.endsWith(`.${STATEMENT_CONTENT_TYPES[type as StatementContentType]}`)
    ) {
      throw new BadRequestException(
        'Statement must be a PDF, JPEG or PNG up to 8 MB',
      );
    }
  }

  // ---- Accounts on CeyPass ---------------------------------------------
  //
  // A member linked to CeyPass adds their account on CeyPass's own page, so
  // the statement goes to CeyPass and never through us, and CeyPass reviews
  // it. We keep a row per account (last 4 digits only) and, once CeyPass has
  // verified it, read the full number once to register it with CeyPay.

  /** A member linked to CeyPass adds accounts there (409 ceypass_bank_required), not with a statement here. */
  private async refuseWhenOnCeyPass(userId: string): Promise<void> {
    if (!this.ceypass.isEnabled()) return;
    const member = await this.userService.getUserOrThrow(userId);
    if (member.ceypass_link_id) {
      throw new ConflictException({
        code: 'ceypass_bank_required',
        message: 'Add your bank account on CeyPass.',
      });
    }
  }

  /** The member's CeyPass link, or 409 ceypass_required. */
  private async linkOf(userId: string): Promise<string> {
    const user = await this.userService.getUserOrThrow(userId);
    if (!this.ceypass.isEnabled() || !user.ceypass_link_id) {
      throw ceypassRequired('Connect CeyPass first.');
    }
    return user.ceypass_link_id;
  }

  /**
   * A one-time link (15 min) to CeyPass's Add a bank account page. CeyPass
   * sends the member back to `APP_URL` + `returnTo` with `?bank=submitted` or
   * `?bank=cancelled`; the result itself comes by webhook.
   */
  async createCeyPassSession(
    userId: string,
    returnTo: string,
  ): Promise<{ url: string }> {
    const linkId = await this.linkOf(userId);
    const appUrl = process.env.APP_URL?.replace(/\/$/, '');
    if (!appUrl) throw new ServiceUnavailableException('APP_URL is not set');
    await this.assertNoCurrentAccount(this.knex, userId);
    try {
      return await this.ceypass.createBankAccountSession(
        linkId,
        `${appUrl}${safeReturnTo(returnTo)}`,
      );
    } catch (error) {
      throw this.fromCeyPass(error);
    }
  }

  /**
   * Accounts CeyPass verified for the member (for another app) that they can
   * use here without a new statement. Not the ones already here.
   */
  async ceypassOptions(userId: string): Promise<CeyPassAccountOption[]> {
    const linkId = await this.linkOf(userId);
    let accounts: CeyPassBankAccount[];
    try {
      accounts = await this.ceypass.listBankAccounts(linkId);
    } catch (error) {
      throw this.fromCeyPass(error);
    }
    const here = new Set(
      (
        await this.knex<BankAccountRow>('user_bank_account')
          .where({ user_id: userId, is_active: true })
          .whereNotNull('ceypass_bank_account_id')
          .select('ceypass_bank_account_id')
      ).map((r) => r.ceypass_bank_account_id),
    );
    return accounts
      .filter((a) => a.status === 'VERIFIED' && !here.has(a.id))
      .map((a) => ({
        ceypassId: a.id,
        bankCode: a.bankCode,
        bankName: a.bankName,
        accountNumber: lastFour(a.accountNumberMasked),
        accountName: a.holderName,
      }));
  }

  /** Use an account CeyPass already verified: registered with CeyPay at once. */
  async useCeyPassAccount(
    userId: string,
    ceypassId: string,
  ): Promise<UserBankAccountView> {
    const linkId = await this.linkOf(userId);
    let accounts: CeyPassBankAccount[];
    try {
      accounts = await this.ceypass.listBankAccounts(linkId);
    } catch (error) {
      throw this.fromCeyPass(error);
    }
    const account = accounts.find(
      (a) => a.id === ceypassId && a.status === 'VERIFIED',
    );
    if (!account) throw new NotFoundException('Bank account not found');
    await this.assertHolderIsMember(userId, account.holderName);
    const row = await this.insertFromCeyPass(userId, account, true);
    if (!row) {
      throw new ConflictException(
        'You already have a bank account in review or verified. Remove it before adding another.',
      );
    }
    return toUserView(await this.verifyFromCeyPass(row.id, linkId));
  }

  /** Reads CeyPass again when the member looks at their accounts (at most every 10 s). */
  private async refreshFromCeyPass(userId: string): Promise<void> {
    if (!this.ceypass.isEnabled()) return;
    const user = await this.userService.getUserOrThrow(userId);
    if (!user.ceypass_link_id) return;
    const due = await this.redisService.setIfAbsent(
      `dca:ceypass-bank-sync:${userId}`,
      CEYPASS_SYNC_EVERY_SECONDS,
    );
    if (!due) return;
    try {
      await this.syncFromCeyPass(userId, user.ceypass_link_id);
    } catch (error) {
      // The stored accounts are shown; the webhook brings the change
      this.logger.warn(
        `CeyPass bank sync for ${userId} failed: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Brings the member's CeyPass accounts here (webhook `bank_account.updated`
   * and list refreshes): ones they submitted through us appear, CeyPass's
   * decisions are applied, and a verified one is registered with CeyPay. An
   * account gone from CeyPass is retired here (unless a sale on it is in
   * flight). Throws when CeyPass or CeyPay can't be reached, so the webhook
   * is sent again.
   */
  async syncFromCeyPass(userId: string, linkId: string): Promise<void> {
    const accounts = await this.ceypass.listBankAccounts(linkId);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const rows = await this.knex<BankAccountRow>('user_bank_account')
      .where({ user_id: userId, is_active: true })
      .whereNotNull('ceypass_bank_account_id');
    // Also the ones the member removed here: they stay removed (a removed
    // account they want back is used again from ceypass-options), and so do
    // ones we refused (CeyPass still says VERIFIED: it would fail again)
    const removed = await this.knex<BankAccountRow>('user_bank_account')
      .where({ user_id: userId, is_active: false })
      .whereNotNull('ceypass_bank_account_id')
      .where((q) => {
        void q
          .whereNot('status', BankAccountStatus.REJECTED)
          .orWhere('reviewed_by', 'bitcoindeepa');
      })
      .pluck('ceypass_bank_account_id');
    const known = new Set([
      ...rows.map((r) => r.ceypass_bank_account_id),
      ...removed,
    ]);

    // Submitted through our session, not here yet
    for (const account of accounts) {
      if (
        account.submittedByUs &&
        !known.has(account.id) &&
        account.status !== 'REJECTED'
      ) {
        const row = await this.insertFromCeyPass(userId, account, false);
        if (row) rows.push(row);
        else
          this.logger.warn(
            `CeyPass bank account ${account.id} for ${userId} not added: another account is current`,
          );
      }
    }

    for (const row of rows) {
      const account = byId.get(row.ceypass_bank_account_id!);
      if (!account) {
        await this.retireGone(row);
      } else if (row.status !== BankAccountStatus.PENDING_REVIEW) {
        continue;
      } else if (account.status === 'REJECTED') {
        await this.rejectFromCeyPass(row, account.rejectionReason);
      } else if (account.status === 'VERIFIED') {
        try {
          await this.verifyFromCeyPass(row.id, linkId);
        } catch (error) {
          // Ours to fix (KYC, originator, another approve), or refused and
          // rejected here with one alert: not retried
          if (
            error instanceof ConflictException ||
            error instanceof UnprocessableEntityException
          )
            continue;
          throw error;
        }
      }
    }
  }

  /** A row for a CeyPass account; undefined when another account is current. */
  private async insertFromCeyPass(
    userId: string,
    account: CeyPassBankAccount,
    refuseWhenCurrent: boolean,
  ): Promise<BankAccountRow | undefined> {
    return this.knex.transaction(async (trx) => {
      await trx('user').where('id', userId).forUpdate().first();
      const existing = await trx<BankAccountRow>('user_bank_account')
        .where({
          user_id: userId,
          is_active: true,
          ceypass_bank_account_id: account.id,
        })
        .first();
      if (existing) return refuseWhenCurrent ? undefined : existing;
      const current = await trx<BankAccountRow>('user_bank_account')
        .where({ user_id: userId, is_active: true })
        .whereIn('status', [
          BankAccountStatus.PENDING_REVIEW,
          BankAccountStatus.VERIFIED,
        ])
        .first();
      if (current) return undefined;
      const last4 = lastFour(account.accountNumberMasked);
      // A rejected copy of the same account is retired (unique per number)
      await trx('user_bank_account')
        .where({
          user_id: userId,
          is_active: true,
          bank_code: account.bankCode,
          account_number: last4,
        })
        .update({ is_active: false });
      const [inserted] = await trx<BankAccountRow>('user_bank_account')
        .insert({
          user_id: userId,
          bank_code: account.bankCode,
          bank_name: account.bankName,
          account_number: last4,
          account_name: account.holderName,
          status: BankAccountStatus.PENDING_REVIEW,
          name_match_score: null,
          statement_key: null,
          ceypass_bank_account_id: account.id,
        })
        .returning('*');
      return inserted;
    });
  }

  /**
   * The account's holder must be the person on this member's verified ID.
   * CeyPass checks the holder against its own verified person, but a member
   * Didit verified here can be linked to someone else's CeyPass account (a
   * relative's email). 422 otherwise.
   */
  private async assertHolderIsMember(
    userId: string,
    holderName: string,
    { unreadable = 'refuse' }: { unreadable?: 'refuse' | 'later' } = {},
  ): Promise<void> {
    const user = await this.userService.getUserOrThrow(userId);
    const kycName = await this.verifiedNameFor(user);
    // No verified name to compare with (KYC not approved right now, or
    // CeyPass/Didit couldn't be read): not a mismatch. The sync tries again
    // later (409, no alert) instead of rejecting the account for good
    if (!kycName && unreadable === 'later') {
      throw new ConflictException(
        "We couldn't check the name on this bank account yet. Try again later.",
      );
    }
    if (!kycName || !matchAccountName(holderName, kycName).isMatch) {
      throw new UnprocessableEntityException({
        code: 'holder_name_mismatch',
        message:
          "The name on this bank account doesn't match your verified ID, so it can't be used here.",
      });
    }
  }

  /** CeyPass verified it: register with CeyPay (the full number read for this call only) and verify. */
  private async verifyFromCeyPass(
    id: string,
    linkId: string,
  ): Promise<BankAccountRow> {
    const row = await this.knex<BankAccountRow>('user_bank_account')
      .where({ id })
      .first();
    if (row) {
      try {
        await this.assertHolderIsMember(row.user_id, row.account_name, {
          unreadable: 'later',
        });
      } catch (error) {
        if (error instanceof UnprocessableEntityException) {
          await this.refuseCeyPassAccount(
            row,
            "The name on this account doesn't match your verified ID.",
            "A bank account CeyPass verified wasn't used here: the holder name doesn't match the member's verified ID.",
          );
        }
        throw error;
      }
    }
    const claim = await this.claimApproval(id, 'ceypass');
    let detail: { bankCode: number; accountNumber: string };
    try {
      detail = await this.ceypass.getPayoutDetail(
        linkId,
        claim.account.ceypass_bank_account_id!,
      );
    } catch (error) {
      await this.releaseApprovalClaim(id, claim.claimedAt);
      throw this.fromCeyPass(error);
    }
    // Pay only the account this row describes: a mixed-up answer would send
    // the member's rupees to someone else's number
    if (
      String(detail.bankCode) !== String(claim.account.bank_code) ||
      lastFour(detail.accountNumber) !== claim.account.account_number
    ) {
      await this.releaseApprovalClaim(id, claim.claimedAt);
      await this.refuseCeyPassAccount(
        claim.account,
        "We couldn't check this account. Please contact support.",
        "CeyPass's payout detail doesn't match the account it verified, so it wasn't registered with CeyPay.",
      );
      throw new ConflictException(
        "We couldn't check this bank account. Please contact support.",
      );
    }
    return this.registerAndVerify(claim, 'ceypass', detail.accountNumber);
  }

  /**
   * CeyPass verified it but we can't use it: rejected here with the reason
   * (the member is told, and later syncs skip it), and one alert. An account
   * already decided isn't alerted again.
   */
  private async refuseCeyPassAccount(
    row: BankAccountRow,
    reason: string,
    alert: string,
  ): Promise<void> {
    if (!(await this.rejectFromCeyPass(row, reason, 'bitcoindeepa'))) return;
    await this.telegramLogger.logAlert('Bank account', alert, {
      level: 'stopped',
      fields: [
        userField(row.user_id),
        ['CeyPass account', row.ceypass_bank_account_id!, 'code'],
      ],
    });
  }

  /** True when this call rejected it. */
  private async rejectFromCeyPass(
    row: BankAccountRow,
    reason: string | null,
    reviewer = 'ceypass',
  ): Promise<boolean> {
    const text = reason ?? 'Not approved';
    const updated = await this.knex('user_bank_account')
      .where({
        id: row.id,
        is_active: true,
        status: BankAccountStatus.PENDING_REVIEW,
      })
      .where(withoutLiveClaim(approvalClaimSeconds()))
      .update({
        status: BankAccountStatus.REJECTED,
        rejection_reason: text,
        reviewed_by: reviewer,
        reviewed_at: this.knex.fn.now(),
      });
    if (updated === 0) return false;
    await this.telegramLogger.notifyUser(
      row.user_id,
      `❌ <b>Bank account not approved</b>\n` +
        `${escapeHtml(row.bank_name)} ${maskAccountNumber(row.account_number)}: ${escapeHtml(text)}\n` +
        `You can add another account.`,
    );
    return true;
  }

  /** Removed on CeyPass: retired here, unless a sale on it is still in flight. */
  private async retireGone(row: BankAccountRow): Promise<void> {
    try {
      await this.remove(row.user_id, row.id);
      this.logger.log(
        `Bank account ${row.id} retired: no longer on CeyPass for this member`,
      );
    } catch (error) {
      this.logger.warn(
        `Bank account ${row.id} is gone from CeyPass but stays for now: ${errorMessage(error)}`,
      );
    }
  }

  private async assertNoCurrentAccount(
    db: Knex | Knex.Transaction,
    userId: string,
  ): Promise<void> {
    const current = await db<BankAccountRow>('user_bank_account')
      .where({ user_id: userId, is_active: true })
      .whereIn('status', [
        BankAccountStatus.PENDING_REVIEW,
        BankAccountStatus.VERIFIED,
      ])
      .first();
    if (current) {
      throw new ConflictException(
        'You already have a bank account in review or verified. Remove it before adding another.',
      );
    }
  }

  /** A CeyPass refusal as our answer: its 4xx means our setup or the member's consent. */
  private fromCeyPass(error: unknown): Error {
    if (error instanceof CeyPassApiError && error.status === 403) {
      // Linked before bank accounts were asked for: connecting again asks
      return new ConflictException({
        code: 'ceypass_consent_required',
        message: 'Allow Bitcoin Deepa to use your bank accounts on CeyPass.',
      });
    }
    if (error instanceof CeyPassApiError && error.status === 404) {
      return new NotFoundException('Bank account not found');
    }
    this.logger.error(`CeyPass bank call failed: ${errorMessage(error)}`);
    return new ServiceUnavailableException(
      'Bank accounts are unavailable right now. Try again in a minute.',
    );
  }

  // ---- Admin review ----------------------------------------------------

  async statementUrl(id: string): Promise<{ url: string }> {
    const row = await this.knex<BankAccountRow>('user_bank_account')
      .where('id', id)
      .first();
    if (!row?.statement_key) {
      throw new NotFoundException('Bank account not found');
    }
    return { url: await this.storage.presignDownload(row.statement_key) };
  }

  /**
   * Verify an account: register it with CeyPay (aggregator user + bank
   * account), then mark it VERIFIED. If CeyPay fails the account stays
   * PENDING_REVIEW.
   *
   * Claim / call / record, so no transaction or row lock is held while
   * CeyPay answers (up to 10s per call): a lock on the member's `user` row
   * would block every insert that references them (a login's session, a
   * payment, a sell quote) for that long.
   * 1. Claim: a short transaction sets `approving_at`, so a second approve
   *    gets 409 instead of registering the account twice. A claim older than
   *    approvalClaimSeconds() (a crashed approve) can be taken over. Reject
   *    and the member's remove also get 409 while a live claim holds.
   * 2. CeyPay, with nothing held. CeyPay doesn't dedupe bank accounts, so an
   *    account it already has for the member with the same bank, number and
   *    name (an earlier approve whose answer or commit was lost) is reused
   *    instead of added again. Same number under another name (a rejected
   *    name, resubmitted corrected) is added anew: payouts must go out under
   *    the name a reviewer approved.
   * 3. Record: a short transaction re-checks KYC and sets VERIFIED only if
   *    this approve's claim still holds.
   */
  async approve(id: string, reviewer: string): Promise<BankAccountRow> {
    const claim = await this.claimApproval(id);
    return this.registerAndVerify(
      claim,
      reviewer,
      claim.account.account_number,
    );
  }

  /**
   * Steps 2 and 3 of `approve`, for a claimed account: `accountNumber` is the
   * full number (an account added on CeyPass keeps only the last 4 digits
   * here, so it is read from CeyPass for this call).
   */
  private async registerAndVerify(
    {
      account,
      user,
      claimedAt,
    }: Awaited<ReturnType<BankAccountService['claimApproval']>>,
    reviewer: string,
    accountNumber: string,
  ): Promise<BankAccountRow> {
    const id = account.id;
    let ceypayBank: CeyPayBankAccount;
    try {
      // Posted on every approve, with the identity Didit verified: CeyPay keeps
      // it as the member's originator record (Travel Rule), and a re-post
      // refreshes it. Idempotent on our user id, so it's the same CeyPay user
      const posted = await this.originator.post(user.id);
      let ceypayUserId = user.ceypay_user_id;
      if (!ceypayUserId) {
        ceypayUserId = posted.userId;
        // Bounded, so a wait on the member's row can't outlast the claim (the
        // only DB write between the claim and the CeyPay calls)
        await this.knex.transaction(async (trx) => {
          await trx.raw("SET LOCAL lock_timeout = '5s'");
          await trx('user')
            .where('id', user.id)
            .whereNull('ceypay_user_id')
            .update({ ceypay_user_id: ceypayUserId });
        });
      }
      const listed: unknown =
        await this.ceyPayService.listBankAccounts(ceypayUserId);
      // CeyPay answers a bare array (checked against its code). Anything else
      // is refused rather than read as "none", which would add a duplicate
      if (!Array.isArray(listed)) {
        throw new Error(
          'CeyPay returned an unexpected bank account list (not an array)',
        );
      }
      const known = (listed as CeyPayBankAccount[]).filter((b) =>
        sameAccount(b, {
          bank_code: account.bank_code,
          account_number: accountNumber,
        }),
      );
      const existing = known.find((b) =>
        sameName(b.accountName, account.account_name),
      );
      if (!existing && known.length > 0) {
        this.logger.warn(
          `Bank account ${id}: CeyPay already has ${known.map((b) => b.userBankId).join(', ')} for this number under another name; adding it under the approved name`,
        );
      }
      ceypayBank =
        existing ??
        (await this.ceyPayService.addBankAccount(ceypayUserId, {
          bankCode: account.bank_code,
          accountNumber,
          accountName: account.account_name,
        }));
    } catch (error) {
      await this.releaseApprovalClaim(id, claimedAt);
      this.logger.error(
        `Registering bank account ${id} with CeyPay failed: ${errorMessage(error)}`,
      );
      if (error instanceof OriginatorUnavailableError) {
        throw new UnprocessableEntityException(
          `Could not register the member with CeyPay: ${error.message}`,
        );
      }
      throw new BadGatewayException(
        `Could not register the account with CeyPay: ${errorMessage(error)}`,
      );
    }

    // KYC on CeyPass: read live with nothing held (never across a lock)
    const liveKyc = await this.liveKycStatus(account.user_id);
    const outcome = await this.knex.transaction(async (trx) => {
      // FOR SHARE: holds off a KYC change until we commit, without blocking
      // inserts that reference the member (they only need FOR KEY SHARE)
      const current = await trx('user')
        .where('id', account.user_id)
        .forShare()
        .first<{ kyc_status: KycStatus }>();
      const kycStatus = liveKyc ?? current.kyc_status;
      if (kycStatus !== KycStatus.APPROVED) {
        return { kycStatus } as const;
      }
      const [updated] = await trx<BankAccountRow>('user_bank_account')
        .where({
          id,
          is_active: true,
          status: BankAccountStatus.PENDING_REVIEW,
          approving_at: claimedAt,
        })
        .update({
          status: BankAccountStatus.VERIFIED,
          ceypay_user_bank_id: ceypayBank.userBankId,
          reviewed_by: reviewer,
          reviewed_at: trx.fn.now(),
          rejection_reason: null,
          approving_at: null,
        })
        .returning('*');
      return { row: updated } as const;
    });
    if ('kycStatus' in outcome) {
      // Registered at CeyPay but not verified here; a later approve reuses it
      await this.releaseApprovalClaim(id, claimedAt);
      throw new ConflictException(
        `The member's KYC is no longer approved (${outcome.kycStatus})`,
      );
    }
    const row = outcome.row;
    if (!row) {
      // Removed, rejected or taken over by another approve meanwhile
      this.logger.warn(
        `Bank account ${id} changed while it was being approved; registered at CeyPay as ${ceypayBank.userBankId} but not verified`,
      );
      throw new ConflictException(
        'The bank account changed while it was being approved',
      );
    }

    await this.telegramLogger.notifyUser(
      row.user_id,
      `✅ <b>Bank account verified</b>\n` +
        `${escapeHtml(row.bank_name)} ${maskAccountNumber(row.account_number)} is ready. You can now receive payouts to it.`,
    );
    this.logger.log(`Bank account ${id} verified by ${reviewer}`);
    return row;
  }

  async reject(
    id: string,
    reason: string,
    reviewer: string,
  ): Promise<BankAccountRow> {
    const row = await this.knex.transaction(async (trx) => {
      await this.lockPending(trx, id);
      const [updated] = await trx<BankAccountRow>('user_bank_account')
        .where('id', id)
        // Not while an approve is registering it at CeyPay: the approve
        // decides (approve then reject the verified account if needed)
        .where(withoutLiveClaim(approvalClaimSeconds()))
        .update({
          status: BankAccountStatus.REJECTED,
          rejection_reason: reason,
          reviewed_by: reviewer,
          reviewed_at: trx.fn.now(),
          approving_at: null,
        })
        .returning('*');
      if (!updated) throw beingApproved();
      return updated;
    });

    await this.telegramLogger.notifyUser(
      row.user_id,
      `❌ <b>Bank account not approved</b>\n` +
        `${escapeHtml(row.bank_name)} ${maskAccountNumber(row.account_number)}: ${escapeHtml(reason)}\n` +
        `You can add another account.`,
    );
    this.logger.log(`Bank account ${id} rejected by ${reviewer}: ${reason}`);
    return row;
  }

  private async lockPending(
    trx: Knex.Transaction,
    id: string,
    source: 'admin' | 'ceypass' = 'admin',
  ): Promise<BankAccountRow> {
    const account = await trx<BankAccountRow>('user_bank_account')
      .where({ id, is_active: true })
      .forUpdate()
      .first();
    if (!account) throw new NotFoundException('Bank account not found');
    // CeyPass reviews the accounts added there; ours only the rest
    if ((account.ceypass_bank_account_id !== null) !== (source === 'ceypass')) {
      throw new ConflictException(
        source === 'admin'
          ? 'CeyPass reviews this bank account'
          : 'This bank account is reviewed here',
      );
    }
    if (account.status !== BankAccountStatus.PENDING_REVIEW) {
      throw new ConflictException(
        `Bank account is not pending review (${account.status})`,
      );
    }
    return account;
  }

  /**
   * Step 1 of `approve`: in a short transaction, check the account and the
   * member's KYC and claim the approval. Nothing remote happens inside, and
   * the member's `user` row is only read, not locked.
   */
  private async claimApproval(
    id: string,
    source: 'admin' | 'ceypass' = 'admin',
  ) {
    // KYC on CeyPass: read live before the transaction (nothing held)
    const owner = await this.knex('user_bank_account')
      .where('id', id)
      .first<{ user_id: string } | undefined>('user_id');
    const liveKyc = owner ? await this.liveKycStatus(owner.user_id) : null;
    return this.knex.transaction(async (trx) => {
      const account = await this.lockPending(trx, id, source);
      const user = await trx('user').where('id', account.user_id).first<{
        id: string;
        ceypay_user_id: string | null;
        kyc_status: KycStatus;
      }>();
      const kycStatus =
        account.user_id === owner?.user_id && liveKyc
          ? liveKyc
          : user.kyc_status;
      if (kycStatus !== KycStatus.APPROVED) {
        throw new ConflictException(
          `The member's KYC is no longer approved (${kycStatus})`,
        );
      }
      const [claimed] = await trx<BankAccountRow>('user_bank_account')
        .where('id', id)
        .where(withoutLiveClaim(approvalClaimSeconds()))
        // clock_timestamp(), not now() (the transaction's start): a wait for
        // the row lock above mustn't use up the claim. Milliseconds, so the
        // JS Date read back matches it exactly in step 3
        .update({
          approving_at: trx.raw(
            "date_trunc('milliseconds', clock_timestamp())",
          ),
        })
        .returning('*');
      if (!claimed) throw beingApproved();
      return { account: claimed, user, claimedAt: claimed.approving_at! };
    });
  }

  /** Give the claim back so the account can be approved again at once. */
  private async releaseApprovalClaim(id: string, claimedAt: Date) {
    try {
      await this.knex('user_bank_account')
        .where({ id, approving_at: claimedAt })
        .update({ approving_at: null });
    } catch (error) {
      // It expires after approvalClaimSeconds() anyway
      this.logger.warn(
        `Releasing the approval claim on bank account ${id} failed: ${errorMessage(error)}`,
      );
    }
  }
}
