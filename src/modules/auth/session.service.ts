import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import type { JwtPayload } from './auth.service';
import { isTelegramId } from '../user/member-id';

export type SessionKind = 'web' | 'miniapp';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * Per kind: idle timeout (slides while the user is active), hard limit from
 * creation, and how often activity is written (at most once per touchEvery,
 * so a busy user doesn't update their row on every request).
 * Both stay well under the bot's 1-year X-BDB-User link, which every login
 * renews.
 */
export const SESSION_POLICY: Record<
  SessionKind,
  { idleMs: number; absoluteMs: number; touchEveryMs: number }
> = {
  web: { idleMs: 30 * DAY, absoluteMs: 180 * DAY, touchEveryMs: DAY },
  miniapp: { idleMs: DAY, absoluteMs: 7 * DAY, touchEveryMs: HOUR },
};

export interface SessionUser extends JwtPayload {
  sessionId: string;
  sessionKind: SessionKind;
  /**
   * A web session of a member with a passkey that hasn't unlocked with it
   * (or not within UNLOCK_TTL_MS). PasskeyUnlockedGuard refuses
   * money-moving routes while it's true. Never true for the Mini App, where
   * passkeys can't run (Telegram's webview).
   */
  locked: boolean;
  /**
   * The member has connected CeyPass (`user.ceypass_link_id`), the link
   * still works (not `needs_reconnect`), and the session's Telegram account
   * wasn't removed from it (`member_wallet.ceypass_telegram` unlinked): the
   * Mini App CeyPass gate
   */
  ceypassLinked: boolean;
  /** CeyPass suspended their account (`ceypass_state` on_hold): 403 `account_on_hold` */
  ceypassOnHold: boolean;
  /**
   * The Mini App's fixed wallet (`user_session.wallet_id`, the Telegram
   * account it was opened from). Unused on the web: each tab names its own
   * (X-Wallet-Id). WalletGuard turns it into `user.wallet`.
   */
  walletId: string | null;
}

/** How long an unlocked web session may move money before unlocking again */
export const UNLOCK_TTL_MS = 12 * HOUR;

/** Whether a session is locked, from its kind and when it last unlocked */
export const isSessionLocked = (
  kind: SessionKind,
  hasPasskey: boolean,
  unlockedAt: Date | string | null,
  now = Date.now(),
): boolean =>
  kind === 'web' &&
  hasPasskey &&
  (!unlockedAt || now - new Date(unlockedAt).getTime() > UNLOCK_TTL_MS);

/** register/unlock: settings and the lock; approve: one send or sale payment */
export type ChallengeKind = 'register' | 'unlock' | 'approve';

/** A pending WebAuthn challenge lives this long (the browser prompt's timeout) */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface CreatedSession {
  token: string;
  sessionId: string;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

interface SessionRow {
  id: string;
  user_id: string;
  kind: SessionKind;
  last_seen_at: Date;
  absolute_expires_at: Date;
  username: string | null;
  tg_username: string | null;
  unlocked_at: Date | null;
  has_passkey: boolean;
  wallet_unlinked: boolean;
  ceypass_link_id: string | null;
  ceypass_state: string | null;
  wallet_id: string | null;
}

export const hashToken = (token: string): Buffer =>
  createHash('sha256').update(token).digest();

/** 32 random bytes, base64url: 43 chars, never contains '.' (legacy JWTs do) */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const looksLikeSessionToken = (token: string): boolean =>
  TOKEN_PATTERN.test(token);

/**
 * Server-side sessions for the user app. The token is 32 random bytes handed
 * to the client once (cookie on the web, response body in the Mini App); only
 * its SHA-256 is stored, so a DB leak doesn't leak usable tokens.
 */
/** The member's columns a sign-in is checked against (createIf) */
export interface SessionBasis {
  id: string;
  telegram_id: string | null;
  ceypass_link_id: string | null;
}

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);

  constructor(private readonly knexService: KnexService) {}

  private get knex() {
    return this.knexService.knex;
  }

  async create(
    userId: string,
    kind: SessionKind,
    meta: { userAgent?: string; ip?: string } = {},
    /** The Mini App's wallet (the Telegram account it was opened from) */
    walletId: string | null = null,
    db: Knex = this.knex,
  ): Promise<CreatedSession> {
    const policy = SESSION_POLICY[kind];
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const absoluteExpiresAt = new Date(now + policy.absoluteMs);
    const idleExpiresAt = new Date(
      Math.min(now + policy.idleMs, absoluteExpiresAt.getTime()),
    );
    const [row] = await db('user_session')
      .insert({
        user_id: userId,
        token_hash: hashToken(token),
        kind,
        idle_expires_at: idleExpiresAt,
        absolute_expires_at: absoluteExpiresAt,
        user_agent: meta.userAgent?.slice(0, 512) ?? null,
        ip: meta.ip?.slice(0, 64) ?? null,
        wallet_id: walletId,
      })
      .returning<{ id: string }[]>('id');
    return { token, sessionId: row.id, idleExpiresAt, absoluteExpiresAt };
  }

  /**
   * The same, only while what the sign-in was based on still holds (`still`,
   * read under the member's row lock); null otherwise. A sign-in waits on
   * CeyPass and the bot, and support may take the link off and end every
   * session meanwhile: either that sees this session, or this sees that.
   */
  async createIf(
    still: (member: SessionBasis, trx: Knex.Transaction) => Promise<boolean>,
    ...[userId, kind, meta, walletId]: [
      userId: string,
      kind: SessionKind,
      meta?: { userAgent?: string; ip?: string },
      walletId?: string | null,
    ]
  ): Promise<CreatedSession | null> {
    return this.knex.transaction(async (trx) => {
      const member = await trx<SessionBasis>('user')
        .where('id', userId)
        .whereNull('retired_at')
        .forShare()
        .first('id', 'telegram_id', 'ceypass_link_id');
      if (!member || !(await still(member, trx))) return null;
      return this.create(userId, kind, meta, walletId, trx);
    });
  }

  /**
   * The session's user, or null when the token is unknown, revoked or
   * expired. Slides the idle timeout (capped at the hard limit) at most once
   * per touchEvery.
   */
  async validate(token: string): Promise<SessionUser | null> {
    if (!looksLikeSessionToken(token)) return null;
    const now = new Date();
    const row = await this.knex('user_session as s')
      .join('user as u', 'u.id', 's.user_id')
      .where('s.token_hash', hashToken(token))
      .whereNull('s.revoked_at')
      // A retired member (folded into another one) is signed out everywhere
      .whereNull('u.retired_at')
      .where('s.idle_expires_at', '>', now)
      .where('s.absolute_expires_at', '>', now)
      .first<SessionRow | undefined>(
        's.id',
        's.user_id',
        's.kind',
        's.last_seen_at',
        's.absolute_expires_at',
        'u.username',
        'u.tg_username',
        'u.ceypass_link_id',
        'u.ceypass_state',
        's.unlocked_at',
        's.wallet_id',
        this.knex.raw(
          'exists (select 1 from user_passkey p where p.user_id = s.user_id) as has_passkey',
        ),
        // Removed from their CeyPass: its Mini App must connect again
        this.knex.raw(
          "exists (select 1 from member_wallet w where w.id = s.wallet_id and w.ceypass_telegram = 'unlinked') as wallet_unlinked",
        ),
      );
    if (!row) return null;

    const policy = SESSION_POLICY[row.kind];
    if (
      now.getTime() - new Date(row.last_seen_at).getTime() >=
      policy.touchEveryMs
    ) {
      const idle = new Date(
        Math.min(
          now.getTime() + policy.idleMs,
          new Date(row.absolute_expires_at).getTime(),
        ),
      );
      // Conditional on last_seen_at, so concurrent requests write once
      await this.knex('user_session')
        .where({ id: row.id, last_seen_at: row.last_seen_at })
        .update({ last_seen_at: now, idle_expires_at: idle })
        .catch((error: unknown) =>
          this.logger.warn(`Session touch failed: ${String(error)}`),
        );
    }

    return {
      id: row.user_id,
      username: row.username ?? undefined,
      tgUsername: row.tg_username ?? undefined,
      sessionId: row.id,
      sessionKind: row.kind,
      locked: isSessionLocked(
        row.kind,
        row.has_passkey,
        row.unlocked_at,
        now.getTime(),
      ),
      ceypassLinked:
        !!row.ceypass_link_id &&
        row.ceypass_state !== 'needs_reconnect' &&
        !row.wallet_unlinked,
      ceypassOnHold: row.ceypass_state === 'on_hold',
      walletId: row.wallet_id ?? null,
    };
  }

  /**
   * The member a legacy 7-day JWT names. Those carry the Telegram ID as
   * `id`, which stops being the member's `user.id` once they are re-keyed
   * (`rekey:members`): a Telegram ID is looked up by `user.telegram_id`.
   * Anything else (or a Telegram ID nobody has) is returned unchanged.
   * Also whether their CeyPass account is on hold, so a hold stops these
   * too (one indexed read per request).
   */
  async legacyMember(
    id: string,
  ): Promise<{ id: string; ceypassOnHold: boolean } | null> {
    type Row =
      | { id: string; ceypass_state: string | null; retired_at: Date | null }
      | undefined;
    const by = (column: 'telegram_id' | 'id') =>
      this.knex('user')
        .where(column, id)
        .first<Row>('id', 'ceypass_state', 'retired_at');
    // A member with the Telegram ID as `id` may have none in `telegram_id`:
    // never set, or cleared when they were joined into another one
    const row =
      (isTelegramId(id) ? await by('telegram_id') : undefined) ??
      (await by('id'));
    // Joined into another member: signed out, like their sessions
    if (row?.retired_at) return null;
    return {
      id: row?.id ?? id,
      ceypassOnHold: row?.ceypass_state === 'on_hold',
    };
  }

  /** Whether the member's session `sessionId` is still live (not revoked or expired) */
  async isLive(sessionId: string, userId: string): Promise<boolean> {
    const now = new Date();
    const row = await this.knex('user_session as s')
      .join('user as u', 'u.id', 's.user_id')
      .where({ 's.id': sessionId, 's.user_id': userId })
      .whereNull('u.retired_at')
      .whereNull('s.revoked_at')
      .where('s.idle_expires_at', '>', now)
      .where('s.absolute_expires_at', '>', now)
      .first<{ id: string } | undefined>('s.id');
    return !!row;
  }

  /** This session just unlocked with a passkey (in `trx` when given) */
  async markUnlocked(sessionId: string, trx?: Knex.Transaction): Promise<void> {
    await (trx ?? this.knex)('user_session')
      .where({ id: sessionId })
      .update({ unlocked_at: new Date() });
  }

  /**
   * Lock every other session of the user (their first passkey: a session
   * unlocked under an earlier, since removed passkey mustn't stay unlocked)
   */
  async lockOtherSessions(
    userId: string,
    exceptSessionId: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    await (trx ?? this.knex)('user_session')
      .where({ user_id: userId })
      .whereNot({ id: exceptSessionId })
      .whereNotNull('unlocked_at')
      .update({ unlocked_at: null });
  }

  /**
   * Remember the session's pending WebAuthn challenge (replaces any earlier
   * one: only the latest prompt can complete)
   */
  async setChallenge(
    sessionId: string,
    kind: ChallengeKind,
    challenge: string,
    action: string | null = null,
  ): Promise<void> {
    await this.knex('user_session')
      .where({ id: sessionId })
      .update({
        webauthn_challenge: challenge,
        webauthn_challenge_kind: kind,
        webauthn_challenge_action: action,
        webauthn_challenge_expires_at: new Date(Date.now() + CHALLENGE_TTL_MS),
      });
  }

  /**
   * Take the session's pending challenge of this kind (and the action it
   * approves), if it hasn't expired. Single use: it's cleared in the same
   * statement, so a response can't be replayed and two requests can't both
   * use it.
   */
  async takeChallenge(
    sessionId: string,
    kind: ChallengeKind,
  ): Promise<{ challenge: string; action: string | null } | null> {
    // RETURNING shows the new (null) value, so read the old one through a
    // locked subquery
    const result = await this.knex.raw<{
      rows: { challenge: string; action: string | null }[];
    }>(
      `UPDATE user_session s
          SET webauthn_challenge = NULL,
              webauthn_challenge_kind = NULL,
              webauthn_challenge_action = NULL,
              webauthn_challenge_expires_at = NULL
         FROM (SELECT id, webauthn_challenge, webauthn_challenge_action
                 FROM user_session
                WHERE id = ? FOR UPDATE) old
        WHERE s.id = old.id
          AND s.webauthn_challenge_kind = ?
          AND s.webauthn_challenge IS NOT NULL
          AND s.webauthn_challenge_expires_at > now()
    RETURNING old.webauthn_challenge AS challenge,
              old.webauthn_challenge_action AS action`,
      [sessionId, kind],
    );
    return result.rows[0] ?? null;
  }

  async revoke(sessionId: string): Promise<void> {
    await this.knex('user_session')
      .where({ id: sessionId })
      .whereNull('revoked_at')
      .update({ revoked_at: new Date() });
  }

  /** End the session a token names, if any (a browser logging in again) */
  async revokeToken(token: string): Promise<void> {
    if (!looksLikeSessionToken(token)) return;
    await this.knex('user_session')
      .where({ token_hash: hashToken(token) })
      .whereNull('revoked_at')
      .update({ revoked_at: new Date() });
  }

  /**
   * Every session of the user but this one (CeyPass disconnected: a session it
   * opened mustn't outlive it); returns how many
   */
  async revokeOtherSessions(
    userId: string,
    exceptSessionId: string | undefined,
  ): Promise<number> {
    const query = this.knex('user_session')
      .where({ user_id: userId })
      .whereNull('revoked_at');
    if (exceptSessionId) void query.whereNot({ id: exceptSessionId });
    return query.update({ revoked_at: new Date() });
  }

  /** Every session of the user (all devices); returns how many */
  async revokeAllForUser(userId: string): Promise<number> {
    return this.knex('user_session')
      .where({ user_id: userId })
      .whereNull('revoked_at')
      .update({ revoked_at: new Date() });
  }

  /**
   * Housekeeping: expired sessions, sessions revoked more than a week ago
   * and expired login attempts.
   */
  async deleteExpired(): Promise<{ sessions: number; attempts: number }> {
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * DAY);
    const sessions = await this.knex('user_session')
      .where('idle_expires_at', '<', now)
      .orWhere('absolute_expires_at', '<', now)
      .orWhere('revoked_at', '<', weekAgo)
      .del();
    // telegram_login_attempt (the removed Telegram web login) is no longer
    // written or cleaned; drop the table in a later release
    const attempts = await this.knex('passkey_login_attempt')
      .where('expires_at', '<', now)
      .del();
    return { sessions, attempts };
  }
}
