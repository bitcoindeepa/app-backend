import { Injectable, Logger } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';
import { KnexService } from '../knex/knex.service';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import {
  browserCookieName,
  cookieOptions,
  readCookie,
  sessionCookieName,
} from './cookies';
import { hashToken, looksLikeSessionToken } from './session.service';

/** How long the browser cookie lasts (Chrome caps cookies at 400 days) */
const BROWSER_COOKIE_MS = 400 * 24 * 60 * 60 * 1000;
/** Members one browser remembers (a shared computer), newest first */
const MAX_MEMBERS = 5;
const TAG = /^[A-Za-z0-9_-]{22}$/;

/**
 * Tells a member when their web account is signed in to from a browser they
 * haven't signed in from before, with nothing stored: the browser keeps a
 * cookie (HttpOnly, 400 days) of a tag per member who signed in on it, an
 * HMAC of their ID under the server's JWT_SECRET, so it can't be made up or
 * moved to another member.
 *
 * A browser is known when its cookie has their tag, or (browsers from before
 * this shipped) it still holds a session cookie of theirs. Told only when
 * they have another web session on record (user_session), so a first
 * sign-in is silent. Cleared cookies count as a new browser.
 */
@Injectable()
export class KnownBrowserService {
  private readonly logger = new Logger(KnownBrowserService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly telegramLogger: TelegramLoggerService,
  ) {}

  /**
   * After a web sign-in (CeyPass or passkey) that started `sessionId`. Never
   * throws. Call it before the response is sent (it sets the cookie).
   */
  async afterWebSignIn(
    req: Request,
    res: Response,
    memberId: string,
    sessionId: string,
  ): Promise<void> {
    try {
      const key = signingKey();
      if (!key) return;
      const tag = tagOf(key, memberId);
      const tags = (readCookie(req, browserCookieName()) ?? '')
        .split('.')
        .filter((t) => TAG.test(t));
      const known =
        tags.some((t) => sameTag(t, tag)) ||
        (await this.heldSessionOf(req, memberId));
      res.cookie(
        browserCookieName(),
        [tag, ...tags.filter((t) => !sameTag(t, tag))]
          .slice(0, MAX_MEMBERS)
          .join('.'),
        cookieOptions(BROWSER_COOKIE_MS),
      );
      if (known || !(await this.hasOtherWebSession(memberId, sessionId))) {
        return;
      }
      this.logger.log(`Web sign-in from a new browser for user ${memberId}`);
      void this.telegramLogger.notifyUser(
        memberId,
        newBrowserDm(req.header('user-agent')),
      );
    } catch (error) {
      this.logger.warn(
        `Known browser check for user ${memberId} failed: ${(error as Error).message}`,
      );
    }
  }

  /** The session cookie this browser sent is (or was) one of theirs */
  private async heldSessionOf(
    req: Request,
    memberId: string,
  ): Promise<boolean> {
    const token = readCookie(req, sessionCookieName());
    if (!token || !looksLikeSessionToken(token)) return false;
    const rows = await this.knexService
      .knex('user_session')
      .where({ token_hash: hashToken(token), user_id: memberId })
      .count<{ n: string }[]>({ n: '*' });
    return Number(rows[0]?.n ?? 0) > 0;
  }

  /** They've signed in on the web before (any other web session still on record) */
  private async hasOtherWebSession(
    memberId: string,
    sessionId: string,
  ): Promise<boolean> {
    const rows = await this.knexService
      .knex('user_session')
      .where({ user_id: memberId, kind: 'web' })
      .whereNot({ id: sessionId })
      .count<{ n: string }[]>({ n: '*' });
    return Number(rows[0]?.n ?? 0) > 0;
  }
}

/** The HMAC key, from JWT_SECRET (none: no messages) */
function signingKey(): Buffer | null {
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  return createHash('sha256').update(`bd-known-browser:${secret}`).digest();
}

/** 16 bytes of HMAC-SHA256 of the member ID, base64url (22 chars) */
const tagOf = (key: Buffer, memberId: string): string =>
  createHmac('sha256', key)
    .update(memberId)
    .digest()
    .subarray(0, 16)
    .toString('base64url');

const sameTag = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The Telegram message (HTML; only fixed words from the user agent) */
export function newBrowserDm(userAgent: string | undefined): string {
  const device = describeBrowser(userAgent);
  return `New sign-in to Bitcoin Deepa on the web${device ? ` (${device})` : ''}. If this wasn't you, contact support in this chat right away.`;
}

/** "Chrome on Mac", from a fixed list; null when it can't tell */
export function describeBrowser(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  const ua = userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /SamsungBrowser\//.test(ua)
        ? 'Samsung Internet'
        : /Firefox\/|FxiOS\//.test(ua)
          ? 'Firefox'
          : /Chrome\/|CriOS\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : null;
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /CrOS/.test(ua)
              ? 'ChromeOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os;
}
