import {
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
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
import { CreateAdminDto } from './dto/create-admin.dto';
import { SetAdminActiveDto, SetAdminRoleDto } from './dto/iam.dto';

@Controller('admin/iam/users')
@UseGuards(AdminSessionGuard)
@AdminFeature('iam')
export class AdminUsersController {
  private readonly logger = new Logger(AdminUsersController.name);

  constructor(private readonly users: AdminUsersService) {}

  @Get()
  list() {
    return this.users.list();
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.users.get(id);
  }

  @Post()
  @Audited({ action: 'CREATE', entity: 'admin_user', idFrom: 'response' })
  async create(
    @Body() body: CreateAdminDto,
    @CurrentAdmin() { user }: AdminSession,
    @CurrentAdminAccess() access: AdminAccess,
  ) {
    const created = await this.users.create(access, body);
    this.logger.log(`Admin ${created.email} created by ${user.email}`);
    return created;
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
