import type { P2pBotClient } from '../p2p/p2p-bot.client';
import { accountIdForTelegramId } from './member-id';

/**
 * Before `rekey:members --execute`: does the bot take an account ID in
 * X-BDB-User? A re-keyed member is named to the bot by `user.id` (their
 * account ID), which only bot `dev` (and `main` after its dev → main
 * release) reads (`GetUserByRef`). An older bot answers every such call 401
 * `unauthorized` ("X-BDB-User must be a numeric Telegram user ID"), so
 * re-keyed members would lose their balance, sends and sales.
 *
 * The probe is one read: `GET /api/v1/p2p/me` (balance and limits, no side
 * effects) for a member about to be re-keyed, named by the account ID they
 * will get. A new bot finds their wallet and answers it (200, with that
 * `account_id`); an old one refuses the header (401 `unauthorized`).
 *
 * The probe stands in for the whole bot dev → main release, not just P2P:
 * a re-keyed member is also named by `account_id` in the JSON bodies of
 * `/send` (`to`), the collect payer, `/userbalance` and `/usertransactions`.
 * Those ship in the same bot release as `GetUserByRef`, so `accepts` here
 * means the rest works too. If they are ever released separately, probe
 * them as well.
 */
export type BotProbeOutcome = 'accepts' | 'refuses' | 'unknown';

export interface BotProbeResult {
  outcome: BotProbeOutcome;
  detail: string;
}

/** Members tried before giving up (some have no bot wallet) */
export const PROBE_MAX_MEMBERS = 5;
const ME_PATH = '/api/v1/p2p/me';

type ProbeClient = Pick<P2pBotClient, 'request' | 'isConfigured'>;

const codeOf = (body: unknown): string | undefined =>
  body && typeof body === 'object'
    ? (body as { code?: unknown }).code?.toString()
    : undefined;

export async function probeBotAcceptsAccountIds(
  client: ProbeClient,
  telegramIds: string[],
): Promise<BotProbeResult> {
  if (!client.isConfigured()) {
    return {
      outcome: 'unknown',
      detail:
        'bot API not configured (BITCOINDEEPA_API_URL / BITCOINDEEPA_PRIVATE_KEY_PEM)',
    };
  }
  const tried = telegramIds.slice(0, PROBE_MAX_MEMBERS);
  for (const telegramId of tried) {
    const accountId = accountIdForTelegramId(telegramId);
    let status: number;
    let body: unknown;
    try {
      ({ status, body } = await client.request('GET', ME_PATH, {
        kind: 'user',
        userId: accountId,
      }));
    } catch (error) {
      return {
        outcome: 'unknown',
        detail: `no answer from the bot (${(error as Error).message})`,
      };
    }
    const code = codeOf(body);
    if (status === 200) {
      const answered = (body as { account_id?: unknown } | null)?.account_id;
      if (answered === accountId) {
        return {
          outcome: 'accepts',
          detail: `the bot found member ${telegramId}'s wallet by account ID ${accountId}`,
        };
      }
      return {
        outcome: 'unknown',
        detail: `200 for ${accountId} but with account_id ${String(answered)}`,
      };
    }
    if (status === 401 && code === 'unauthorized') {
      return {
        outcome: 'refuses',
        detail:
          'the bot reads only Telegram IDs in X-BDB-User (401 unauthorized): release bot dev → main first',
      };
    }
    // Found by account ID but can't send (banned, not started): it was read
    if (status === 403 && code === 'sender_not_allowed') {
      return {
        outcome: 'accepts',
        detail: `the bot found member ${telegramId} by account ID ${accountId} (sender_not_allowed)`,
      };
    }
    // No wallet with that account ID: maybe this member never started the
    // bot. Try the next one.
    if (status === 403 && code === 'sender_not_found') continue;
    return {
      outcome: 'unknown',
      detail: `unexpected answer ${status}${code ? ` ${code}` : ''}`,
    };
  }
  return {
    outcome: 'unknown',
    detail: `the bot found none of ${tried.length} member(s) by account ID (sender_not_found)`,
  };
}

/**
 * Why `--execute` must not write, or null. The bot refusing account IDs
 * always blocks. A probe that couldn't tell (bot unreachable from here, IP
 * allowlist, no wallet found) blocks unless `--bot-accepts-account-ids` says
 * someone checked by hand that the bot running in this environment is a
 * release with GetUserByRef.
 */
export function executeBlockedReason(
  probe: BotProbeResult,
  { botAcceptsAccountIds }: { botAcceptsAccountIds: boolean },
): string | null {
  if (probe.outcome === 'accepts') return null;
  if (probe.outcome === 'refuses') {
    return `the bot doesn't accept account IDs: ${probe.detail}`;
  }
  if (botAcceptsAccountIds) return null;
  return `couldn't confirm the bot accepts account IDs (${probe.detail}); fix that, or pass --bot-accepts-account-ids once you've checked the bot release by hand`;
}
