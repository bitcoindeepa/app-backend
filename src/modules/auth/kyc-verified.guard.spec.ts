import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { KycVerifiedGuard } from './kyc-verified.guard';
import { KycStatus } from '../user/enums/kyc-status.enum';
import type { UserService } from '../user/user.service';

function contextFor(user?: { id: string }): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    // No route metadata at all: the guard must not depend on any (#128)
    getHandler: () => () => undefined,
    getClass: () => class {},
  } as unknown as ExecutionContext;
}

function guardWith(status: KycStatus, rejection_reason?: string) {
  const getKycStatus = jest
    .fn()
    .mockResolvedValue({ status, rejection_reason });
  const guard = new KycVerifiedGuard({
    getKycStatus,
  } as unknown as UserService);
  return { guard, getKycStatus };
}

describe('KycVerifiedGuard', () => {
  it('lets an APPROVED member through', async () => {
    const { guard, getKycStatus } = guardWith(KycStatus.APPROVED);
    await expect(guard.canActivate(contextFor({ id: '42' }))).resolves.toBe(
      true,
    );
    expect(getKycStatus).toHaveBeenCalledWith('42');
  });

  it.each(Object.values(KycStatus).filter((s) => s !== KycStatus.APPROVED))(
    'refuses %s without any decorator on the route',
    async (status) => {
      const { guard } = guardWith(status);
      await expect(
        guard.canActivate(contextFor({ id: '42' })),
      ).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  it('includes the decline reason', async () => {
    const { guard } = guardWith(KycStatus.DECLINED, 'Document expired');
    await expect(guard.canActivate(contextFor({ id: '42' }))).rejects.toThrow(
      'KYC verification declined: Document expired',
    );
  });

  it('refuses a request with no user', async () => {
    const { guard, getKycStatus } = guardWith(KycStatus.APPROVED);
    await expect(guard.canActivate(contextFor())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(getKycStatus).not.toHaveBeenCalled();
  });
});
