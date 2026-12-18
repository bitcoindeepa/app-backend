import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { RequestWithUser } from '../auth/conditional-auth.guard';
import { WALLET_HEADER } from './member-wallet';
import { MemberWalletService } from './member-wallet.service';

const PAYS_INTO_WALLET = 'paysIntoWallet';

/**
 * The route only pays into the request's wallet (a card buy, a plan): in
 * the Mini App it may name the web wallet, as a GET may. Every other
 * non-GET route counts as spending from it (MemberWalletService.forRequest).
 */
export const PaysIntoWallet = () => SetMetadata(PAYS_INTO_WALLET, true);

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
  constructor(
    private readonly wallets: MemberWalletService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const user = request.user;
    if (!user) return true;
    if (!user.walletResolved) {
      user.wallet = await this.wallets.forRequest(
        user,
        request.header(WALLET_HEADER),
        // A GET only reads; anything else may spend from the wallet
        request.method === 'GET'
          ? 'read'
          : this.reflector.get<boolean>(PAYS_INTO_WALLET, context.getHandler())
            ? 'receive'
            : 'spend',
      );
      user.walletResolved = true;
    }
    return true;
  }
}
