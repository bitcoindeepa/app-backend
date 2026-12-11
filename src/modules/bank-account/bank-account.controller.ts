import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ConditionalAuthGuard } from '../auth/conditional-auth.guard';
import { KycVerifiedGuard } from '../auth/kyc-verified.guard';
import { PasskeyUnlockedGuard } from '../auth/passkey-unlocked.guard';
import { CurrentUser } from '../auth/user.decorator';
import type { JwtPayload } from '../auth/auth.service';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { BankAccountService } from './bank-account.service';
import {
  AddBankAccountDto,
  CeyPassBankSessionDto,
  StatementUploadDto,
} from './dto/bank-account.dto';
import { SellEnabledGuard } from '../../common/sell-enabled';

@Controller('bank-accounts')
@UseGuards(ConditionalAuthGuard)
export class BankAccountController {
  constructor(
    private readonly bankAccounts: BankAccountService,
    private readonly telegramLogger: TelegramLoggerService,
  ) {}

  /** Supported banks (CeyPay list) */
  @Get('banks')
  @UseGuards(SellEnabledGuard)
  getBanks() {
    return this.bankAccounts.getBanks();
  }

  @Get()
  list(@CurrentUser() user: JwtPayload) {
    return this.bankAccounts.listForUser(user.id);
  }

  /** Step 1: a temporary presigned PUT URL for the bank statement. */
  @Post('statement-upload')
  @UseGuards(SellEnabledGuard, KycVerifiedGuard)
  createStatementUpload(
    @CurrentUser() user: JwtPayload,
    @Body() body: StatementUploadDto,
  ) {
    return this.bankAccounts.createStatementUpload(user.id, body);
  }

  /** Step 2: submit the account for admin review. */
  @Post()
  @UseGuards(SellEnabledGuard, KycVerifiedGuard, PasskeyUnlockedGuard)
  add(@CurrentUser() user: JwtPayload, @Body() body: AddBankAccountDto) {
    return this.telegramLogger.trackAction(
      '🏦 Bank account submitted',
      user,
      () => this.bankAccounts.submit(user.id, body),
    );
  }

  /**
   * A member linked to CeyPass adds their account on CeyPass's page: a
   * one-time link to it (409 ceypass_required when not linked).
   */
  @Post('ceypass-session')
  @UseGuards(SellEnabledGuard, KycVerifiedGuard, PasskeyUnlockedGuard)
  createCeyPassSession(
    @CurrentUser() user: JwtPayload,
    @Body() body: CeyPassBankSessionDto,
  ) {
    return this.bankAccounts.createCeyPassSession(user.id, body.returnTo);
  }

  /** Accounts CeyPass verified for the member (for another app) that they can use here */
  @Get('ceypass-options')
  @UseGuards(SellEnabledGuard)
  ceypassOptions(@CurrentUser() user: JwtPayload) {
    return this.bankAccounts.ceypassOptions(user.id);
  }

  /** Use one of them: verified here at once (registered with CeyPay) */
  @Post('ceypass/:ceypassId')
  @UseGuards(SellEnabledGuard, KycVerifiedGuard, PasskeyUnlockedGuard)
  useCeyPassAccount(
    @CurrentUser() user: JwtPayload,
    @Param('ceypassId') ceypassId: string,
  ) {
    return this.telegramLogger.trackAction(
      '🏦 Bank account from CeyPass',
      user,
      () => this.bankAccounts.useCeyPassAccount(user.id, ceypassId),
    );
  }

  @Delete(':id')
  @UseGuards(PasskeyUnlockedGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ): Promise<void> {
    await this.bankAccounts.remove(user.id, id);
  }
}
