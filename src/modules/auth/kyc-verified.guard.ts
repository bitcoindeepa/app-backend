import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { UserService } from '../user/user.service';
import { JwtPayload } from './auth.service';
import { KycStatus } from '../user/enums/kyc-status.enum';

/**
 * Lets the request through only when the member's KYC is APPROVED. It always
 * checks wherever it is applied (handler or controller): there is no
 * separate opt-in decorator that could be forgotten and silently turn the
 * check off (#128). Apply it after ConditionalAuthGuard.
 */
@Injectable()
export class KycVerifiedGuard implements CanActivate {
  constructor(private userService: UserService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context.switchToHttp().getRequest<{ user?: JwtPayload }>();

    if (!user) {
      throw new ForbiddenException('User not authenticated');
    }

    const kycStatus = await this.userService.getKycStatus(user.id);
    if (kycStatus.status !== KycStatus.APPROVED) {
      const messages: Partial<Record<KycStatus, string>> = {
        [KycStatus.DECLINED]: `KYC verification declined: ${kycStatus.rejection_reason || 'Please retry verification'}`,
        [KycStatus.EXPIRED]:
          'KYC verification session has expired. Please verify again',
        [KycStatus.KYC_EXPIRED]:
          'Previous KYC verification has expired. Please verify again',
        [KycStatus.ABANDONED]:
          'KYC verification was abandoned. Please complete the verification process',
        [KycStatus.NOT_STARTED]:
          'KYC verification not started. Please complete the verification process',
        [KycStatus.IN_PROGRESS]:
          'KYC verification is in progress. Please complete the verification process',
        [KycStatus.IN_REVIEW]:
          'KYC verification is under manual review. Please wait for completion',
      };
      throw new ForbiddenException(
        messages[kycStatus.status as KycStatus] ?? 'KYC verification required',
      );
    }

    return true;
  }
}
