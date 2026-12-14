import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { RequestWithUser } from '../auth/conditional-auth.guard';
import { MemberWalletService } from './member-wallet.service';

/**
 * Money routes: the request's `wallet_id` (the wallet its screen shows) must
 * be the session's wallet, else 409 wallet_mismatch
 * (MemberWalletService.assertClaim). Put it after ConditionalAuthGuard and
 * before PasskeyApprovalGuard, so a stale tab is told why before an approval
 * is used up. Reads the raw body, before validation.
 */
@Injectable()
export class WalletMatchGuard implements CanActivate {
  constructor(private readonly wallets: MemberWalletService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithUser>();
    if (!request.user) return true;
    const body = (request.body ?? {}) as { wallet_id?: unknown };
    await this.wallets.assertClaim(request.user, body.wallet_id);
    return true;
  }
}
