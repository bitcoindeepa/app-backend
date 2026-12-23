import { createHash } from 'crypto';

/**
 * What a passkey approval approves. The key is stored with the challenge
 * when the app asks for one (POST /passkey/approve/options) and rebuilt from
 * the real request by PasskeyApprovalGuard, so an approval for one send
 * (recipient, amount, idempotency key, and the wallet it leaves from) or one
 * sale can't be used for another. A send's wallet is the request's on both
 * sides (the tab's X-Wallet-Id, WalletGuard; never the body's): approved
 * from wallet A, a send from wallet B doesn't match its approval. A move
 * between the member's own wallets names both the same way. A sale
 * pays from its own wallet, which the order already names. An invoice
 * payment is approved for that invoice (its hash, so any spelling the bot
 * reads as the same invoice matches), its idempotency key and its wallet.
 */
export type ApprovalKind =
  | 'p2p_send'
  | 'wallet_move'
  | 'p2p_invoice'
  | 'sell_pay';

export interface ApprovalInput {
  to_telegram_id?: unknown;
  /** wallet_move: the member's other wallet */
  to_wallet_id?: unknown;
  amount?: unknown;
  idempotency_key?: unknown;
  order_id?: unknown;
  /** A bolt11 invoice (p2p_invoice) */
  invoice?: unknown;
  /** The request's wallet (WalletGuard); absent when unresolved */
  wallet_id?: unknown;
}

const part = (value: unknown): string =>
  typeof value === 'number' || typeof value === 'string'
    ? String(value).trim()
    : '';

/**
 * A positive whole number as P2pSendDto sees it: it converts with Number()
 * (@Type(() => Number), then @IsInt @Min(1)), so "1e3", "1000.0" and 1000
 * are the same send here too. Null for anything it would refuse.
 */
const whole = (value: unknown): number | null => {
  if (!['number', 'string', 'boolean'].includes(typeof value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
};

/**
 * The invoice as the bot reads it (trimmed, lower case, without
 * "lightning:"), hashed so the key stays short. Null when not a string.
 */
export function invoiceDigest(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const invoice = value
    .trim()
    .toLowerCase()
    .replace(/^lightning:/, '');
  return invoice ? createHash('sha256').update(invoice).digest('hex') : null;
}

/** The action's key, or null when the fields it needs are missing */
export function approvalKey(
  kind: ApprovalKind,
  input: ApprovalInput,
): string | null {
  if (kind === 'p2p_send') {
    const to = whole(input.to_telegram_id);
    const amount = whole(input.amount);
    const key = part(input.idempotency_key);
    if (to === null || amount === null || !key) return null;
    const wallet = part(input.wallet_id).toLowerCase();
    // The wallet goes before the free-text key, so no key can fake it
    return `p2p_send${wallet ? `@${wallet}` : ''}:${to}:${amount}:${key}`;
  }
  if (kind === 'wallet_move') {
    const from = part(input.wallet_id).toLowerCase();
    const to = part(input.to_wallet_id).toLowerCase();
    const amount = whole(input.amount);
    const key = part(input.idempotency_key);
    if (!from || !to || amount === null || !key) return null;
    return `wallet_move@${from}:${to}:${amount}:${key}`;
  }
  if (kind === 'p2p_invoice') {
    const invoice = invoiceDigest(input.invoice);
    const key = part(input.idempotency_key);
    if (!invoice || !key) return null;
    const wallet = part(input.wallet_id).toLowerCase();
    return `p2p_invoice${wallet ? `@${wallet}` : ''}:${invoice}:${key}`;
  }
  const order = part(input.order_id).toLowerCase();
  return order ? `sell_pay:${order}` : null;
}

/** Header the app sends the approval in: base64url(JSON of the WebAuthn response) */
export const APPROVAL_HEADER = 'x-passkey-assertion';
