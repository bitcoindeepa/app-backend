import { toApiNumber } from '../../../common/money';
import type { CeyPassState } from '../../ceypass/ceypass-state';
import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../../knex/knex.service';
import { MemberContactService } from '../../ceypass/member-contact.service';
import { CeyPassKycService } from '../../ceypass/ceypass-kyc.service';
import { mapLimit } from '../../../common/map-limit';
import { errorMessage } from '../../../common/error-message';
import type { KycStatus } from '../../user/enums/kyc-status.enum';
import {
  adminRetired,
  adminTelegramId,
  likeEscape,
  orWhereMemberMatches,
  type Page,
  toPage,
} from '../common/pagination';
import type {
  CeyPassStatus,
  ListMembersQueryDto,
} from './dto/list-members.dto';

export interface AdminMember {
  /** Member id (account ID; a Telegram ID on rows not re-keyed yet) */
  id: string;
  /** Telegram ID; null for a member without Telegram */
  telegramId: string | null;
  /** Retired (folded into another member by the CeyPass switchover): when; null = active */
  retiredAt: string | null;
  /** The member it was folded into */
  retiredInto: string | null;
  name: string;
  /** Telegram username at the last login */
  tgUsername: string | null;
  /** Bitcoin Deepa @username */
  username: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  country: string | null;
  /** null when CeyPass couldn't be read for this member (`liveUnavailable`) */
  kycStatus: KycStatus | null;
  /** CeyPass didn't answer for this member: email, city, country and KYC are null */
  liveUnavailable: boolean;
  /** Their CeyPass link: why a member is stuck (see CEYPASS_STATUSES) */
  ceypass: CeyPassStatus;
  /** What CeyPass last told us; null = fine or not connected (see `ceypass`) */
  ceypassState: CeyPassState | null;
  joinedAt: string;
  /** Plan of the newest active subscription, if any */
  activePlan: string | null;
  /** Settled SUCCESS payments: what the member paid and got sats for */
  totalPaidLkr: number;
  satoshis: number;
  /** SUCCESS payments whose sats weren't sent (yet) */
  unsettledLkr: number;
  /** Completed sales: sats the member sold and the LKR paid out to them */
  soldSatoshis: number;
  receivedLkr: number;
}

type Row = {
  id: string;
  telegram_id: string | null;
  retired_at: Date | null;
  retired_into: string | null;
  first_name: string | null;
  last_name: string | null;
  tg_username: string | null;
  username: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
  ceypass_link_id: string | null;
  ceypass_state: CeyPassState | null;
  kyc_status: KycStatus;
  created_at: Date;
  active_plan: string | null;
  total_paid: string;
  satoshis: string;
  unsettled: string;
  sold_satoshis: string;
  received: string;
};

/** The member's CeyPass link as the admin list shows it */
const ceypassStatus = (row: {
  ceypass_link_id: string | null;
  ceypass_state: CeyPassState | null;
}): CeyPassStatus =>
  row.ceypass_state ?? (row.ceypass_link_id ? 'connected' : 'not_connected');

const hasActiveSubscription = (knex: Knex) =>
  knex('subscription as s')
    .select(knex.raw('1'))
    .whereRaw('s.user_id = u.id')
    .where('s.is_active', true);

@Injectable()
export class AdminMembersService {
  private readonly logger = new Logger(AdminMembersService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly memberContact: MemberContactService,
    private readonly ceypassKyc: CeyPassKycService,
  ) {}

  async list(query: ListMembersQueryDto): Promise<Page<AdminMember>> {
    const { page, pageSize, ceypass, subscription, q } = query;
    const knex = this.knexService.knex;

    const filtered = knex('user as u').modify((qb: Knex.QueryBuilder) => {
      // As ceypassStatus shows it: a hold outlasts a disconnect (only CeyPass
      // ends it), so on_hold wins over not_connected
      if (ceypass === 'not_connected') {
        qb.whereNull('u.ceypass_link_id').whereNull('u.ceypass_state');
      } else if (ceypass === 'connected') {
        qb.whereNotNull('u.ceypass_link_id').whereNull('u.ceypass_state');
      } else if (ceypass) qb.where('u.ceypass_state', ceypass);
      if (subscription === 'active') {
        qb.whereExists(hasActiveSubscription(knex));
      } else if (subscription === 'none') {
        qb.whereNotExists(hasActiveSubscription(knex));
      }
      if (q) {
        const like = `%${likeEscape(q)}%`;
        qb.where((w) => {
          void orWhereMemberMatches(w, q)
            .orWhereILike('u.email', like)
            .orWhereILike('u.phone', like);
        });
      }
    });

    const [countRow, rows] = await Promise.all([
      filtered.clone().count<{ count: string }[]>('* as count').first(),
      filtered
        .clone()
        .select(
          'u.id',
          'u.telegram_id',
          'u.retired_at',
          'u.retired_into',
          'u.first_name',
          'u.last_name',
          'u.tg_username',
          'u.username',
          'u.email',
          'u.phone',
          'u.address',
          'u.city',
          'u.country',
          'u.ceypass_link_id',
          'u.ceypass_state',
          'u.kyc_status',
          'u.created_at',
          'plan.active_plan',
          'paid.total_paid',
          'paid.satoshis',
          'paid.unsettled',
          'sold.sold_satoshis',
          'sold.received',
        )
        // Per-member lookups. Postgres runs them for every row before the
        // offset too (fine at this size); if this gets slow, pick the page's
        // ids in a subquery first and join these onto that.
        .joinRaw(
          `left join lateral (
            select p.name as active_plan
            from subscription s
            join package p on p.id = s.package_id
            where s.user_id = u.id and s.is_active
            order by s.created_at desc
            limit 1
          ) plan on true`,
        )
        .joinRaw(
          `left join lateral (
            select coalesce(sum(t.gross_amount) filter (where t.settled), 0) as total_paid,
                   coalesce(sum(t.satoshis_purchased) filter (where t.settled), 0) as satoshis,
                   coalesce(sum(t.gross_amount) filter (where not t.settled and t.refunded_at is null), 0) as unsettled
            from "transaction" t
            where t.user_id = u.id and t.status = 'SUCCESS'
          ) paid on true`,
        )
        .joinRaw(
          `left join lateral (
            select coalesce(sum(so.sats), 0) as sold_satoshis,
                   coalesce(sum(so.amount_lkr), 0) as received
            from sell_order so
            where so.user_id = u.id and so.status = 'COMPLETED'
          ) sold on true`,
        )
        .orderBy([
          { column: 'u.created_at', order: 'desc' },
          { column: 'u.id', order: 'desc' },
        ])
        .offset((page - 1) * pageSize)
        .limit(pageSize) as Promise<Row[]>,
    ]);

    // Contact details and KYC live in CeyPass (plus the phone we keep):
    // read per row. One member CeyPass can't read leaves their fields empty,
    // never the whole page. A member whose link is dead or on hold isn't
    // asked (CeyPass answers 404 / 403 for them): `ceypassState` says why
    let failed = 0;
    let lastError = '';
    const live = await mapLimit(rows, 8, async (row) => {
      if (row.ceypass_state) return undefined;
      try {
        return {
          contact:
            row.ceypass_link_id || !this.memberContact.isOn()
              ? await this.memberContact.contactFor(row)
              : null,
          kyc: await this.ceypassKyc.kycFor(row),
        };
      } catch (error) {
        failed += 1;
        lastError = errorMessage(error);
        return null;
      }
    });
    if (failed) {
      this.logger.warn(
        `Admin members: CeyPass unreadable for ${failed} of ${rows.length} rows (${lastError})`,
      );
    }
    const contacts = live.map((one) => one?.contact ?? null);
    const items = rows.map((row, index) => ({
      id: row.id,
      telegramId: adminTelegramId(row.id, row.telegram_id),
      ...adminRetired(row),
      name: [row.first_name, row.last_name].filter(Boolean).join(' '),
      tgUsername: row.tg_username,
      username: row.username,
      // Not linked to CeyPass (none while CeyPass is on): nothing to show
      email: contacts[index]?.email ?? null,
      phone: row.phone,
      city: contacts[index]?.city ?? null,
      country: contacts[index]?.country ?? null,
      kycStatus: live[index]?.kyc.status ?? null,
      liveUnavailable: live[index] === null,
      ceypass: ceypassStatus(row),
      ceypassState: row.ceypass_state,
      joinedAt: new Date(row.created_at).toISOString(),
      activePlan: row.active_plan,
      // Summed in SQL (numeric); API serialization only
      totalPaidLkr: toApiNumber(row.total_paid),
      satoshis: toApiNumber(row.satoshis),
      unsettledLkr: toApiNumber(row.unsettled),
      soldSatoshis: toApiNumber(row.sold_satoshis),
      receivedLkr: toApiNumber(row.received),
    }));
    return toPage(items, Number(countRow?.count ?? 0), query);
  }
}
