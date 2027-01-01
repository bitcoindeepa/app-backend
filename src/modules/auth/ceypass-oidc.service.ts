import { Injectable, Logger } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'crypto';
import type { JSONWebKeySet, JWTPayload, JWTVerifyGetKey } from 'jose';
import { errorMessage } from '../../common/error-message';
import { importEsm } from '../../common/import-esm';
import { appOrigins } from './cookies';
import {
  LOGIN_ATTEMPT_TTL_MS,
  LoginError,
  type LoginErrorCode,
  safeReturnTo,
} from './login-redirect';

const DEFAULT_CEYPASS_URL = 'https://pass.ceylon.cash';
/** `contact` adds the member's email (and email_verified) to the ID token */
/** `profile` adds the name they asked to be called (`name`) */
/** The email, and the verified ID for KYC, bank and CeyPay's originator record */
const DEFAULT_SCOPE =
  'openid profile contact kyc.status kyc.profile kyc.address kyc.document bank.read bank.payout';

/** What we ask CeyPass for (CEYPASS_SCOPE, default `openid profile contact kyc.status kyc.profile kyc.address kyc.document bank.read bank.payout`) */
export function ceypassScopes(): string[] {
  return (process.env.CEYPASS_SCOPE || DEFAULT_SCOPE)
    .split(/\s+/)
    .filter(Boolean);
}

/** What the login dialog and the profile box ask to see; the rest is asked when needed */
const DIALOG_DETAILS = ['profile', 'contact', 'kyc.status'];

export function ceypassDialogScopes(): string[] {
  const allowed = ceypassScopes();
  return DIALOG_DETAILS.filter((scope) => allowed.includes(scope));
}

/** Lets a member set a limit for payments from their CeyPass wallet */
const WALLET_TRANSFER_SCOPE = 'wallet.transfer';

/**
 * The browser sign-in's scopes: ceypassScopes plus `telegram`, the person's
 * linked Telegram accounts, so a web sign-up can take over a Telegram wallet
 * they already have (offered to them: GET /wallets/telegram-offers). Only
 * the browser sign-in asks: CeyPass doesn't offer it on the Mini App's
 * consent. CeyPass must allow the scope for our client first, or it refuses
 * the sign-in (invalid_scope).
 *
 * With CEYPASS_WALLET_PAYMENTS=true it also asks for `wallet.transfer`
 * ("Send payments from your wallet"): only then does CeyPass show the
 * member "Payments without asking" for Bitcoin Deepa on its Apps page.
 * Browser only, like `telegram`: the Mini App's own Allow screen can't
 * grant it, so the launch check (ceypassScopes) never waits for it. Off by
 * default, because a CeyPass that doesn't allow our client the scope (and
 * "Move funds") refuses every sign-in.
 */
export function ceypassWebScopes(): string[] {
  const scopes = ceypassScopes();
  const extra = ['telegram'];
  if (process.env.CEYPASS_WALLET_PAYMENTS === 'true') {
    extra.push(WALLET_TRANSFER_SCOPE);
  }
  return [...scopes, ...extra.filter((s) => !scopes.includes(s))];
}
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
  /** With the `profile` scope only: the name they asked to be called */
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

/** A CeyPass trip the login dialog or the profile box started */
export interface DialogTrip {
  /** The profile box's "Show my details": the member asking. Null: a login */
  detailsFor: string | null;
}

/**
 * Which trip a `state` is from, for where to send the browser when its
 * attempt cookie is gone (it took over 10 minutes). Anyone can write one, so
 * it says nothing about who is asking.
 */
export function dialogTripOfState(state: unknown): DialogTrip | undefined {
  if (typeof state !== 'string') return undefined;
  if (state.startsWith(DIALOG_STATE.login)) return { detailsFor: null };
  if (state.startsWith(DIALOG_STATE.details)) return { detailsFor: 'unknown' };
  return undefined;
}

const DIALOG_STATE = { login: 'dialog.', details: 'details.' };

/** A failed one: the browser goes back with `?ceypass=`, which those read */
export class CeyPassDialogError extends LoginError {
  constructor(
    code: LoginErrorCode,
    readonly trip: DialogTrip,
  ) {
    super(code);
  }
}

/** CeyPass's origin (CEYPASS_URL, default https://pass.ceylon.cash) */
export function ceypassOrigin(): string {
  return (process.env.CEYPASS_URL || DEFAULT_CEYPASS_URL).replace(/\/$/, '');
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
  /** The sealed attempt, for the attempt cookie (it holds no other copy) */
  attempt: string;
  url: string;
}

export interface CeyPassLoginResult {
  claims: CeyPassClaims;
  returnTo: string;
  /** Set when a signed-in member is connecting CeyPass to their account */
  linkUserId: string | null;
  /** Set when that connect started in the Mini App: its session (no cookie to check) */
  linkSessionId: string | null;
  /** That Mini App launch's Telegram account (null on the web) */
  linkTelegramId: string | null;
  /** That connect may only renew the link they have (connectCeyPass) */
  linkSameOnly: boolean;
  /** Set when the login dialog or the profile box started it */
  dialog: DialogTrip | null;
}

/** A sign-in in progress, kept only in the browser's attempt cookie */
interface Attempt {
  state: string;
  codeVerifier: string;
  returnTo: string;
  linkUserId: string | null;
  /** The Mini App session a connect started from (null on the web) */
  linkSessionId?: string | null;
  /** That launch's Telegram account (null on the web) */
  linkTelegramId?: string | null;
  linkSameOnly?: boolean;
  dialog?: DialogTrip | null;
  /** ms since the epoch */
  expiresAt: number;
}

const sha256 = (value: string): Buffer =>
  createHash('sha256').update(value).digest();

/** Bound into every sealed attempt, so nothing else we seal opens as one */
const ATTEMPT_AAD = 'ceypass_attempt.v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Sign in with CeyPass (pass.ceylon.cash, the shared Ceylon Cash account):
 * the OIDC authorization code flow with PKCE, as a public client (no
 * secret). Start seals the attempt (state, PKCE verifier, return path, the
 * member connecting, expiry) with AES-256-GCM into the attempt cookie and
 * sends the browser to CeyPass's consent page; nothing is stored here. The
 * callback opens the cookie (the controller clears it), checks expiry and
 * state, exchanges the code server-side and verifies the ID token (CeyPass's
 * JWKS, issuer, audience = our client ID). A replayed cookie gets nowhere:
 * CeyPass's codes are single use and bound to the verifier. The member is the
 * token's `link_id`, never `sub`. CeyPass's tokens are never kept.
 */
@Injectable()
export class CeyPassOidcService {
  private readonly logger = new Logger(CeyPassOidcService.name);
  private jwks: { keys: JWTVerifyGetKey; fetchedAt: number } | null = null;
  private sealKey: Buffer | null = null;

  /**
   * The attempt cookie's key: HKDF of BETTER_AUTH_SECRET (required in
   * production, the same on every instance). Without it (development) a key
   * per process, so a restart only drops sign-ins in progress.
   */
  private key(): Buffer {
    if (!this.sealKey) {
      const secret = process.env.BETTER_AUTH_SECRET;
      this.sealKey = secret
        ? Buffer.from(
            hkdfSync(
              'sha256',
              secret,
              Buffer.alloc(0),
              'bitcoindeepa ceypass attempt cookie v1',
              32,
            ),
          )
        : randomBytes(32);
    }
    return this.sealKey;
  }

  /** Seals `value` for an HttpOnly cookie; only `unseal` with the same `purpose` opens it */
  seal(value: object, purpose: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    cipher.setAAD(Buffer.from(purpose));
    const body = Buffer.concat([
      cipher.update(JSON.stringify(value), 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
  }

  /** What was sealed, or null for a missing, altered or foreign cookie */
  unseal(sealed: string | undefined, purpose: string): unknown {
    if (!sealed) return null;
    try {
      const raw = Buffer.from(sealed, 'base64url');
      if (raw.length <= IV_BYTES + TAG_BYTES) return null;
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.key(),
        raw.subarray(0, IV_BYTES),
      );
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const json = Buffer.concat([
        decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8');
      return JSON.parse(json) as unknown;
    } catch {
      return null;
    }
  }

  private open(sealed: string | undefined): Attempt | null {
    const value = this.unseal(sealed, ATTEMPT_AAD) as Partial<Attempt> | null;
    if (
      !value ||
      typeof value.state !== 'string' ||
      typeof value.codeVerifier !== 'string' ||
      typeof value.returnTo !== 'string' ||
      typeof value.expiresAt !== 'number' ||
      (value.linkUserId !== null && typeof value.linkUserId !== 'string') ||
      (value.linkSessionId != null &&
        typeof value.linkSessionId !== 'string') ||
      (value.linkTelegramId != null && typeof value.linkTelegramId !== 'string')
    ) {
      return null;
    }
    return value as Attempt;
  }

  /** Forget the derived key (tests that change BETTER_AUTH_SECRET) */
  resetSealKey(): void {
    this.sealKey = null;
  }

  /** CeyPass's origin (CEYPASS_URL, default https://pass.ceylon.cash) */
  baseUrl(): string {
    return ceypassOrigin();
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

  /**
   * `codeVerifier`: one made earlier with `newCodeVerifier()` (a Mini App
   * connect asks CeyPass for a Telegram link ticket with its challenge first).
   * `forceConsent`: `prompt=consent`, so CeyPass shows its consent screen
   * even to a member who allowed us before (to offer linking Telegram).
   * `switchAccount`: `prompt=login`, so CeyPass asks who is signing in even
   * when this browser is already signed in to a CeyPass account.
   * `dialog`: started by the login dialog or the profile box, which ask for
   * less (ceypassDialogScopes).
   */
  start(params: {
    returnTo: unknown;
    linkUserId?: string | null;
    linkSessionId?: string | null;
    linkTelegramId?: string | null;
    linkSameOnly?: boolean;
    codeVerifier?: string;
    forceConsent?: boolean;
    switchAccount?: boolean;
    dialog?: DialogTrip;
  }): CeyPassLoginStart {
    if (!this.isConfigured()) throw new LoginError('not_configured');
    const prefix = params.dialog
      ? DIALOG_STATE[params.dialog.detailsFor ? 'details' : 'login']
      : '';
    const state = prefix + randomBytes(32).toString('base64url');
    const codeVerifier = params.codeVerifier ?? newCodeVerifier();
    const codeChallenge = codeChallengeOf(codeVerifier);

    const sealed: Attempt = {
      state,
      codeVerifier,
      returnTo: safeReturnTo(params.returnTo),
      linkUserId: params.linkUserId ?? null,
      linkSessionId: params.linkSessionId ?? null,
      linkTelegramId: params.linkTelegramId ?? null,
      linkSameOnly: params.linkSameOnly === true,
      dialog: params.dialog ?? null,
      expiresAt: Date.now() + LOGIN_ATTEMPT_TTL_MS,
    };
    const attempt = this.seal(sealed, ATTEMPT_AAD);

    const url = new URL(`${this.baseUrl()}/api/auth/oauth2/authorize`);
    url.searchParams.set('client_id', this.clientId as string);
    url.searchParams.set('redirect_uri', this.redirectUri() as string);
    url.searchParams.set('response_type', 'code');
    const scopes = params.dialog
      ? ['openid', ...ceypassDialogScopes()]
      : ceypassWebScopes();
    url.searchParams.set('scope', scopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    const prompt = [
      ...(params.switchAccount ? ['login'] : []),
      ...(params.forceConsent ? ['consent'] : []),
    ];
    if (prompt.length > 0) url.searchParams.set('prompt', prompt.join(' '));
    return { attempt, url: url.toString() };
  }

  async callback(params: {
    attempt: string | undefined;
    code: unknown;
    state: unknown;
    error: unknown;
  }): Promise<CeyPassLoginResult> {
    if (!this.isConfigured()) throw new LoginError('not_configured');
    const attempt = this.open(params.attempt);
    try {
      return await this.finish(attempt, params);
    } catch (error) {
      if (attempt?.dialog) {
        throw new CeyPassDialogError(
          error instanceof LoginError ? error.code : 'exchange_failed',
          attempt.dialog,
        );
      }
      // A connect goes back to where it started, whatever went wrong
      if (attempt?.linkUserId) {
        throw new CeyPassConnectError(
          error instanceof LoginError ? error.code : 'exchange_failed',
          attempt.returnTo,
        );
      }
      throw error;
    }
  }

  private async finish(
    attempt: Attempt | null,
    params: { code: unknown; state: unknown; error: unknown },
  ): Promise<CeyPassLoginResult> {
    if (params.error) {
      // Only access_denied is the member saying no. Anything else
      // (invalid_scope, unauthorized_client, server_error, ...) is CeyPass
      // refusing our request: the controller alerts on it
      throw new LoginError(
        params.error === 'access_denied' ? 'cancelled' : 'ceypass_unavailable',
      );
    }
    if (!attempt || attempt.expiresAt <= Date.now()) {
      throw new LoginError('attempt_expired');
    }
    if (
      typeof params.state !== 'string' ||
      !timingSafeEqual(sha256(params.state), sha256(attempt.state))
    ) {
      throw new LoginError('bad_state');
    }
    if (typeof params.code !== 'string' || !params.code) {
      throw new LoginError('exchange_failed');
    }

    const idToken = await this.exchangeCode(params.code, attempt.codeVerifier);
    const claims = await this.verifyIdToken(idToken);
    return {
      claims,
      returnTo: attempt.returnTo,
      linkUserId: attempt.linkUserId,
      linkSessionId: attempt.linkSessionId ?? null,
      linkTelegramId: attempt.linkTelegramId ?? null,
      linkSameOnly: attempt.linkSameOnly === true,
      dialog: attempt.dialog ?? null,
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

/** A PKCE code verifier (RFC 7636: 43-128 characters) */
export function newCodeVerifier(): string {
  return randomBytes(48).toString('base64url');
}

/** Its S256 code challenge */
export function codeChallengeOf(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}
