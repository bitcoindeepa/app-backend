import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { toApiNumber } from '../../../common/money';
import { KnexService } from '../../knex/knex.service';
import { SellStatus } from '../../sell/sell.constants';
import {
  adminRetired,
  adminTelegramId,
  orWhereMemberMatches,
  type Page,
  toPage,
} from '../common/pagination';
import type { ListSellsQueryDto } from './dto/list-sells.dto';

const TZ = 'Asia/Colombo';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AdminSell {
  id: string;
  createdAt: string;
  completedAt: string | null;
  status: SellStatus;
  /** Where the bot's collect request is, while collecting */
  collectState: string | null;
  sats: number;
  /** Priced in LKR, before the fee and bank charge */
  grossLkr: number;
  feeLkr: number;
  bankChargeLkr: number;
  /** What the member gets */
  amountLkr: number;
  btcLkrRate: number;
  failureReason: string | null;
  /** tgUsername: Telegram username at the last login; username: Bitcoin Deepa @username */
  user: {
    id: string;
    /** Telegram ID; null for a member without Telegram */
    telegramId: string | null;
    /** Retired (folded into another member by the CeyPass switchover): when; null = active */
    retiredAt: string | null;
    /** The member it was folded into */
    retiredInto: string | null;
    name: string;
    tgUsername: string | null;
    username: string | null;
  } | null;
  /** Payout account: bank name and the last 4 digits only */
  bank: { name: string; accountLast4: string } | null;
}

type Row = {
  id: string;
  created_at: Date;
  completed_at: Date | null;
  status: SellStatus;
  collect_state: string | null;
  sats: string;
  gross_lkr: string;
  fee_lkr: string;
  bank_charge_lkr: string;
  amount_lkr: string;
  btc_lkr_buying_rate: string;
  failure_reason: string | null;
  user_id: string | null;
  telegram_id: string | null;
  retired_at: Date | null;
  retired_into: string | null;
  first_name: string | null;
  last_name: string | null;
  tg_username: string | null;
  username: string | null;
  bank_name: string | null;
  account_number: string | null;
};

/** Every sale of sats for LKR, for the dashboard's Sells page (read-only). */
@Injectable()
export class AdminSellsService {
  constructor(private readonly knexService: KnexService) {}

  async list(query: ListSellsQueryDto): Promise<Page<AdminSell>> {
    const { page, pageSize, status, from, to, q } = query;
    const knex = this.knexService.knex;

    const filtered = knex('sell_order as o')
      .leftJoin('user as u', 'u.id', 'o.user_id')
      .leftJoin('user_bank_account as b', 'b.id', 'o.user_bank_account_id')
      .modify((qb: Knex.QueryBuilder) => {
        if (status) qb.where('o.status', status);
        // Day bounds in Sri Lanka time, written so the created_at index is used
        if (from) {
          qb.where(
            'o.created_at',
            '>=',
            knex.raw('(?::date)::timestamp at time zone ?', [from, TZ]),
          );
        }
        if (to) {
          qb.where(
            'o.created_at',
            '<',
            knex.raw('(?::date + 1)::timestamp at time zone ?', [to, TZ]),
          );
        }
        if (q) {
          qb.where((w) => {
            // o.id is a uuid: compare only when q is one, or Postgres refuses the cast
            if (UUID.test(q)) void w.orWhere('o.id', q);
            void orWhereMemberMatches(w, q);
          });
        }
      });

    const [countRow, rows] = await Promise.all([
      filtered.clone().count<{ count: string }[]>('* as count').first(),
      filtered
        .clone()
        .select(
          'o.id',
          'o.created_at',
          'o.completed_at',
          'o.status',
          'o.collect_state',
          'o.sats',
          'o.gross_lkr',
          'o.fee_lkr',
          'o.bank_charge_lkr',
          'o.amount_lkr',
          'o.btc_lkr_buying_rate',
          'o.failure_reason',
          'u.id as user_id',
          'u.telegram_id',
          'u.retired_at',
          'u.retired_into',
          'u.first_name',
          'u.last_name',
          'u.tg_username',
          'u.username',
          'b.bank_name',
          'b.account_number',
        )
        .orderBy([
          { column: 'o.created_at', order: 'desc' },
          { column: 'o.id', order: 'desc' },
        ])
        .offset((page - 1) * pageSize)
        .limit(pageSize) as Promise<Row[]>,
    ]);

    const items = rows.map(
      (row): AdminSell => ({
        id: row.id,
        createdAt: new Date(row.created_at).toISOString(),
        completedAt: row.completed_at
          ? new Date(row.completed_at).toISOString()
          : null,
        status: row.status,
        collectState: row.collect_state,
        // API serialization: whole sats and 2-dp LKR are exact as numbers
        sats: toApiNumber(row.sats),
        grossLkr: toApiNumber(row.gross_lkr),
        feeLkr: toApiNumber(row.fee_lkr),
        bankChargeLkr: toApiNumber(row.bank_charge_lkr),
        amountLkr: toApiNumber(row.amount_lkr),
        btcLkrRate: toApiNumber(row.btc_lkr_buying_rate),
        failureReason: row.failure_reason,
        user: row.user_id
          ? {
              id: row.user_id,
              telegramId: adminTelegramId(row.user_id, row.telegram_id),
              ...adminRetired(row),
              name: [row.first_name, row.last_name].filter(Boolean).join(' '),
              tgUsername: row.tg_username,
              username: row.username,
            }
          : null,
        // Never the full account number
        bank:
          row.bank_name && row.account_number
            ? {
                name: row.bank_name,
                accountLast4: row.account_number.slice(-4),
              }
            : null,
      }),
    );
    return toPage(items, Number(countRow?.count ?? 0), query);
  }
}
