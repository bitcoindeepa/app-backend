import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import * as dayjs from 'dayjs';
import { CeyPassKycService } from '../ceypass/ceypass-kyc.service';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { errorMessage } from '../../common/error-message';
import { KycStatus } from './enums/kyc-status.enum';

/** Remind members this many days before their ID document expires */
export const KYC_EXPIRY_REMINDER_DAYS = 30;
const TIME_ZONE = 'Asia/Colombo';
/** Today in Sri Lanka, as a Postgres date */
const TODAY_SQL = `(now() AT TIME ZONE '${TIME_ZONE}')::date`;
/** Telegram allows ~30 messages a second to different chats */
const SEND_GAP_MS = 50;

export interface DueReminder {
  id: string;
  /** YYYY-MM-DD */
  expires_on: string;
  days_left: number;
}

/** The DM a member gets before their document expires (HTML). */
export function expiryReminderMessage(
  expiresOn: string,
  daysLeft: number,
): string {
  const when =
    daysLeft <= 0
      ? 'today'
      : daysLeft === 1
        ? 'tomorrow'
        : `in ${daysLeft} days`;
  return (
    `🪪 <b>Your ID document expires soon</b>\n` +
    `The ID you verified with Bitcoin Deepa expires on ${dayjs(expiresOn).format('D MMMM YYYY')} (${when}).\n` +
    `Once it expires, new buys, plan changes and selling pause until you verify again with a valid ID. Your current plan keeps running. ` +
    `If you're renewing it, keep the new one ready to verify with.`
  );
}

/**
 * Daily: a Telegram DM to every KYC-approved member whose ID document
 * expires within KYC_EXPIRY_REMINDER_DAYS, once per document (Didit only
 * tells us after it has expired, as "Kyc Expired"). One instance per day
 * (Redis claim). A failed DM (member blocked the bot) is tried again the
 * next day, until the document expires. Only while CeyPass is off: once it
 * runs KYC, the stored Didit approval and its expiry date no longer count.
 */
@Injectable()
export class KycExpiryReminderService {
  private readonly logger = new Logger(KycExpiryReminderService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly redis: RedisService,
    private readonly telegramLogger: TelegramLoggerService,
    @Inject(forwardRef(() => CeyPassKycService))
    private readonly ceypassKyc: CeyPassKycService,
  ) {}

  @Cron('17 10 * * *', { timeZone: TIME_ZONE })
  async run(): Promise<void> {
    if (this.ceypassKyc.isEnabled()) return;
    const day = dayjs().format('YYYY-MM-DD');
    if (
      !(await this.redis.setIfAbsent(
        `dca:cron:kyc-expiry-reminder:${day}`,
        23 * 60 * 60,
      ))
    ) {
      return;
    }
    try {
      const { sent, failed } = await this.sendDueReminders();
      if (sent || failed) {
        this.logger.log(
          `KYC document expiry reminders: ${sent} sent, ${failed} failed`,
        );
      }
    } catch (error) {
      this.logger.error(
        `KYC document expiry reminders failed: ${errorMessage(error)}`,
      );
    }
  }

  async sendDueReminders(
    gapMs = SEND_GAP_MS,
  ): Promise<{ sent: number; failed: number }> {
    const due = await this.findDue();
    let sent = 0;
    let failed = 0;
    for (const [i, member] of due.entries()) {
      if (i > 0 && gapMs > 0) await sleep(gapMs);
      const delivered = await this.telegramLogger.notifyUser(
        member.id,
        expiryReminderMessage(member.expires_on, member.days_left),
      );
      if (!delivered) {
        failed++;
        continue;
      }
      await this.markSent(member.id, member.expires_on);
      sent++;
    }
    return { sent, failed };
  }

  /** Approved, not retired members whose document expires today .. today + N, not yet reminded for it */
  async findDue(): Promise<DueReminder[]> {
    const rows = await this.knexService
      .knex('user')
      .select(
        'id',
        this.knexService.knex.raw(
          `to_char(kyc_document_expires_on, 'YYYY-MM-DD') AS expires_on`,
        ),
        this.knexService.knex.raw(
          `(kyc_document_expires_on - ${TODAY_SQL}) AS days_left`,
        ),
      )
      .where('kyc_status', KycStatus.APPROVED)
      // Folded into another member: they no longer use this account
      .whereNull('retired_at')
      .whereRaw(
        `kyc_document_expires_on BETWEEN ${TODAY_SQL} AND ${TODAY_SQL} + ?::int`,
        [KYC_EXPIRY_REMINDER_DAYS],
      )
      .whereRaw(
        'kyc_expiry_reminder_sent_for IS DISTINCT FROM kyc_document_expires_on',
      )
      .orderBy('kyc_document_expires_on');
    return rows.map(
      (row: { id: string; expires_on: string; days_left: unknown }) => ({
        id: row.id,
        expires_on: row.expires_on,
        days_left: Number(row.days_left),
      }),
    );
  }

  /** Only for the date it was sent for: a newer verification gets its own reminder */
  async markSent(userId: string, expiresOn: string): Promise<void> {
    await this.knexService
      .knex('user')
      .where('id', userId)
      .where('kyc_document_expires_on', expiresOn)
      .update({ kyc_expiry_reminder_sent_for: expiresOn });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
