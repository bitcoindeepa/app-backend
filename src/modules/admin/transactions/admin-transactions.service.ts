import { toApiNumberOrNull } from '../../../common/money';
import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../../knex/knex.service';
import {
  adminRetired,
  adminTelegramId,
  orWhereMemberMatches,
  type Page,
  toPage,
} from '../common/pagination';
import type {
  ListTransactionsQueryDto,
  TransactionKind,
  TransactionStatus,
} from './dto/list-transactions.dto';

const TZ = 'Asia/Colombo';

export interface AdminTransaction {
  id: string;
  createdAt: string;
  status: TransactionStatus;
  kind: TransactionKind;
  settled: boolean;
  /** Set = held for a manual check before settlement */
  holdReason: string | null;
  grossLkr: number | null;
  netLkr: number | null;
  satoshis: number | null;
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
  packageName: string | null;
}

type Row = {
  payhere_pay_id: string;
  created_at: Date;
  status: TransactionStatus;
  kind: TransactionKind;
  settled: boolean;
  hold_reason: string | null;
  gross_amount: string | null;
  net_amount: string | null;
  satoshis_purchased: string | null;
  user_id: string | null;
  telegram_id: string | null;
  retired_at: Date | null;
  retired_into: string | null;
  first_name: string | null;
  last_name: string | null;
  tg_username: string | null;
  username: string | null;
  package_name: string | null;
};

@Injectable()
export class AdminTransactionsService {
  constructor(private readonly knexService: KnexService) {}

  async list(query: ListTransactionsQueryDto): Promise<Page<AdminTransaction>> {
    const { page, pageSize, status, kind, from, to, q } = query;
    const knex = this.knexService.knex;

    const filtered = knex('transaction as t')
      // Owner is on the transaction; one-time buys have no subscription/plan
      .leftJoin('user as u', 'u.id', 't.user_id')
      .leftJoin('subscription as s', 's.payhere_sub_id', 't.payhere_sub_id')
      .leftJoin('package as p', 'p.id', 's.package_id')
      .modify((qb: Knex.QueryBuilder) => {
        if (status) qb.where('t.status', status);
        if (kind) qb.where('t.kind', kind);
        // Day bounds in Sri Lanka time, written so the created_at index is used
        if (from) {
          qb.where(
            't.created_at',
            '>=',
            knex.raw('(?::date)::timestamp at time zone ?', [from, TZ]),
          );
        }
        if (to) {
          qb.where(
            't.created_at',
            '<',
            knex.raw('(?::date + 1)::timestamp at time zone ?', [to, TZ]),
          );
        }
        if (q) {
          qb.where((w) => {
            void orWhereMemberMatches(w.where('t.payhere_pay_id', q), q);
          });
        }
      });

    const [countRow, rows] = await Promise.all([
      filtered.clone().count<{ count: string }[]>('* as count').first(),
      filtered
        .clone()
        .select(
          't.payhere_pay_id',
          't.created_at',
          't.status',
          't.kind',
          't.settled',
          't.hold_reason',
          't.gross_amount',
          't.net_amount',
          't.satoshis_purchased',
          'u.id as user_id',
          'u.telegram_id',
          'u.retired_at',
          'u.retired_into',
          'u.first_name',
          'u.last_name',
          'u.tg_username',
          'u.username',
          'p.name as package_name',
        )
        .orderBy([
          { column: 't.created_at', order: 'desc' },
          { column: 't.payhere_pay_id', order: 'desc' },
        ])
        .offset((page - 1) * pageSize)
        .limit(pageSize) as Promise<Row[]>,
    ]);

    const items = rows.map((row) => ({
      id: row.payhere_pay_id,
      createdAt: new Date(row.created_at).toISOString(),
      status: row.status,
      kind: row.kind,
      settled: row.settled,
      holdReason: row.hold_reason,
      // API serialization: 2-dp LKR and whole sats are exact as numbers
      grossLkr: toApiNumberOrNull(row.gross_amount),
      netLkr: toApiNumberOrNull(row.net_amount),
      satoshis: toApiNumberOrNull(row.satoshis_purchased),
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
      packageName: row.package_name,
    }));
    return toPage(items, Number(countRow?.count ?? 0), query);
  }
}
