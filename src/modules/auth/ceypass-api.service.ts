import { Injectable } from '@nestjs/common';
import { createHash, createHmac } from 'crypto';

const DEFAULT_CEYPASS_URL = 'https://pass.ceylon.cash';
const TIMEOUT_MS = 8_000;
/** At Mini App launch: login must not wait long on CeyPass */
export const SIGN_IN_TIMEOUT_MS = 4_000;

/** What a CeyPass Mini App sign-in step answers */
export type CeyPassSignIn =
  | {
      status: 'signed_in';
      linkId: string;
      scopes: string[];
      /** For grantConsent when we need more than `scopes`: 10 min, once */
      consentToken: string;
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

/**
 * CeyPass's server API (signed with CEYPASS_API_KEY, `ak_live_<id>.sk_live_<secret>`):
 * the Mini App sign-in at launch. Every call carries x-api-key (the id only),
 * x-timestamp and x-signature `v2=` HMAC-SHA256 of
 * `v2\n<ts>\n<METHOD>\n<path>\n<body>` keyed with SHA256(secret).
 */
@Injectable()
export class CeyPassApiService {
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

  private async post(
    path: string,
    payload: Json,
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
    const body = JSON.stringify(payload);
    const timestamp = String(Date.now());
    const signature = createHmac(
      'sha256',
      createHash('sha256').update(secret).digest('hex'),
    )
      .update(`v2\n${timestamp}\nPOST\n${path}\n${body}`)
      .digest('hex');
    const base = (process.env.CEYPASS_URL || DEFAULT_CEYPASS_URL).replace(
      /\/$/,
      '',
    );

    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': keyId,
          'x-timestamp': timestamp,
          'x-signature': `v2=${signature}`,
        },
        body,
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
      const { error, code, message, ...details } = json;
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
    consentToken: String(body.consent_token),
  };
}
