import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type { JSONWebKeySet, JWTPayload, JWTVerifyGetKey } from 'jose';
import { KnexService } from '../knex/knex.service';
import { errorMessage } from '../../common/error-message';
import { importEsm } from '../../common/import-esm';
import { appOrigins } from './cookies';
import {
  LOGIN_ATTEMPT_TTL_MS,
  LoginError,
  type LoginErrorCode,
  safeReturnTo,
} from './telegram-oidc.service';

const DEFAULT_CEYPASS_URL = 'https://pass.ceylon.cash';
/** `contact` adds the member's email (and email_verified) to the ID token */
const DEFAULT_SCOPE = 'openid contact';
const TOKEN_TIMEOUT_MS = 10_000;
const JWKS_TTL_MS = 10 * 60 * 1000;
/** CeyPass's per-app id for a person (`lnk_` + base64url) */
const LINK_ID = /^lnk_[A-Za-z0-9_-]{8,128}$/;
/** Better Auth's jwt plugin signs with EdDSA by default; never HS* */
const ALGORITHMS = ['EdDSA', 'ES256', 'RS256'];

const importJose = () => importEsm<typeof import('jose')>('jose');

/** What we use from a CeyPass sign-in ID token (PR CeyPass-Mono#96) */
export interface CeyPassClaims {
  /** The id CeyPass's API and webhooks use for this person, for this app */
  link_id: string;
  /** With the `contact` scope only */
  email?: string;
  email_verified?: boolean;
  name?: string;
}

/**
 * A failure while connecting CeyPass to a signed-in member: the browser goes
 * back to the page that started it (`?ceypass_error=<code>`), not to the
 * sign-in screen, which a signed-in member never sees.
 */
export class CeyPassConnectError extends LoginError {
  constructor(
    code: LoginErrorCode,
    readonly returnTo: string,
  ) {
    super(code);
  }
}

/** `path` with one query parameter set (a same-app path from safeReturnTo) */
export function withQueryParam(
  path: string,
  name: string,
  value: string,
): string {
  const url = new URL(path, 'http://app.invalid');
  url.searchParams.set(name, value);
  return `${url.pathname}${url.search}${url.hash}`;
}

export interface CeyPassLoginStart {
  attemptId: string;
  url: string;
}

export interface CeyPassLoginResult {
  claims: CeyPassClaims;
  returnTo: string;
  /** Set when a signed-in member is connecting CeyPass to their account */
  linkUserId: string | null;
}

interface AttemptRow {
  id: string;
  state_hash: Buffer;
  code_verifier: string;
  return_to: string;
  link_user_id: string | null;
  expires_at: Date;
}

const sha256 = (value: string): Buffer =>
  createHash('sha256').update(value).digest();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sign in with CeyPass (pass.ceylon.cash, the shared Ceylon Cash account):
 * the OIDC authorization code flow with PKCE, as a public client (no
 * secret). Same shape as Log In with Telegram: start saves a single-use
 * attempt and sends the browser to CeyPass's consent page; the callback
 * deletes the attempt before anything else, checks it, exchanges the code
 * server-side and verifies the ID token (CeyPass's JWKS, issuer, audience =
 * our client ID). The member is the token's `link_id`, never `sub`.
 * CeyPass's tokens are never kept.
 */
@Injectable()
export class CeyPassOidcService {
  private readonly logger = new Logger(CeyPassOidcService.name);
  private jwks: { keys: JWTVerifyGetKey; fetchedAt: number } | null = null;

  constructor(private readonly knexService: KnexService) {}

  /** CeyPass's origin (CEYPASS_URL, default https://pass.ceylon.cash) */
  baseUrl(): string {
    return (process.env.CEYPASS_URL || DEFAULT_CEYPASS_URL).replace(/\/$/, '');
  }

  /** `<CEYPASS_URL>/api/auth`, the `iss` of its tokens */
  issuer(): string {
    return `${this.baseUrl()}/api/auth`;
  }

  private get clientId(): string | undefined {
    return process.env.CEYPASS_CLIENT_ID;
  }

  isConfigured(): boolean {
    return !!(this.clientId && this.redirectUri() && appOrigins().length > 0);
  }

  /** This API's callback (registered as the app's redirect URI in CeyPass) */
  redirectUri(): string | undefined {
    if (process.env.CEYPASS_REDIRECT_URI) {
      return process.env.CEYPASS_REDIRECT_URI;
    }
    const base = process.env.BASE_URL?.replace(/\/$/, '');
    return base ? `${base}/auth/ceypass/callback` : undefined;
  }

  async start(params: {
    returnTo: unknown;
    linkUserId?: string | null;
  }): Promise<CeyPassLoginStart> {
    if (!this.isConfigured()) throw new LoginError('not_configured');
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    const [row] = await this.knexService
      .knex('ceypass_login_attempt')
      .insert({
        state_hash: sha256(state),
        code_verifier: codeVerifier,
        return_to: safeReturnTo(params.returnTo),
        link_user_id: params.linkUserId ?? null,
        expires_at: new Date(Date.now() + LOGIN_ATTEMPT_TTL_MS),
      })
      .returning<{ id: string }[]>('id');

    const url = new URL(`${this.baseUrl()}/api/auth/oauth2/authorize`);
    url.searchParams.set('client_id', this.clientId as string);
    url.searchParams.set('redirect_uri', this.redirectUri() as string);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', process.env.CEYPASS_SCOPE || DEFAULT_SCOPE);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return { attemptId: row.id, url: url.toString() };
  }

  async callback(params: {
    attemptId: string | undefined;
    code: unknown;
    state: unknown;
    error: unknown;
  }): Promise<CeyPassLoginResult> {
    if (!this.isConfigured()) throw new LoginError('not_configured');
    const attempt = await this.takeAttempt(params.attemptId);
    try {
      return await this.finish(attempt, params);
    } catch (error) {
      // A connect goes back to where it started, whatever went wrong
      if (attempt?.link_user_id) {
        throw new CeyPassConnectError(
          error instanceof LoginError ? error.code : 'exchange_failed',
          attempt.return_to,
        );
      }
      throw error;
    }
  }

  private async finish(
    attempt: AttemptRow | null,
    params: { code: unknown; state: unknown; error: unknown },
  ): Promise<CeyPassLoginResult> {
    if (params.error) throw new LoginError('cancelled');
    if (!attempt || new Date(attempt.expires_at).getTime() <= Date.now()) {
      throw new LoginError('attempt_expired');
    }
    if (
      typeof params.state !== 'string' ||
      !timingSafeEqual(sha256(params.state), Buffer.from(attempt.state_hash))
    ) {
      throw new LoginError('bad_state');
    }
    if (typeof params.code !== 'string' || !params.code) {
      throw new LoginError('exchange_failed');
    }

    const idToken = await this.exchangeCode(params.code, attempt.code_verifier);
    const claims = await this.verifyIdToken(idToken);
    return {
      claims,
      returnTo: attempt.return_to,
      linkUserId: attempt.link_user_id,
    };
  }

  /**
   * Signature against CeyPass's JWKS, issuer, audience (our client ID) and
   * expiry, then `link_id`. A token without one is refused
   * (missing_link_id): `sub` is never used in its place.
   */
  async verifyIdToken(idToken: string): Promise<CeyPassClaims> {
    let payload: JWTPayload;
    try {
      const { jwtVerify } = await importJose();
      const verify = async () =>
        (
          await jwtVerify(idToken, await this.keys(), {
            issuer: this.issuer(),
            audience: this.clientId as string,
            algorithms: ALGORITHMS,
          })
        ).payload;
      try {
        payload = await verify();
      } catch (error) {
        // Signed with a key we haven't fetched yet (a rotation): once more
        if ((error as { code?: string }).code !== 'ERR_JWKS_NO_MATCHING_KEY') {
          throw error;
        }
        this.resetKeys();
        payload = await verify();
      }
    } catch (error) {
      this.logger.warn(
        `CeyPass id_token verification failed: ${errorMessage(error)}`,
      );
      throw new LoginError('invalid_id_token');
    }
    const linkId = payload.link_id;
    if (typeof linkId !== 'string' || !LINK_ID.test(linkId)) {
      this.logger.warn('CeyPass id_token has no link_id claim');
      throw new LoginError('missing_link_id');
    }
    return {
      link_id: linkId,
      email: typeof payload.email === 'string' ? payload.email : undefined,
      email_verified: payload.email_verified === true,
      name: typeof payload.name === 'string' ? payload.name : undefined,
    };
  }

  /**
   * CeyPass's signing keys, fetched with fetch (so tests and the dev logger
   * see the call) and kept 10 minutes. A key we don't know yet refetches
   * once, for a key rotation.
   */
  private async keys(): Promise<JWTVerifyGetKey> {
    const fresh =
      this.jwks && Date.now() - this.jwks.fetchedAt < JWKS_TTL_MS
        ? this.jwks
        : null;
    if (fresh) return fresh.keys;
    const response = await fetch(`${this.issuer()}/jwks`, {
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`CeyPass JWKS: HTTP ${response.status}`);
    }
    const { createLocalJWKSet } = await importJose();
    const keys = createLocalJWKSet((await response.json()) as JSONWebKeySet);
    this.jwks = { keys, fetchedAt: Date.now() };
    return keys;
  }

  /** Forget the cached keys (tests, or after a rotation) */
  resetKeys(): void {
    this.jwks = null;
  }

  /** Delete-and-return: an attempt can be used at most once */
  private async takeAttempt(
    attemptId: string | undefined,
  ): Promise<AttemptRow | null> {
    if (!attemptId || !UUID.test(attemptId)) return null;
    const [row] = await this.knexService
      .knex('ceypass_login_attempt')
      .where({ id: attemptId })
      .del()
      .returning<AttemptRow[]>('*');
    return row ?? null;
  }

  private async exchangeCode(
    code: string,
    codeVerifier: string,
  ): Promise<string> {
    try {
      const response = await fetch(`${this.issuer()}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: this.redirectUri() as string,
          client_id: this.clientId as string,
          code_verifier: codeVerifier,
        }),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => ({}))) as {
        id_token?: unknown;
        error?: unknown;
      };
      if (!response.ok || typeof body.id_token !== 'string') {
        this.logger.warn(
          `CeyPass token exchange failed: HTTP ${response.status} ${typeof body.error === 'string' ? body.error : ''}`,
        );
        throw new LoginError('exchange_failed');
      }
      return body.id_token;
    } catch (error) {
      if (error instanceof LoginError) throw error;
      this.logger.warn(`CeyPass token exchange failed: ${errorMessage(error)}`);
      throw new LoginError('exchange_failed');
    }
  }
}
