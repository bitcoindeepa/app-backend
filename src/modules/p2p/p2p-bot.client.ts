import { isMemberId } from '../user/member-id';
import { Injectable, Logger } from '@nestjs/common';
import type { KeyObject } from 'crypto';
import axios from 'axios';
import {
  loadEd25519Key,
  P2P_SIGNING_VERSION,
  P2P_SIGNING_VERSION_V2,
  sha256hex,
  signBotRequest,
} from '../bitcoindeepa/bot-signer';

/**
 * Who a P2P call is for (bot `docs/dca-backend-integration.md` §5):
 * - a Telegram credential, forwarded unchanged: only for the login call
 *   (POST /api/v1/init), which makes the user's wallet if needed
 * - a user with a wallet, named by our own session (X-BDB-User): every other call
 */
export type P2pCaller =
  | { kind: 'initData'; value: string }
  | { kind: 'idToken'; value: string }
  | { kind: 'user'; userId: string };

export interface P2pBotResponse {
  status: number;
  /** Parsed JSON, or the raw text (e.g. a plain-text "Access denied") */
  body: unknown;
}

/** The bot rejects P2P bodies over 16 KiB */
const MAX_BODY_BYTES = 16 * 1024;
/**
 * Internal sends run synchronously in the request, and an invoice payment
 * waits up to 15 s for the payment to settle
 */
const SEND_TIMEOUT_MS = 60_000;
const SLOW_PATHS = ['/send', '/invoice/pay'];

export const P2P_KEY_ENV = 'BITCOINDEEPA_PRIVATE_KEY_PEM';

/**
 * The bot's /api/v1/init and /api/v1/p2p API, signed with the bot key (the
 * same key as the DCA wallet's send API). No X-Wallet-ID.
 * - init: BDB-P2P-ED25519-V1 over ..., sha256(credential), sha256(body)
 * - everything else: BDB-P2P-ED25519-V2 over ..., userId, sha256(body),
 *   with X-BDB-User: userId and no Telegram header
 */
@Injectable()
export class P2pBotClient {
  private readonly logger = new Logger(P2pBotClient.name);
  private readonly apiUrl = process.env.BITCOINDEEPA_API_URL || '';
  private readonly timeout = parseInt(
    process.env.BITCOINDEEPA_TIMEOUT || '10000',
    10,
  );
  private readonly key: KeyObject | null = loadEd25519Key(
    process.env[P2P_KEY_ENV],
    P2P_KEY_ENV,
    this.logger,
  );

  constructor() {
    if (process.env.P2P_ENABLED !== 'false' && !this.key) {
      this.logger.warn(
        `P2P is on but ${P2P_KEY_ENV} is not set (or invalid): /p2p answers 503`,
      );
    }
  }

  isConfigured(): boolean {
    return !!(this.apiUrl && this.key);
  }

  /**
   * One signed call. Any HTTP answer is returned (the caller maps it); only
   * "no answer" (timeout, network) throws. The body is serialized once and
   * those exact bytes are hashed and sent - the bot also rejects unknown
   * fields, so callers pass exactly the documented ones.
   */
  async request(
    method: 'GET' | 'POST',
    path: string,
    caller: P2pCaller,
    body?: Record<string, unknown>,
    /** Overrides the default (BITCOINDEEPA_TIMEOUT; 60 s for /send) */
    timeoutMs?: number,
  ): Promise<P2pBotResponse> {
    if (!this.key) throw new Error('P2P API is not configured');
    const raw = body ? JSON.stringify(body) : '';
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
      throw new Error('P2P request body is over 16 KiB');
    }

    let who: Record<string, string>;
    let signed: ReturnType<typeof signBotRequest>;
    if (caller.kind === 'user') {
      // user.id: the Telegram ID, or the account ID of a member without
      // Telegram (the bot takes either in X-BDB-User and the signed text)
      if (!isMemberId(caller.userId)) {
        throw new Error('P2P caller is not a member ID');
      }
      who = { 'X-BDB-User': caller.userId };
      signed = signBotRequest({
        version: P2P_SIGNING_VERSION_V2,
        method,
        pathWithQuery: path,
        hashedLines: [caller.userId, sha256hex(raw)],
        key: this.key,
      });
    } else {
      who = {
        [caller.kind === 'initData'
          ? 'X-Telegram-Init-Data'
          : 'X-Telegram-ID-Token']: caller.value,
      };
      signed = signBotRequest({
        version: P2P_SIGNING_VERSION,
        method,
        pathWithQuery: path,
        hashedLines: [sha256hex(caller.value), sha256hex(raw)],
        key: this.key,
      });
    }

    const response = await axios.request<unknown>({
      method,
      url: `${this.apiUrl}${path}`,
      data: body ? raw : undefined,
      // The signed bytes must be the sent bytes
      transformRequest: [(data: unknown) => data],
      validateStatus: () => true,
      headers: { 'Content-Type': 'application/json', ...who, ...signed },
      timeout:
        timeoutMs ??
        (SLOW_PATHS.some((slow) => path.endsWith(slow))
          ? SEND_TIMEOUT_MS
          : this.timeout),
    });
    return { status: response.status, body: response.data };
  }
}
