import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../../knex/knex.service';
import type { AuditAction, AuditSource } from '../../audit/audit.constants';
import { likeEscape, type Page, toPage } from '../common/pagination';
import type { ListAuditLogQueryDto } from './dto/list-audit-log.dto';

const TZ = 'Asia/Colombo';

export interface AdminAuditEntry {
  id: string;
  createdAt: string;
  action: AuditAction;
  entityType: string;
  entityId: string | null;
  source: AuditSource;
  /** Null for a failed sign-in with an unknown email, or a removed admin */
  admin: { id: string; name: string; email: string } | null;
  /** Email of who it was (kept when the admin is removed; the email tried for a failed sign-in) */
  actorEmail: string | null;
  succeeded: boolean;
  snapshot: Record<string, unknown>;
  ipAddress: string | null;
  userAgent: string | null;
}

type Row = {
  id: string;
  created_at: Date;
  action: AuditAction;
  entity_type: string;
  entity_id: string | null;
  source: AuditSource;
  admin_user_id: string | null;
  admin_name: string | null;
  admin_email: string | null;
  actor_email: string | null;
  succeeded: boolean;
  snapshot: Record<string, unknown> | null;
  ip_address: string | null;
  user_agent: string | null;
};

@Injectable()
export class AdminAuditLogService {
  constructor(private readonly knexService: KnexService) {}

  async list(query: ListAuditLogQueryDto): Promise<Page<AdminAuditEntry>> {
    const { page, pageSize, source, action, succeeded, from, to, q } = query;
    const knex = this.knexService.knex;

    const filtered = knex('audit_log as a')
      .leftJoin('admin_user as au', 'au.id', 'a.admin_user_id')
      .modify((qb: Knex.QueryBuilder) => {
        if (source) qb.where('a.source', source);
        if (action) qb.where('a.action', action);
        if (succeeded !== undefined) qb.where('a.succeeded', succeeded);
        // Day bounds in Sri Lanka time, written so the created_at index is used
        if (from) {
          qb.where(
            'a.created_at',
            '>=',
            knex.raw('(?::date)::timestamp at time zone ?', [from, TZ]),
          );
        }
        if (to) {
          qb.where(
            'a.created_at',
            '<',
            knex.raw('(?::date + 1)::timestamp at time zone ?', [to, TZ]),
          );
        }
        if (q) {
          const like = `%${likeEscape(q)}%`;
          qb.where((w) => {
            void w
              .whereILike('a.actor_email', like)
              .orWhereILike('au.name', like)
              .orWhereILike('au.email', like)
              .orWhere('a.entity_id', q)
              .orWhere('a.ip_address', q)
              .orWhereRaw("a.snapshot->>'path' ilike ?", [like])
              .orWhereRaw("a.snapshot->>'sql' ilike ?", [like]);
          });
        }
      });

    const [countRow, rows] = await Promise.all([
      filtered.clone().count<{ count: string }[]>('* as count').first(),
      filtered
        .clone()
        .select(
          'a.id',
          'a.created_at',
          'a.action',
          'a.entity_type',
          'a.entity_id',
          'a.source',
          'a.admin_user_id',
          'au.name as admin_name',
          'au.email as admin_email',
          'a.actor_email',
          'a.succeeded',
          'a.snapshot',
          'a.ip_address',
          'a.user_agent',
        )
        .orderBy([
          { column: 'a.created_at', order: 'desc' },
          { column: 'a.id', order: 'desc' },
        ])
        .offset((page - 1) * pageSize)
        .limit(pageSize) as Promise<Row[]>,
    ]);

    return toPage(rows.map(toEntry), Number(countRow?.count ?? 0), query);
  }
}

export function toEntry(row: Row): AdminAuditEntry {
  return {
    id: row.id,
    createdAt: new Date(row.created_at).toISOString(),
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    source: row.source,
    admin:
      row.admin_user_id && row.admin_email
        ? {
            id: row.admin_user_id,
            name: row.admin_name ?? '',
            email: row.admin_email,
          }
        : null,
    actorEmail: row.actor_email,
    succeeded: row.succeeded,
    snapshot: row.snapshot ?? {},
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
  };
}
