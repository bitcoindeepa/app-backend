import { ForbiddenException, SetMetadata } from '@nestjs/common';

/**
 * Whenever Sign in with CeyPass is on (CEYPASS_CLIENT_ID set), every Mini App
 * member must connect CeyPass. Until
 * they do, a `miniapp` session gets 403 `ceypass_required` on every
 * authenticated route except those marked @AllowWithoutCeyPass(): what the
 * app needs to show the Connect CeyPass screen and run the connect (who am I,
 * log out, connect), plus what lets a member stop paying and see their money
 * meanwhile (cancel their plan or a sale; read balance, history, plan and
 * orders). Never a route that moves money or changes other data. Web sessions are never gated: a web member signed in
 * with CeyPass or Telegram, and connects from settings. Checked in
 * ConditionalAuthGuard.
 */
export const isCeyPassRequired = (): boolean =>
  // Never lock members out of a CeyPass we aren't set up for
  !!process.env.CEYPASS_CLIENT_ID;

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
