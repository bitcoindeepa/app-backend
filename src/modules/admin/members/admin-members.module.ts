import { Module } from '@nestjs/common';
import { CeyPassModule } from '../../ceypass/ceypass.module';
import { KnexModule } from '../../knex/knex.module';
import { AdminMembersController } from './admin-members.controller';
import { AdminMemberDetailsService } from './admin-member-details.service';
import { AdminMembersService } from './admin-members.service';

@Module({
  imports: [KnexModule, CeyPassModule],
  controllers: [AdminMembersController],
  providers: [AdminMembersService, AdminMemberDetailsService],
})
export class AdminMembersModule {}
