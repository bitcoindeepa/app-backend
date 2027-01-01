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
import { InboxService } from '../notification/inbox.service';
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
import { liveCeyPassLink } from '../ceypass/ceypass-state';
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
  /**
   * The account on CeyPass; then `account_number` holds only its last 4
   * digits, unless we verified it here and pushed it (`ceypass_import`)
   */
  ceypass_bank_account_id: string | null;
  /** CeyPass's answer when we pushed this account (ceypass-import.ts) */
  ceypass_import?: string | null;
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

/** GET /bank-accounts item for a member whose accounts are on CeyPass (`id` = the CeyPass account id) */
export interface PayoutPickerItem extends UserBankAccountView {
  ceypassId: string;
  /** The member's default account on CeyPass */
  isDefault: boolean;
  /** Payouts go to this one */
  chosen: boolean;
  /** Verified on CeyPass: can be chosen */
  selectable: boolean;
  /** This read moved payouts to it: the chosen one was removed or is no longer verified on CeyPass */
  fellBack: boolean;
}

/** How often a list of the member's accounts may ask CeyPass (its webhook keeps us current between) */
const CEYPASS_SYNC_EVERY_SECONDS = 10;

/** A CeyPass bank decision older than this is not news to the member */
const DECISION_NEWS_DAYS = 3;

const lastFour = (masked: string) => masked.replace(/\D/g, '').slice(-4);

const ceypassRequired = (message: string) =>
  new ConflictException({ code: 'ceypass_required', message });

export const maskAccountNumber = (n: string) => `••••${n.slice(-4)}`;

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
    private readonly inbox: InboxService,
  ) {}

  onModuleInit(): void {
    // CeyPass decided (or the member removed) an account: read them again
    this.ceypassEvents.on('bank_account.updated', (userId, linkId) =>
      this.onCeyPassUpdate(userId, linkId),
    );
  }

  /**
   * `bank_account.updated`: keep the payout account usable, then tell the
   * member about accounts CeyPass verified or rejected in the last
   * DECISION_NEWS_DAYS (older decisions are not news, e.g. after this
   * shipped). One notice per account, and per rejection.
   */
  private async onCeyPassUpdate(userId: string, linkId: string): Promise<void> {
    const accounts = await this.ceypass.listBankAccounts(linkId);
    await this.ensureChosen(userId, linkId, accounts);
    const since = Date.now() - DECISION_NEWS_DAYS * 24 * 60 * 60 * 1000;
    for (const account of accounts) {
      if (!account.reviewedAt) continue;
      if (new Date(account.reviewedAt).getTime() < since) continue;
      const notice = {
        id: `ceypass:${account.id}`,
        user_id: userId,
        bank_name: account.bankName,
        account_number: account.accountNumberMasked,
        reviewed_at: account.reviewedAt,
      };
      if (account.status === 'VERIFIED') {
        await this.inbox.bankAccountVerified(notice);
      } else if (account.status === 'REJECTED') {
        await this.inbox.bankAccountRejected(notice);
      }
    }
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
    const linkId = await this.ceypassLinkOf(userId);
    if (linkId) return this.payoutPicker(userId, linkId);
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
    const query = db('user_bank_account as b')
      .select('b.*')
      .where('b.user_id', userId)
      .where('b.is_active', true)
      .where('b.status', BankAccountStatus.VERIFIED);
    // A member linked to CeyPass is paid only to the account they chose
    // there; an older account reviewed here stays in the table, unused
    if (this.ceypass.isEnabled()) {
      void query.where((q) => {
        void q
          .whereNotNull('b.ceypass_bank_account_id')
          .orWhereNotExists(
            db('user as u')
              .select(db.raw('1'))
              .whereRaw('u.id = b.user_id')
              .whereNotNull('u.ceypass_link_id'),
          );
      });
    }
    return query.first() as Promise<BankAccountRow | undefined>;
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
      // No names: the ops group isn't the place for personal data (#96).
      // The reviewer sees them on the review page.
      `New bank account to review\n` +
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
      if (row.ceypass_bank_account_id) {
        throw new ConflictException({
          code: 'ceypass_bank_managed',
          message: 'Manage this account on CeyPass.',
        });
      }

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
  // A member linked to CeyPass keeps their accounts there: they add them on
  // CeyPass's own page (the statement goes to CeyPass, which reviews it), and
  // `GET /bank-accounts` lists them live. We only keep a pointer to the one
  // they chose for payouts: a row with the CeyPass account id, the CeyPay
  // bank id it was registered as (CeyPay pays only to a registered account)
  // and the last 4 digits. No full number, holder name or statement. The
  // chosen row is the only active one; switching back to an account chosen
  // before reuses its row, so it is registered with CeyPay once.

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
    const linkId = liveCeyPassLink(user);
    if (!this.ceypass.isEnabled() || !linkId) {
      throw ceypassRequired('Connect CeyPass first.');
    }
    return linkId;
  }

  /** The member's CeyPass link while CeyPass holds their accounts, else null. */
  private async ceypassLinkOf(userId: string): Promise<string | null> {
    if (!this.ceypass.isEnabled()) return null;
    const user = await this.userService.getUserOrThrow(userId);
    return liveCeyPassLink(user);
  }

  /**
   * A one-time link (15 min) to CeyPass's Add a bank account page. CeyPass
   * sends the member back to `APP_URL` + `returnTo` with `?bank=submitted` or
   * `?bank=cancelled`; the account then shows in the list.
   */
  async createCeyPassSession(
    userId: string,
    returnTo: string,
  ): Promise<{ url: string }> {
    const linkId = await this.linkOf(userId);
    const appUrl = process.env.APP_URL?.replace(/\/$/, '');
    if (!appUrl) throw new ServiceUnavailableException('APP_URL is not set');
    try {
      return await this.ceypass.createBankAccountSession(
        linkId,
        `${appUrl}${safeReturnTo(returnTo)}`,
      );
    } catch (error) {
      throw this.fromCeyPass(error);
    }
  }

  private async ceypassAccounts(linkId: string): Promise<CeyPassBankAccount[]> {
    try {
      return await this.ceypass.listBankAccounts(linkId);
    } catch (error) {
      throw this.fromCeyPass(error);
    }
  }

  /**
   * The payout picker: the member's CeyPass accounts, read live, the one
   * payouts go to first (`chosen`). Verified ones can be chosen; ones in
   * review or rejected are shown, not selectable. With nothing chosen yet,
   * CeyPass's default is chosen; when the chosen one was removed or is no
   * longer verified on CeyPass, payouts move to the default and that item
   * says so (`fellBack`).
   */
  async payoutPicker(
    userId: string,
    linkId: string,
  ): Promise<PayoutPickerItem[]> {
    const accounts = await this.ceypassAccounts(linkId);
    const { chosenId, fellBack } = await this.ensureChosen(
      userId,
      linkId,
      accounts,
    );
    const rank = (a: CeyPassBankAccount) =>
      a.id === chosenId
        ? 0
        : a.status === 'VERIFIED'
          ? 1
          : a.status === 'PENDING_REVIEW'
            ? 2
            : 3;
    return [...accounts]
      .sort((a, b) => rank(a) - rank(b))
      .map((a) => ({
        id: a.id,
        ceypassId: a.id,
        bankCode: a.bankCode,
        bankName: a.bankName,
        accountNumber: maskAccountNumber(lastFour(a.accountNumberMasked)),
        accountName: a.holderName,
        status: a.status as BankAccountStatus,
        rejectionReason: a.rejectionReason,
        createdAt: a.createdAt ?? new Date(0).toISOString(),
        reviewedAt: a.reviewedAt,
        onCeyPass: true,
        isDefault: a.isDefault,
        chosen: a.id === chosenId,
        selectable: a.status === 'VERIFIED',
        fellBack: a.id === chosenId && fellBack,
      }));
  }

  /** The member chose where payouts go: registered with CeyPay once, then the only active one. */
  async chooseCeyPassAccount(
    userId: string,
    ceypassId: string,
  ): Promise<PayoutPickerItem> {
    const linkId = await this.linkOf(userId);
    const accounts = await this.ceypassAccounts(linkId);
    const account = accounts.find((a) => a.id === ceypassId);
    if (!account) throw new NotFoundException('Bank account not found');
    if (account.status !== 'VERIFIED') {
      throw new ConflictException({
        code: 'bank_account_not_verified',
        message: 'CeyPass is still checking this account.',
      });
    }
    await this.choose(userId, linkId, account);
    const chosen = (await this.payoutPicker(userId, linkId)).find(
      (a) => a.ceypassId === ceypassId,
    );
    if (!chosen) throw new NotFoundException('Bank account not found');
    return chosen;
  }

  /**
   * Keeps the chosen account usable (webhook `bank_account.updated`, every
   * list, and before a sale). Gone from CeyPass or no longer verified: moves
   * to CeyPass's default (else the first verified one) and tells the member;
   * none left: nothing is chosen, and selling asks them to add one.
   */
  async syncFromCeyPass(userId: string, linkId: string): Promise<void> {
    await this.ensureChosen(
      userId,
      linkId,
      await this.ceypass.listBankAccounts(linkId),
    );
  }

  private async ensureChosen(
    userId: string,
    linkId: string,
    accounts: CeyPassBankAccount[],
  ): Promise<{ chosenId: string | null; fellBack: boolean }> {
    const active = await this.knex<BankAccountRow>('user_bank_account')
      .where({ user_id: userId, is_active: true })
      .whereNotNull('ceypass_bank_account_id')
      .whereNotNull('ceypay_user_bank_id')
      .where('status', BankAccountStatus.VERIFIED)
      .first();
    const byId = new Map(accounts.map((a) => [a.id, a]));
    if (
      active &&
      byId.get(active.ceypass_bank_account_id!)?.status === 'VERIFIED'
    ) {
      return { chosenId: active.ceypass_bank_account_id, fellBack: false };
    }
    // Registering needs approved KYC (CeyPay's originator record)
    if ((await this.liveKycStatus(userId)) !== KycStatus.APPROVED) {
      return { chosenId: null, fellBack: false };
    }
    const candidates = accounts
      .filter((a) => a.status === 'VERIFIED')
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    for (const target of candidates) {
      try {
        await this.choose(userId, linkId, target);
      } catch (error) {
        // Not this member's account (holder name), or a sale on the old one
        // is still in flight: leave it for now
        if (error instanceof UnprocessableEntityException) continue;
        if (error instanceof ConflictException) {
          this.logger.warn(
            `Payout account for ${userId} not moved to ${target.id}: ${errorMessage(error)}`,
          );
          return {
            chosenId: active?.ceypass_bank_account_id ?? null,
            fellBack: false,
          };
        }
        throw error;
      }
      if (active) {
        await this.telegramLogger.notifyUser(
          userId,
          `🏦 <b>Payout account changed</b>\n` +
            `${escapeHtml(active.bank_name)} ${maskAccountNumber(active.account_number)} is no longer available on CeyPass, so sales now pay ` +
            `${escapeHtml(target.bankName)} ${maskAccountNumber(lastFour(target.accountNumberMasked))}.`,
        );
      }
      return { chosenId: target.id, fellBack: !!active };
    }
    if (active) await this.retireChosen(active);
    return { chosenId: null, fellBack: false };
  }

  /**
   * Make `account` the payout account: reuse its row when it was registered
   * with CeyPay before, else register it (the full number read from CeyPass
   * for that call only). One change at a time per member.
   */
  private async choose(
    userId: string,
    linkId: string,
    account: CeyPassBankAccount,
  ): Promise<BankAccountRow> {
    const lock = `dca:bank-choose:${userId}`;
    if (!(await this.redisService.setIfAbsent(lock, 60))) {
      throw new ConflictException(
        'Your payout account is being changed. Try again in a minute.',
      );
    }
    try {
      let row = await this.knex<BankAccountRow>('user_bank_account')
        .where({ user_id: userId, ceypass_bank_account_id: account.id })
        .orderByRaw('ceypay_user_bank_id IS NULL, created_at DESC')
        .first();
      if (!row?.ceypay_user_bank_id) {
        await this.assertHolderIsMember(userId, account.holderName);
        const userBankId = await this.registerCeyPassAccount(
          userId,
          linkId,
          account,
        );
        const fields = {
          bank_code: account.bankCode,
          bank_name: account.bankName,
          account_number: lastFour(account.accountNumberMasked),
          // Read live from CeyPass whenever shown: not kept here
          account_name: '',
          status: BankAccountStatus.VERIFIED,
          statement_key: null,
          name_match_score: null,
          ceypay_user_bank_id: userBankId,
          rejection_reason: null,
          reviewed_by: 'ceypass',
          reviewed_at: this.knex.fn.now(),
          approving_at: null,
        };
        [row] = row
          ? await this.knex<BankAccountRow>('user_bank_account')
              .where('id', row.id)
              .update(fields)
              .returning('*')
          : await this.knex<BankAccountRow>('user_bank_account')
              .insert({
                ...fields,
                user_id: userId,
                ceypass_bank_account_id: account.id,
                is_active: false,
              })
              .returning('*');
      }
      const chosen = row;
      await this.knex.transaction(async (trx) => {
        await trx('user').where('id', userId).forNoKeyUpdate().first();
        // Every other active row, older ones reviewed here too: one current
        // account per member (uq_user_bank_account_current)
        const others = await trx<BankAccountRow>('user_bank_account')
          .where({ user_id: userId, is_active: true })
          .whereNot('id', chosen.id)
          .pluck('id');
        const inFlight = await trx('sell_order')
          .whereIn('user_bank_account_id', others)
          .whereIn('status', IN_FLIGHT_SELL_STATUSES)
          .first<{ id: string } | undefined>('id');
        if (inFlight) {
          throw new ConflictException(
            'A sale to your current payout account is in progress. Try again once it finishes.',
          );
        }
        await trx('user_bank_account')
          .whereIn('id', others)
          .update({ is_active: false });
        await trx('user_bank_account')
          .where('id', chosen.id)
          .update({ is_active: true, status: BankAccountStatus.VERIFIED });
      });
      return chosen;
    } finally {
      await this.redisService.del(lock);
    }
  }

  /** Register a CeyPass account with CeyPay; its CeyPay bank id. */
  private async registerCeyPassAccount(
    userId: string,
    linkId: string,
    account: CeyPassBankAccount,
  ): Promise<string> {
    let detail: { bankCode: number; accountNumber: string };
    try {
      detail = await this.ceypass.getPayoutDetail(linkId, account.id);
    } catch (error) {
      throw this.fromCeyPass(error);
    }
    // Pay only the account the member picked: a mixed-up answer would send
    // their rupees to someone else's number
    if (
      String(detail.bankCode) !== String(account.bankCode) ||
      lastFour(detail.accountNumber) !== lastFour(account.accountNumberMasked)
    ) {
      await this.telegramLogger.logAlert(
        'Bank account',
        "CeyPass's payout detail doesn't match the account it lists, so it wasn't registered with CeyPay.",
        {
          level: 'stopped',
          fields: [userField(userId), ['CeyPass account', account.id, 'code']],
        },
      );
      throw new ConflictException(
        "We couldn't check this bank account. Please contact support.",
      );
    }
    const user = await this.knex('user').where('id', userId).first<{
      id: string;
      ceypay_user_id: string | null;
    }>('id', 'ceypay_user_id');
    try {
      const bank = await this.ceyPayBankFor(user, {
        bankCode: account.bankCode,
        accountNumber: detail.accountNumber,
        accountName: account.holderName,
      });
      return bank.userBankId;
    } catch (error) {
      // Why is for us (the log), not for the member
      this.logger.warn(
        `CeyPass account ${account.id} of ${userId} not registered: ${errorMessage(error)}`,
      );
      if (error instanceof UnprocessableEntityException) {
        // Every read of their list tries again, so once a day per member
        if (
          await this.redisService.setIfAbsent(
            `dca:alert:payout-id:${userId}`,
            24 * 60 * 60,
          )
        ) {
          await this.telegramLogger.logAlert(
            'Bank account',
            `A member can't set a payout account, so they can't sell. ${errorMessage(error)}`,
            { level: 'stopped', fields: [userField(userId)] },
          );
        }
        throw new UnprocessableEntityException(
          "We couldn't set up payouts with your verified ID. Please contact support.",
        );
      }
      if (error instanceof BadGatewayException) {
        throw new BadGatewayException(
          "We couldn't set up this account right now. Try again in a few minutes, or contact support if it keeps happening.",
        );
      }
      throw error;
    }
  }

  /** No verified account left on CeyPass: nothing is chosen (unless a sale on it is in flight). */
  private async retireChosen(row: BankAccountRow): Promise<void> {
    const inFlight = await this.knex('sell_order')
      .where('user_bank_account_id', row.id)
      .whereIn('status', IN_FLIGHT_SELL_STATUSES)
      .first<{ id: string } | undefined>('id');
    if (inFlight) {
      this.logger.warn(
        `Bank account ${row.id} is gone from CeyPass but stays for a sale in flight`,
      );
      return;
    }
    await this.knex('user_bank_account')
      .where('id', row.id)
      .update({ is_active: false });
    this.logger.log(
      `Bank account ${row.id} retired: no longer verified on CeyPass`,
    );
  }

  /** Reads CeyPass again before a sale (at most every 10 s); the stored choice when it can't. */
  async refreshPayoutAccount(userId: string): Promise<void> {
    const linkId = await this.ceypassLinkOf(userId);
    if (!linkId) return;
    const due = await this.redisService.setIfAbsent(
      `dca:ceypass-bank-sync:${userId}`,
      CEYPASS_SYNC_EVERY_SECONDS,
    );
    if (!due) return;
    try {
      await this.syncFromCeyPass(userId, linkId);
    } catch (error) {
      this.logger.warn(
        `CeyPass bank sync for ${userId} failed: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * The account's holder must be the person on this member's verified ID
   * (CeyPass checks it against its own verified person; this is a second
   * look before we pay out to it). 422 otherwise.
   */
  private async assertHolderIsMember(
    userId: string,
    holderName: string,
  ): Promise<void> {
    const user = await this.userService.getUserOrThrow(userId);
    const kycName = await this.verifiedNameFor(user);
    if (!kycName || !matchAccountName(holderName, kycName).isMatch) {
      throw new UnprocessableEntityException({
        code: 'holder_name_mismatch',
        message:
          "The name on this bank account doesn't match your verified ID, so it can't be used here.",
      });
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
   * The member's CeyPay bank account for this number and name: posts their
   * originator record (Travel Rule; idempotent on our user id, and a re-post
   * refreshes it), then reuses an account CeyPay already lists with the same
   * bank, number and name (CeyPay doesn't dedupe), else adds it. The same
   * number under another name is added anew: payouts go out under the
   * approved name. 422 when the member's KYC can't give an originator
   * record, 502 when CeyPay fails. `accountNumber` is the full number, used
   * for these calls only.
   */
  private async ceyPayBankFor(
    user: { id: string; ceypay_user_id: string | null },
    account: { bankCode: number; accountNumber: string; accountName: string },
  ): Promise<CeyPayBankAccount> {
    try {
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
          bank_code: account.bankCode,
          account_number: account.accountNumber,
        }),
      );
      const existing = known.find((b) =>
        sameName(b.accountName, account.accountName),
      );
      if (!existing && known.length > 0) {
        this.logger.warn(
          `Member ${user.id}: CeyPay already has ${known.map((b) => b.userBankId).join(', ')} for this number under another name; adding it under the approved name`,
        );
      }
      return (
        existing ??
        (await this.ceyPayService.addBankAccount(ceypayUserId, account))
      );
    } catch (error) {
      if (error instanceof OriginatorUnavailableError) {
        throw new UnprocessableEntityException(
          `Could not register the member with CeyPay: ${error.message}`,
        );
      }
      throw new BadGatewayException(
        `Could not register the account with CeyPay: ${errorMessage(error)}`,
      );
    }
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
      ceypayBank = await this.ceyPayBankFor(user, {
        bankCode: account.bank_code,
        accountNumber,
        accountName: account.account_name,
      });
    } catch (error) {
      await this.releaseApprovalClaim(id, claimedAt);
      this.logger.error(
        `Registering bank account ${id} with CeyPay failed: ${errorMessage(error)}`,
      );
      throw error;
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
    await this.inbox.bankAccountVerified(row);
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
    await this.inbox.bankAccountRejected(row);
    this.logger.log(`Bank account ${id} rejected by ${reviewer}: ${reason}`);
    return row;
  }

  private async lockPending(
    trx: Knex.Transaction,
    id: string,
    source: 'admin' | 'ceypass' = 'admin',
  ): Promise<BankAccountRow> {
    const account = await trx<BankAccountRow>('user_bank_account')
      .where({ id })
      .forUpdate()
      .first();
    if (!account) throw new NotFoundException('Bank account not found');
    // Replaced (the member removed it or chose another): nothing to review
    if (!account.is_active) {
      throw new ConflictException({
        code: 'bank_account_inactive',
        message: 'This bank account is no longer in use',
      });
    }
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
