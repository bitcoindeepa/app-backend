import { Body, Controller, Get, Param, Patch, UseGuards } from '@nestjs/common';
import { Audited } from '../../audit/audited.decorator';
import type { AdminSession } from '../auth/admin-auth.config';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import {
  CurrentAdmin,
  CurrentAdminAccess,
} from '../auth/current-admin.decorator';
import type { AdminAccess } from './admin-access';
import { AdminUsersService } from './admin-users.service';
import { SetAdminActiveDto, SetAdminRoleDto } from './dto/iam.dto';

@Controller('admin/iam/users')
@UseGuards(AdminSessionGuard)
@AdminFeature('iam')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Get()
  list() {
    return this.users.list();
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.users.get(id);
  }

  @Patch(':id/role')
  @Audited({ action: 'UPDATE', entity: 'admin_user' })
  setRole(
    @Param('id') id: string,
    @Body() body: SetAdminRoleDto,
    @CurrentAdmin() { user }: AdminSession,
    @CurrentAdminAccess() access: AdminAccess,
  ) {
    return this.users.setRole(user.id, access, id, body.roleId);
  }

  @Patch(':id/active')
  @Audited({ action: 'UPDATE', entity: 'admin_user' })
  setActive(
    @Param('id') id: string,
    @Body() body: SetAdminActiveDto,
    @CurrentAdmin() { user }: AdminSession,
    @CurrentAdminAccess() access: AdminAccess,
  ) {
    return this.users.setActive(user.id, access, id, body.active);
  }
}
