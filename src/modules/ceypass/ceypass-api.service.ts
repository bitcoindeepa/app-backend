import { Injectable } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';

const DEFAULT_CEYPASS_URL = 'https://pass.ceylon.cash';
const TIMEOUT_MS = 8_000;
/** An import carries a statement (up to 8 MB) */
const IMPORT_TIMEOUT_MS = 30_000;
/** At Mini App launch: login must not wait long on CeyPass */
export const SIGN_IN_TIMEOUT_MS = 4_000;
/** Before a Mini App connect: the member is waiting on the Connect button */
export const TELEGRAM_TICKET_TIMEOUT_MS = 2_000;

/** What a CeyPass Mini App sign-in step answers */
export type CeyPassSignIn =
  | {
      status: 'signed_in';
      linkId: string;
      scopes: string[];
      /**
       * For grantConsent when we need more than `scopes`: 10 min, once. After
       * a typed code only when CeyPass trusts us to show Allow ourselves
       */
      consentToken?: string;
    }
  | { status: 'email_required'; loginToken: string; expiresIn: number }
  | { status: 'consent_required'; consentToken: string };

/**
 * An error answer from CeyPass. `status` 0 = no answer (`timeout` or
 * `network_error`). `details` is the rest of the body (e.g. attempts_left).
 */
export class CeyPassApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CeyPassApiError';
  }
}

type Json = Record<string, unknown>;

/** CeyPass's KYC status for a user, as this app sees it */
export type CeyPassKycStatus =
  | 'NOT_STARTED'
  | 'PENDING'
  | 'IN_REVIEW'
  | 'VERIFIED'
  | 'FAILED';

/** GET /v1/kyc: the status, and the details the member allowed us to read */
export interface CeyPassKyc {
  linkId: string;
  status: CeyPassKycStatus;
  verifiedAt: string | null;
  /** kyc.profile, once verified */
  profile?: {
    fullName: string;
    dateOfBirth: string | null;
    nationality: string | null;
    /** ISO 3166-1 alpha-3; null when CeyPass didn't read the holder's nationality */
    nationalityCode: string | null;
  };
  /** kyc.address, once verified: the address on the ID, one line */
  address?: string | null;
  /** kyc.document, once verified. Never store it */
  document?: { type: string | null; number: string | null };
}

/**
 * CeyPass's answer to a KYC import. `in_progress`: their own CeyPass
 * verification is under way (ask again); `in_review`: CeyPass holds it for an
 * admin (no ID number read, or an open review); `declined`: Didit declined
 * them on CeyPass; `expired`: too old to attach.
 */
export const KYC_IMPORT_ANSWERS = [
  'attached',
  'already_verified',
  'conflict',
  'expired',
  'in_progress',
  'in_review',
  'declined',
] as const;
export type KycImport = (typeof KYC_IMPORT_ANSWERS)[number];

/** CeyPass's answer to a bank account import */
export type BankImportStatus =
  | 'attached'
  | 'duplicate'
  | 'limit'
  | 'name_mismatch';
const BANK_IMPORT_STATUSES: BankImportStatus[] = [
  'attached',
  'duplicate',
  'limit',
  'name_mismatch',
];

const unexpected = (what: string) =>
  new CeyPassApiError(
    502,
    'unexpected_response',
    `CeyPass answered ${what} with something unexpected`,
  );

/** GET /v1/user: what the member allowed us to read */
export interface CeyPassUser {
  linkId: string;
  /** Verified email (scope contact); null until verified */
  email: string | null;
  /** The name they asked to be called (scope profile) */
  name: string | null;
  /** Their CeyPass picture (both scopes) */
  picture: string | null;
  /** Whether they let us see both: a null above may just mean "none yet" */
  sharesProfile: boolean;
  /**
   * Scope telegram: the Telegram accounts they verified on CeyPass, oldest
   * first (username may be out of date). Undefined without the scope.
   */
  telegram?: { id: string; username: string | null }[];
}

export type CeyPassBankStatus = 'PENDING_REVIEW' | 'VERIFIED' | 'REJECTED';

/** A bank account on CeyPass, as this app may see it (never the full number) */
export interface CeyPassBankAccount {
  id: string;
  bankCode: number;
  bankName: string;
  /** Like ••••4567 */
  accountNumberMasked: string;
  holderName: string;
  status: CeyPassBankStatus;
  /** We sent it (through CeyPass's page): we see it in review and rejected too */
  submittedByUs: boolean;
  rejectionReason: string | null;
  /** The member's default account on CeyPass */
  isDefault: boolean;
  createdAt: string | null;
  reviewedAt: string | null;
}

/** A CeyPass webhook event (POST /ceypass/webhook) */
export interface CeyPassWebhookEvent {
  id: string;
  type: string;
  linkId: string;
  /** Ids or names only (`{ changed: "telegram" }` on `user.updated`), never values */
  data: Record<string, string>;
}

const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

/** GET /v1/user/status: whether we may still serve the member, and why not */
export interface CeyPassUserStatus {
  linkId: string;
  active: boolean;
  /** suspended or deleted by CeyPass, or revoked: they stopped sharing */
  reason: 'suspended' | 'deleted' | 'revoked' | null;
}

/**
 * Told when a call about a member answers that their link is gone (404
 * `link_not_found`: they stopped sharing or deleted their account) or their
 * account is suspended (403 `user_suspended`). Never for a transient error.
 */
export type CeyPassLinkErrorListener = (linkId: string) => Promise<void>;

const isLinkError = (error: unknown): error is CeyPassApiError =>
  error instanceof CeyPassApiError &&
  ((error.status === 404 && error.code === 'link_not_found') ||
    (error.status === 403 && error.code === 'user_suspended'));

/**
 * CeyPass's server API (signed with CEYPASS_API_KEY, `ak_live_<id>.sk_live_<secret>`):
 * the Mini App sign-in at launch and KYC. Every call carries x-api-key (the
 * id only), x-timestamp and x-signature `v2=` HMAC-SHA256 of
 * `v2\n<ts>\n<METHOD>\n<path>\n<body>` keyed with SHA256(secret); `path`
 * includes the query string, `body` is "" for a GET.
 */
@Injectable()
export class CeyPassApiService {
  private linkErrorListener: CeyPassLinkErrorListener | null = null;

  /** CeyPassAccountService checks the member's account on such an answer */
  onLinkError(listener: CeyPassLinkErrorListener): void {
    this.linkErrorListener = listener;
  }

  /** On when CEYPASS_CLIENT_ID and CEYPASS_API_KEY are set */
  isEnabled(): boolean {
    return !!process.env.CEYPASS_CLIENT_ID && !!process.env.CEYPASS_API_KEY;
  }

  async signInWithTelegram(initData: string): Promise<CeyPassSignIn> {
    return signInResult(
      await this.post(
        '/v1/auth/telegram',
        { init_data: initData },
        SIGN_IN_TIMEOUT_MS,
      ),
    );
  }

  /**
   * Asks CeyPass to offer linking this Telegram account on its consent screen
   * for the connect started with this PKCE challenge (`POST
   * /v1/auth/telegram/ticket`). CeyPass finds the ticket by our product and
   * the challenge, and links the account only at our code exchange.
   */
  async telegramLinkTicket(
    initData: string,
    codeChallenge: string,
  ): Promise<{ expiresIn: number }> {
    const body = await this.post(
      '/v1/auth/telegram/ticket',
      { init_data: initData, code_challenge: codeChallenge },
      TELEGRAM_TICKET_TIMEOUT_MS,
    );
    return { expiresIn: Number(body.expires_in) };
  }

  /** The login dialog: emails a code that works only for a login here */
  async startEmailLogin(email: string): Promise<string> {
    const body = await this.post('/v1/auth/email', { email });
    if (typeof body.login_token !== 'string') throw unexpected('the login');
    return body.login_token;
  }

  /** Checks that code. Typing it allows `openid` only (400 `wrong_code`, ...) */
  async verifyEmailLogin(
    loginToken: string,
    code: string,
  ): Promise<Extract<CeyPassSignIn, { status: 'signed_in' }>> {
    const result = signInResult(
      await this.post('/v1/auth/email/verify', {
        login_token: loginToken,
        code,
      }),
    );
    if (result.status !== 'signed_in') throw unexpected('the login');
    return result;
  }

  /** The member pressed Allow in our own dialog, for these scopes */
  async grantConsent(consentToken: string, scopes: string[]): Promise<void> {
    await this.post('/v1/auth/consent', {
      consent_token: consentToken,
      scopes,
    });
  }

  /**
   * GET /v1/user: the member's verified email (scope `contact`; null until
   * they proved it to CeyPass) and display name (scope `profile`). No phone:
   * CeyPass doesn't verify phone numbers.
   */
  async getUser(linkId: string): Promise<CeyPassUser> {
    const body = await this.linkRequest(
      linkId,
      'GET',
      `/v1/user?link_id=${encodeURIComponent(linkId)}`,
    );
    const textOrNull = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : null;
    return {
      linkId: String(body.link_id),
      email: textOrNull(body.email),
      name: textOrNull(body.name),
      picture: textOrNull(body.picture),
      sharesProfile: 'email' in body && 'name' in body,
      ...(Array.isArray(body.telegram)
        ? { telegram: telegramAccounts(body.telegram) }
        : {}),
    };
  }

  /** The member's KYC status and the details they allowed */
  async getKyc(linkId: string): Promise<CeyPassKyc> {
    const body = await this.linkRequest(
      linkId,
      'GET',
      `/v1/kyc?link_id=${encodeURIComponent(linkId)}`,
    );
    const profile = body.profile as Json | undefined;
    const document = body.document as Json | undefined;
    const textOrNull = (value: unknown) =>
      typeof value === 'string' ? value : null;
    return {
      linkId: String(body.link_id),
      status: String(body.status) as CeyPassKycStatus,
      verifiedAt: textOrNull(body.verified_at),
      ...(profile
        ? {
            profile: {
              fullName: String(profile.full_name),
              dateOfBirth: textOrNull(profile.date_of_birth),
              nationality: textOrNull(profile.nationality),
              nationalityCode: textOrNull(profile.nationality_code),
            },
          }
        : {}),
      ...('address' in body ? { address: textOrNull(body.address) } : {}),
      ...(document
        ? {
            document: {
              type: textOrNull(document.type),
              number: textOrNull(document.number),
            },
          }
        : {}),
    };
  }

  /**
   * A verification session for the member (their unfinished one again, if
   * any). `url` is for the member only: never store or log it. With
   * `callbackUrl` (https, on our product domain) Didit sends the member there
   * once they finish, instead of leaving them on its "close this page".
   */
  async createKycSession(
    linkId: string,
    callbackUrl?: string,
  ): Promise<{ sessionId: string; url: string; status: CeyPassKycStatus }> {
    const body = await this.linkRequest(linkId, 'POST', '/v1/kyc/session', {
      link_id: linkId,
      ...(callbackUrl ? { callback_url: callbackUrl } : {}),
    });
    const session = (body.session ?? {}) as Json;
    return {
      sessionId: String(session.id),
      url: String(session.url),
      status: String(body.kyc_status) as CeyPassKycStatus,
    };
  }

  /**
   * Checks a webhook from CeyPass: `x-ceypass-signature` = hex HMAC-SHA256
   * of `<x-ceypass-timestamp>.<raw body>` with CEYPASS_WEBHOOK_SECRET, sent
   * within 5 minutes. Null when it doesn't check out.
   */
  verifyWebhook(
    rawBody: Buffer | undefined,
    timestamp: string | undefined,
    signature: string | undefined,
  ): CeyPassWebhookEvent | null {
    const secret = process.env.CEYPASS_WEBHOOK_SECRET;
    if (!secret || !rawBody || !timestamp || !signature) return null;
    const sentAt = Number(timestamp);
    if (
      !Number.isFinite(sentAt) ||
      Math.abs(Date.now() - sentAt) > WEBHOOK_TOLERANCE_MS
    ) {
      return null;
    }
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.`)
      .update(rawBody)
      .digest();
    const received = Buffer.from(signature, 'hex');
    if (
      received.length !== expected.length ||
      !timingSafeEqual(received, expected)
    ) {
      return null;
    }
    try {
      const event = JSON.parse(rawBody.toString('utf8')) as Json;
      if (
        typeof event.id !== 'string' ||
        typeof event.type !== 'string' ||
        typeof event.link_id !== 'string'
      ) {
        return null;
      }
      const data: Record<string, string> = {};
      if (event.data && typeof event.data === 'object') {
        for (const [key, value] of Object.entries(event.data as Json)) {
          if (typeof value === 'string') data[key] = value;
        }
      }
      return { id: event.id, type: event.type, linkId: event.link_id, data };
    } catch {
      return null;
    }
  }

  /**
   * A one-time link to CeyPass's Add a bank account page for the member (15
   * minutes). CeyPass sends them back to `returnUrl` with `?bank=submitted`
   * or `?bank=cancelled`. Never store or log the link.
   */
  async createBankAccountSession(
    linkId: string,
    returnUrl: string,
  ): Promise<{ url: string }> {
    const body = await this.linkRequest(
      linkId,
      'POST',
      '/v1/bank-account/session',
      {
        link_id: linkId,
        return_url: returnUrl,
      },
    );
    return { url: String(body.url) };
  }

  /** The member's verified accounts (bank.read), plus every one we submitted */
  async listBankAccounts(linkId: string): Promise<CeyPassBankAccount[]> {
    const body = await this.linkRequest(
      linkId,
      'GET',
      `/v1/bank-account/list?link_id=${encodeURIComponent(linkId)}`,
    );
    // Never read an odd answer as "no accounts": that would retire them all
    if (!Array.isArray(body.bank_accounts)) {
      throw new CeyPassApiError(
        502,
        'unexpected_response',
        'CeyPass answered the bank account list without a list',
      );
    }
    const rows = body.bank_accounts as Json[];
    return rows.map((row) => ({
      id: String(row.id),
      bankCode: Number(row.bank_code),
      bankName: String(row.bank_name),
      accountNumberMasked: String(row.account_number_masked),
      holderName: String(row.holder_name),
      status: String(row.status) as CeyPassBankStatus,
      submittedByUs: row.submitted_by_this_product === true,
      rejectionReason:
        typeof row.rejection_reason === 'string' ? row.rejection_reason : null,
      isDefault: row.is_default === true,
      createdAt: typeof row.created_at === 'string' ? row.created_at : null,
      reviewedAt: typeof row.reviewed_at === 'string' ? row.reviewed_at : null,
    }));
  }

  /**
   * The full number of a verified account (bank.payout), only to register it
   * with CeyPay. Never store or log it.
   */
  async getPayoutDetail(
    linkId: string,
    bankAccountId: string,
  ): Promise<{ bankCode: number; accountNumber: string; holderName: string }> {
    const body = await this.linkRequest(
      linkId,
      'GET',
      `/v1/bank-account/${encodeURIComponent(bankAccountId)}/payout-detail?link_id=${encodeURIComponent(linkId)}`,
    );
    const row = (body.bank_account ?? {}) as Json;
    return {
      bankCode: Number(row.bank_code),
      accountNumber: String(row.account_number),
      holderName: String(row.holder_name),
    };
  }

  /**
   * Hand CeyPass the member's Didit verification: a Didit share token it
   * redeems with its own key (`POST /v1/import/kyc`, product permission
   * `can_import_verification`). Idempotent. Never log the token.
   */
  async importKyc(linkId: string, shareToken: string): Promise<KycImport> {
    const body = await this.linkRequest(
      linkId,
      'POST',
      '/v1/import/kyc',
      { link_id: linkId, share_token: shareToken },
      IMPORT_TIMEOUT_MS,
    );
    const kyc = body.kyc;
    if (!KYC_IMPORT_ANSWERS.includes(kyc as KycImport)) {
      throw unexpected('the KYC import');
    }
    return kyc as KycImport;
  }

  /**
   * Hand CeyPass a bank account we verified ourselves, with its statement
   * (`POST /v1/import/bank-account`; idempotent per `externalId`, our
   * `user_bank_account.id`). Never log the number or the statement.
   */
  async importBankAccount(account: {
    linkId: string;
    externalId: string;
    bankCode: number;
    accountNumber: string;
    accountName: string;
    verifiedAt: Date;
    statement: { contentType: string; data: Buffer };
  }): Promise<{ status: BankImportStatus; bankAccountId: string | null }> {
    const body = await this.linkRequest(
      account.linkId,
      'POST',
      '/v1/import/bank-account',
      {
        link_id: account.linkId,
        external_id: account.externalId,
        bank_code: account.bankCode,
        account_number: account.accountNumber,
        account_name: account.accountName,
        verified_at: account.verifiedAt.toISOString(),
        statement: {
          content_type: account.statement.contentType,
          data_base64: account.statement.data.toString('base64'),
        },
      },
      IMPORT_TIMEOUT_MS,
    );
    const status = body.status as BankImportStatus;
    if (!BANK_IMPORT_STATUSES.includes(status)) {
      throw unexpected('the bank account import');
    }
    return {
      status,
      bankAccountId:
        typeof body.bank_account_id === 'string' && body.bank_account_id
          ? body.bank_account_id
          : null,
    };
  }

  /**
   * GET /v1/user/status: whether CeyPass still lets us serve the member
   * (404 `link_not_found` for a link CeyPass doesn't know for us)
   */
  async getUserStatus(linkId: string): Promise<CeyPassUserStatus> {
    const body = await this.request(
      'GET',
      `/v1/user/status?link_id=${encodeURIComponent(linkId)}`,
    );
    const reason = body.reason;
    if (
      typeof body.active !== 'boolean' ||
      !(
        reason === null ||
        reason === 'suspended' ||
        reason === 'deleted' ||
        reason === 'revoked'
      ) ||
      body.active !== (reason === null)
    ) {
      throw new CeyPassApiError(
        502,
        'unexpected_response',
        'CeyPass answered the user status in a shape we do not know',
      );
    }
    return { linkId: String(body.link_id), active: body.active, reason };
  }

  /** A call about one member: a dead or suspended link is checked (onLinkError) */
  private async linkRequest(
    linkId: string,
    method: 'GET' | 'POST',
    path: string,
    payload?: Json,
    timeoutMs = TIMEOUT_MS,
  ): Promise<Json> {
    try {
      return await this.request(method, path, payload, timeoutMs);
    } catch (error) {
      if (isLinkError(error) && this.linkErrorListener) {
        // Never in the way of the answer: the listener logs its own failures
        await this.linkErrorListener(linkId).catch(() => undefined);
      }
      throw error;
    }
  }

  private post(path: string, payload: Json, timeoutMs = TIMEOUT_MS) {
    return this.request('POST', path, payload, timeoutMs);
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    payload?: Json,
    timeoutMs = TIMEOUT_MS,
  ): Promise<Json> {
    const apiKey = process.env.CEYPASS_API_KEY ?? '';
    const separator = apiKey.indexOf('.');
    const keyId = apiKey.slice(0, separator);
    const secret = apiKey.slice(separator + 1);
    if (
      separator < 0 ||
      !keyId.startsWith('ak_') ||
      !secret.startsWith('sk_')
    ) {
      throw new CeyPassApiError(
        0,
        'not_configured',
        'CEYPASS_API_KEY is not set',
      );
    }
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const timestamp = String(nextSignatureTimestamp());
    const signature = createHmac(
      'sha256',
      createHash('sha256').update(secret).digest('hex'),
    )
      .update(`v2\n${timestamp}\n${method}\n${path}\n${body}`)
      .digest('hex');
    const base = (process.env.CEYPASS_URL || DEFAULT_CEYPASS_URL).replace(
      /\/$/,
      '',
    );

    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(payload === undefined
            ? {}
            : { 'Content-Type': 'application/json' }),
          'x-api-key': keyId,
          'x-timestamp': timestamp,
          'x-signature': `v2=${signature}`,
        },
        ...(payload === undefined ? {} : { body }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = (error as Error)?.name === 'TimeoutError';
      throw new CeyPassApiError(
        0,
        timedOut ? 'timeout' : 'network_error',
        timedOut ? 'CeyPass did not answer in time' : 'Could not reach CeyPass',
      );
    }
    const json = (await response.json().catch(() => ({}))) as Json;
    if (!response.ok) {
      // CeyPass answers `{ error: { code, message, ...extra } }`; older
      // answers had them at the top level
      const nested =
        json.error && typeof json.error === 'object'
          ? (json.error as Json)
          : null;
      const { error, code, message, ...details } = nested
        ? { ...json, ...nested, error: undefined }
        : json;
      const text = (value: unknown) =>
        typeof value === 'string' ? value : undefined;
      throw new CeyPassApiError(
        response.status,
        text(code) ?? text(error) ?? 'error',
        text(message) ?? `CeyPass answered ${response.status}`,
        details,
      );
    }
    return json;
  }
}

let lastSignatureTimestamp = 0;

/**
 * The x-timestamp of a signed CeyPass request: now, or 1 ms past the last one
 * this process used. CeyPass accepts a signature once (409
 * `replayed_request`), so two identical requests in the same millisecond
 * (e.g. two status reads for one member) would otherwise sign the same bytes
 * and all but one be refused.
 */
export function nextSignatureTimestamp(now = Date.now()): number {
  lastSignatureTimestamp = Math.max(now, lastSignatureTimestamp + 1);
  return lastSignatureTimestamp;
}

/** CeyPass's per-app link id (as the ID token's `link_id`) */
const LINK_ID = /^lnk_[A-Za-z0-9_-]{8,128}$/;

function signInResult(body: Json): CeyPassSignIn {
  if (body.status === 'email_required') {
    return {
      status: 'email_required',
      loginToken: String(body.login_token),
      expiresIn: Number(body.expires_in),
    };
  }
  if (body.status === 'consent_required') {
    return {
      status: 'consent_required',
      consentToken: String(body.consent_token),
    };
  }
  // Anything else is refused, never read as signed in: a bad link id would be saved
  if (
    body.status !== 'signed_in' ||
    typeof body.link_id !== 'string' ||
    !LINK_ID.test(body.link_id)
  ) {
    throw new CeyPassApiError(
      502,
      'unexpected_response',
      'CeyPass answered the Telegram sign-in with something unexpected',
    );
  }
  return {
    status: 'signed_in',
    linkId: body.link_id,
    scopes: Array.isArray(body.scopes)
      ? body.scopes.filter((s): s is string => typeof s === 'string')
      : [],
    ...(typeof body.consent_token === 'string'
      ? { consentToken: body.consent_token }
      : {}),
  };
}

/** `telegram` of GET /v1/user: well-formed Telegram IDs only */
function telegramAccounts(
  list: unknown[],
): { id: string; username: string | null }[] {
  const out: { id: string; username: string | null }[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const { id, username } = item as Record<string, unknown>;
    const tg = typeof id === 'number' ? String(id) : id;
    if (typeof tg !== 'string' || !/^[1-9][0-9]{0,15}$/.test(tg)) continue;
    out.push({
      id: tg,
      username:
        typeof username === 'string' && username.trim()
          ? username.trim()
          : null,
    });
  }
  return out;
}
