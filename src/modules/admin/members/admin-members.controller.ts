import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { Audited } from '../../audit/audited.decorator';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { AdminMemberDetailsService } from './admin-member-details.service';
import { AdminMembersService } from './admin-members.service';
import { ListMembersQueryDto } from './dto/list-members.dto';

@Controller('admin/members')
@UseGuards(AdminSessionGuard)
@AdminFeature('member')
export class AdminMembersController {
  constructor(
    private readonly members: AdminMembersService,
    private readonly memberDetails: AdminMemberDetailsService,
  ) {}

  @Get()
  list(@Query() query: ListMembersQueryDto) {
    return this.members.list(query);
  }

  /** Wallets and bank accounts, for the details sheet (read only) */
  @Get(':id/details')
  // Names the member, so the audit log says whose bank accounts were looked at
  @Audited({ entity: 'user' })
  details(@Param('id') id: string) {
    return this.memberDetails.details(id);
  }
}
