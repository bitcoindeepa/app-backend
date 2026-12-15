import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { RequestWithUser } from '../auth/conditional-auth.guard';
import { WALLET_HEADER } from './member-wallet';
import { MemberWalletService } from './member-wallet.service';

/**
 * Resolves the request's wallet into `user.wallet`
 * (MemberWalletService.forRequest): the X-Wallet-Id header on the web, the
 * fixed one in the Mini App. Only on routes that work with a wallet (money,
 * balance, history, P2P, /wallets, /user/me, passkey approvals), after
 * ConditionalAuthGuard and before PasskeyApprovalGuard; other routes never
 * read member_wallet. requestWallet() refuses to read a wallet it didn't
 * resolve.
 */
@Injectable()
export class WalletGuard implements CanActivate {
  constructor(private readonly wallets: MemberWalletService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const user = request.user;
    if (!user) return true;
    if (!user.walletResolved) {
      user.wallet = await this.wallets.forRequest(
        user,
        request.header(WALLET_HEADER),
      );
      user.walletResolved = true;
    }
    return true;
  }
}
