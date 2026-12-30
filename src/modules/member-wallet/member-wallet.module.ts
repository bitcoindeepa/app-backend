import { Global, Module } from '@nestjs/common';
import { MemberWalletService } from './member-wallet.service';

@Global()
@Module({
  providers: [MemberWalletService],
  exports: [MemberWalletService],
})
export class MemberWalletModule {}
