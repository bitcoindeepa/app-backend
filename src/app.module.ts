import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { SubscriptionModule } from './modules/subscription/subscription.module';
import { PackageModule } from './modules/package/package.module';
import { AuthModule } from './modules/auth/auth.module';
import { LoginModule } from './modules/auth/login.module';
import { UserModule } from './modules/user/user.module';
import { TransactionModule } from './modules/transaction/transaction.module';
import { MemberWalletModule } from './modules/member-wallet/member-wallet.module';
import { RedisModule } from './modules/redis/redis.module';
import { HealthModule } from './modules/health/health.module';
import { BrandModule } from './modules/brand/brand.module';
import { SettlementModule } from './modules/settlement/settlement.module';
import { DiditModule } from './modules/didit/didit.module';
import { AdminModule } from './modules/admin/admin.module';
import { BankAccountModule } from './modules/bank-account/bank-account.module';
import { SellModule } from './modules/sell/sell.module';
import { BuyModule } from './modules/buy/buy.module';
import { P2pModule } from './modules/p2p/p2p.module';
import { PasskeyModule } from './modules/passkey/passkey.module';
import { AuditModule } from './modules/audit/audit.module';
import { EmailModule } from './modules/email/email.module';
import { McpModule } from './modules/mcp/mcp.module';
import { NotificationModule } from './modules/notification/notification.module';
import { NotificationApiModule } from './modules/notification/notification-api.module';
import { isMcpEnabled } from './modules/mcp/mcp-config.util';
import { StatsModule } from './modules/stats/stats.module';
import { validateEnv } from './config/env.validation';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    ScheduleModule.forRoot(),
    RedisModule,
    MemberWalletModule,
    NotificationModule,
    NotificationApiModule,
    SubscriptionModule,
    PackageModule,
    AuthModule,
    LoginModule,
    UserModule,
    TransactionModule,
    HealthModule,
    BrandModule,
    SettlementModule,
    DiditModule,
    BankAccountModule,
    SellModule,
    BuyModule,
    P2pModule,
    PasskeyModule,
    AuditModule,
    EmailModule,
    AdminModule,
    StatsModule,
    // Read-only DB MCP for admins (Claude), off unless MCP_DB_ENABLED=true
    ...(isMcpEnabled() ? [McpModule] : []),
  ],
})
export class AppModule {}
