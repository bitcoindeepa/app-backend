import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Resend drops a repeat with the same key (24h), e.g. a retried request */
  idempotencyKey?: string;
}

const RESEND_URL = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10_000;

/**
 * Sends transactional email through Resend's REST API. Without
 * RESEND_API_KEY + EMAIL_FROM nothing is sent: `send` resolves false, so
 * callers can say so (local dev and tests).
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(private readonly config: ConfigService) {}

  isConfigured(): boolean {
    return !!(
      this.config.get<string>('RESEND_API_KEY') &&
      this.config.get<string>('EMAIL_FROM')
    );
  }

  /** True once Resend accepted it; false when email isn't configured. Throws on a Resend error. */
  async send(message: EmailMessage): Promise<boolean> {
    const apiKey = this.config.get<string>('RESEND_API_KEY');
    const from = this.config.get<string>('EMAIL_FROM');
    if (!apiKey || !from) {
      this.logger.warn(
        `Email not configured (RESEND_API_KEY, EMAIL_FROM): "${message.subject}" to ${message.to} not sent`,
      );
      // Local dev only: the text holds live invite / password-reset links.
      // debug stays on the console (log/warn/error also go to the `log`
      // table), and only NODE_ENV=development, never staging or previews.
      if (this.config.get<string>('NODE_ENV') === 'development') {
        this.logger.debug(`\n${message.text}`);
      }
      return false;
    }
    const res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(message.idempotencyKey
          ? { 'Idempotency-Key': message.idempotencyKey }
          : {}),
      },
      body: JSON.stringify({
        from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 300);
      throw new Error(`Resend refused the email (${res.status}): ${body}`);
    }
    return true;
  }
}
