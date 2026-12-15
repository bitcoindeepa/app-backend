import { ForbiddenException, SetMetadata } from '@nestjs/common';

/**
 * Whenever CeyPass is fully set up (CEYPASS_CLIENT_ID and CEYPASS_API_KEY,
 * the same condition as CeyPassApiService.isEnabled(): the Mini App launch
 * linking needs the API), every Mini App member must connect CeyPass. No
 * separate switch. Until they do, a `miniapp` session gets 403 `ceypass_required` on every
 * authenticated route except those marked @AllowWithoutCeyPass(): what the
 * app needs to show the Connect CeyPass screen and run the connect (who am I,
 * log out, connect), plus what lets a member stop paying and see their money
 * meanwhile (cancel their plan or a sale; read balance, history, plan and
 * orders). Never a route that moves money or changes other data. Web sessions are never gated: a web member signed in
 * with CeyPass or Telegram, and connects from settings. Checked in
 * ConditionalAuthGuard.
 *
 * The same routes stay open to a member whose CeyPass account is on hold
 * (CeyPass suspended it: `ceypass_state` on_hold), in the Mini App and on
 * the web; every other route answers 403 `account_on_hold`.
 */
export const isCeyPassRequired = (): boolean =>
  // Never lock members out of a CeyPass we aren't set up for (a client ID
  // alone would gate everyone while the login reports `ceypass: off`)
  !!process.env.CEYPASS_CLIENT_ID && !!process.env.CEYPASS_API_KEY;

export const ALLOW_WITHOUT_CEYPASS = 'allowWithoutCeyPass';

/** This route stays open to a Mini App member who hasn't connected CeyPass */
export const AllowWithoutCeyPass = () =>
  SetMetadata(ALLOW_WITHOUT_CEYPASS, true);

/** 403, never 401 (the app signs out on 401) */
export const ceypassRequired = () =>
  new ForbiddenException({
    code: 'ceypass_required',
    message: 'Connect CeyPass to keep using Bitcoin Deepa.',
  });
