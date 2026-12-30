import { Injectable, Logger } from '@nestjs/common';
import type { CeyPassState } from '../../ceypass/ceypass-state';
import type { Knex } from 'knex';
import { KnexService } from '../../knex/knex.service';
import { CeyPassKycService } from '../../ceypass/ceypass-kyc.service';
import { mapLimit } from '../../../common/map-limit';
import { errorMessage } from '../../../common/error-message';
import type { KycStatus } from '../../user/enums/kyc-status.enum';
import { BankAccountStatus } from '../../bank-account/bank-account.constants';
import {
  adminRetired,
  adminTelegramId,
  likeEscape,
  orWhereMemberMatches,
  type Page,
  toPage,
} from '../common/pagination';
import type { ListBankReviewsQueryDto } from './dto/bank-reviews.dto';

export interface AdminBankReview {
  id: string;
  userId: string;
  /** The member's Telegram ID; null for a member without Telegram */
  telegramId: string | null;
  /** Retired (folded into another member by the CeyPass switchover): when; null = active */
  retiredAt: string | null;
  /** The member it was folded into */
  retiredInto: string | null;
  /** Telegram profile name: chosen by the member, not proof of identity */
  memberName: string;
  /** Name Didit read from the member's ID: what the statement must match */
  verifiedName: string | null;
  /** null when CeyPass couldn't be read for this member (`liveUnavailable`) */
  kycStatus: KycStatus | null;
  /** CeyPass didn't answer for this member: verifiedName and kycStatus are null */
  liveUnavailable: boolean;
  accountName: string;
  /** 0..1 match of accountName against verifiedName; a hint only */
  nameMatchScore: number | null;
  bankCode: number;
  bankName: string;
  accountNumber: string;
  status: BankAccountStatus;
  rejectionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

type Row = {
  id: string;
  user_id: string;
  telegram_id: string | null;
  retired_at: Date | null;
  retired_into: string | null;
  first_name: string | null;
  last_name: string | null;
  kyc_full_name: string | null;
  kyc_status: KycStatus;
  ceypass_link_id: string | null;
  ceypass_state: CeyPassState | null;
  account_name: string;
  name_match_score: string | null;
  bank_code: number;
  bank_name: string;
  account_number: string;
  status: BankAccountStatus;
  rejection_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_at: Date;
};

@Injectable()
export class AdminBankReviewsService {
  private readonly logger = new Logger(AdminBankReviewsService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly ceypassKyc: CeyPassKycService,
  ) {}

  async list(query: ListBankReviewsQueryDto): Promise<Page<AdminBankReview>> {
    const { page, pageSize, q } = query;
    const status = query.status ?? BankAccountStatus.PENDING_REVIEW;
    const knex = this.knexService.knex;

    const filtered = knex('user_bank_account as b')
      .join('user as u', 'u.id', 'b.user_id')
      .where('b.status', status)
      .modify((qb: Knex.QueryBuilder) => {
        // Rejected accounts the user replaced are hidden; the rest are current
        if (status !== BankAccountStatus.REJECTED)
          qb.where('b.is_active', true);
        // Accounts on CeyPass are reviewed there (and we keep only a
        // pointer to the chosen one): not our queue in any status
        qb.whereNull('b.ceypass_bank_account_id');
        if (q) {
          const like = `%${likeEscape(q)}%`;
          qb.where((w) => {
            void orWhereMemberMatches(w, q)
              .orWhereILike('u.kyc_full_name', like)
              .orWhereILike('b.account_name', like)
              .orWhereILike('b.account_number', like);
          });
        }
      });

    // Pending: oldest first (review queue). Others: most recently reviewed.
    const order =
      status === BankAccountStatus.PENDING_REVIEW
        ? [
            { column: 'b.created_at', order: 'asc' as const },
            { column: 'b.id', order: 'asc' as const },
          ]
        : [
            { column: 'b.reviewed_at', order: 'desc' as const },
            { column: 'b.id', order: 'desc' as const },
          ];

    const [countRow, rows] = await Promise.all([
      filtered.clone().count<{ count: string }[]>('* as count').first(),
      filtered
        .clone()
        .select(
          'b.id',
          'b.user_id',
          'u.telegram_id',
          'u.retired_at',
          'u.retired_into',
          'u.first_name',
          'u.last_name',
          'u.kyc_full_name',
          'u.kyc_status',
          'u.ceypass_link_id',
          'u.ceypass_state',
          'b.account_name',
          'b.name_match_score',
          'b.bank_code',
          'b.bank_name',
          'b.account_number',
          'b.status',
          'b.rejection_reason',
          'b.reviewed_by',
          'b.reviewed_at',
          'b.created_at',
        )
        .orderBy(order)
        .offset((page - 1) * pageSize)
        .limit(pageSize) as Promise<Row[]>,
    ]);

    // KYC (status and the name on the ID) is read live per row. A failed
    // read blanks that row, never the whole page. A member whose link is dead
    // or on hold isn't asked (CeyPass answers 404 / 403): `ceypassState`
    let failed = 0;
    let lastError = '';
    const kycs = await mapLimit(rows, 8, async (row) => {
      if (row.ceypass_state) return undefined;
      try {
        return await this.ceypassKyc.kycFor({ ...row, id: row.user_id });
      } catch (error) {
        failed += 1;
        lastError = errorMessage(error);
        return null;
      }
    });
    if (failed) {
      this.logger.warn(
        `Admin bank reviews: CeyPass unreadable for ${failed} of ${rows.length} rows (${lastError})`,
      );
    }
    const items = rows.map((row, index) => ({
      id: row.id,
      userId: row.user_id,
      telegramId: adminTelegramId(row.user_id, row.telegram_id),
      ...adminRetired(row),
      memberName: [row.first_name, row.last_name].filter(Boolean).join(' '),
      verifiedName: kycs[index]?.full_name ?? null,
      kycStatus: kycs[index]?.status ?? null,
      liveUnavailable: kycs[index] === null,
      ceypassState: row.ceypass_state,
      accountName: row.account_name,
      nameMatchScore:
        row.name_match_score === null ? null : Number(row.name_match_score),
      bankCode: row.bank_code,
      bankName: row.bank_name,
      accountNumber: row.account_number,
      status: row.status,
      rejectionReason: row.rejection_reason,
      reviewedBy: row.reviewed_by,
      reviewedAt: row.reviewed_at
        ? new Date(row.reviewed_at).toISOString()
        : null,
      createdAt: new Date(row.created_at).toISOString(),
    }));
    return toPage(items, Number(countRow?.count ?? 0), query);
  }

  async pendingCount(): Promise<{ pending: number }> {
    const row = await this.knexService
      .knex('user_bank_account')
      .where({ status: BankAccountStatus.PENDING_REVIEW, is_active: true })
      .whereNull('ceypass_bank_account_id')
      .count<{ count: string }[]>('* as count')
      .first();
    return { pending: Number(row?.count ?? 0) };
  }
}
