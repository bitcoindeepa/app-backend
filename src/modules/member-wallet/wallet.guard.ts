import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { RequestWithUser } from '../auth/conditional-auth.guard';
import { WALLET_HEADER } from './member-wallet';
import { MemberWalletService, type WalletUse } from './member-wallet.service';

const WALLET_USE = 'walletUse';

/**
 * The route only pays into the request's wallet (a card buy, a plan): in
 * the Mini App it may name the web wallet, as a GET may. Every other
 * non-GET route counts as spending from it (MemberWalletService.forRequest).
 */
export const PaysIntoWallet = () =>
  SetMetadata(WALLET_USE, 'receive' satisfies WalletUse);

/**
 * A non-GET route that never moves sats from the request's wallet (a
 * profile edit answering /user/me, decoding an invoice): it counts as a
 * read, so the Mini App may name the web wallet on it. Mark only routes
 * that can't spend: an unmarked one stays `spend`.
 */
export const ReadsWallet = () =>
  SetMetadata(WALLET_USE, 'read' satisfies WalletUse);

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
        // unless the route says otherwise
        request.method === 'GET'
          ? 'read'
          : (this.reflector.get<WalletUse | undefined>(
              WALLET_USE,
              context.getHandler(),
            ) ?? 'spend'),
      );
      user.walletResolved = true;
    }
    return true;
  }
}
