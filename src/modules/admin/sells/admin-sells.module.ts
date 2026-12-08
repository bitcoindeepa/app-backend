import { Module } from '@nestjs/common';
import { KnexModule } from '../../knex/knex.module';
import { AdminSellsController } from './admin-sells.controller';
import { AdminSellsService } from './admin-sells.service';

// AdminSessionGuard comes from the global AdminAuthModule
@Module({
  imports: [KnexModule],
  controllers: [AdminSellsController],
  providers: [AdminSellsService],
})
export class AdminSellsModule {}
