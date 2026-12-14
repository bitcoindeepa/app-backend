import { ForbiddenException } from '@nestjs/common';

/**
 * `user.ceypass_state`: what CeyPass last told us about a linked member's
 * account (CeyPassAccountService). null = fine.
 * - needs_reconnect: they stopped sharing with us or deleted their CeyPass
 *   account. The link stays, but it is dead: treated as not connected until
 *   they connect again: the same CeyPass account, or any once that one is
 *   deleted (UserService.connectCeyPass).
 * - on_hold: CeyPass suspended their account (403 `account_on_hold`).
 */
export const CEYPASS_STATES = ['needs_reconnect', 'on_hold'] as const;
export type CeyPassState = (typeof CEYPASS_STATES)[number];

export interface LinkedMember {
  ceypass_link_id?: string | null;
  ceypass_state?: string | null;
}

/** The link to read CeyPass with: none while the member must connect again */
export const liveCeyPassLink = (member: LinkedMember): string | null =>
  member.ceypass_state === 'needs_reconnect'
    ? null
    : (member.ceypass_link_id ?? null);

/** 403, never 401 (the app signs out on 401) */
export const accountOnHold = () =>
  new ForbiddenException({
    code: 'account_on_hold',
    message:
      'Your CeyPass account is on hold. Contact support in the bot chat.',
  });
