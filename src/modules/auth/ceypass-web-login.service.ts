import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { errorMessage } from '../../common/error-message';
import { CeyPassImportService } from '../ceypass/ceypass-import.service';
import { CeyPassKycService } from '../ceypass/ceypass-kyc.service';
import { MemberContactService } from '../ceypass/member-contact.service';
import { UserService } from '../user/user.service';
import { cookieOptions, readCookie, sessionCookieName } from './cookies';
import { KnownBrowserService } from './known-browser.service';
import { LoginError } from './login-redirect';
import { SESSION_POLICY, SessionService } from './session.service';

/**
 * Signs this browser in as the member of a CeyPass link, once CeyPass said
 * whose it is: after its redirect, or a code typed in the login dialog.
 */
@Injectable()
export class CeyPassWebLoginService {
  private readonly logger = new Logger(CeyPassWebLoginService.name);

  constructor(
    private readonly userService: UserService,
    private readonly sessions: SessionService,
    private readonly knownBrowsers: KnownBrowserService,
    private readonly ceypassImport: CeyPassImportService,
    private readonly contacts: MemberContactService,
    private readonly kyc: CeyPassKycService,
  ) {}

  /**
   * The member connected to `linkId`, else a new member without Telegram.
   * Sets the session cookie; the session is locked like any other while the
   * member has a passkey.
   */
  async signIn(
    req: Request,
    res: Response,
    { linkId, name }: { linkId: string; name?: string },
  ): Promise<{ memberId: string; isNewMember: boolean }> {
    const known = await this.userService.getUserByCeyPassLink(linkId);
    // This sign-in is their sign-up: the app counts it (`sign_up`)
    let isNewMember = false;
    // Signed in with it again: the link works (CeyPass brought it back)
    if (known) await this.userService.clearReconnect(known.id, linkId);
    let signedIn = known;
    if (!signedIn) {
      ({ member: signedIn, created: isNewMember } =
        await this.userService.createCeyPassMember({ linkId, name }));
      // Push what we verified for this member to CeyPass (never blocks)
      void this.ceypassImport.push(signedIn.id);
    }
    await this.adoptName(signedIn.id, name);
    // No wallet is made or added here: a member without one sets it up in
    // the app (Link Telegram, or Use a web wallet: POST /wallets/web), and
    // the Telegram accounts CeyPass says are theirs are offered to them
    // there (GET /wallets/telegram-offers), never added without asking

    // This browser's previous session ends here
    const previous = readCookie(req, sessionCookieName());
    if (previous) await this.sessions.revokeToken(previous);
    const session = await this.sessions.createIf(
      (m) => Promise.resolve(m.ceypass_link_id === linkId),
      signedIn.id,
      'web',
      { userAgent: req.header('user-agent'), ip: req.ip },
    );
    // The link was taken off them while they signed in
    if (!session) throw new LoginError('exchange_failed');
    res.cookie(
      sessionCookieName(),
      session.token,
      cookieOptions(SESSION_POLICY.web.absoluteMs),
    );
    this.logger.log(`CeyPass web login for user ${signedIn.id}`);
    await this.knownBrowsers.afterWebSignIn(
      req,
      res,
      signedIn.id,
      session.sessionId,
    );
    return { memberId: signedIn.id, isNewMember };
  }

  /** They let us see more on CeyPass: show it now, not once the caches end */
  async detailsShared(
    memberId: string,
    linkId: string,
    name?: string,
  ): Promise<void> {
    await this.contacts.forget(linkId);
    await this.kyc.forget(linkId);
    await this.adoptName(memberId, name);
  }

  /** The CeyPass name for a member still on the default one; never fails a login */
  async adoptName(memberId: string, name?: string): Promise<void> {
    await this.userService.adoptCeyPassName(memberId, name).catch((err) => {
      this.logger.warn(
        `CeyPass name not saved for ${memberId}: ${errorMessage(err)}`,
      );
    });
  }
}
