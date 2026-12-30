import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Audited } from '../../audit/audited.decorator';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { CurrentAdminAccess } from '../auth/current-admin.decorator';
import type { AdminAccess } from './admin-access';
import { AdminRolesService } from './admin-roles.service';
import { CreateRoleDto, UpdateRoleDto } from './dto/iam.dto';
import { ADMIN_FEATURES, FEATURE_CATALOGUE } from './iam.constants';

const uuid = new ParseUUIDPipe();

@Controller('admin/iam/roles')
@UseGuards(AdminSessionGuard)
@AdminFeature('iam')
export class AdminRolesController {
  constructor(private readonly roles: AdminRolesService) {}

  @Get()
  list() {
    return this.roles.list();
  }

  /** The features a role can grant, with labels for the role editor */
  @Get('features')
  features() {
    return ADMIN_FEATURES.map((key) => ({ key, ...FEATURE_CATALOGUE[key] }));
  }

  @Get(':id')
  get(@Param('id', uuid) id: string) {
    return this.roles.get(id);
  }

  @Post()
  @Audited({ action: 'CREATE', entity: 'admin_role', idFrom: 'response' })
  create(
    @Body() body: CreateRoleDto,
    @CurrentAdminAccess() access: AdminAccess,
  ) {
    return this.roles.create(access, body);
  }

  @Patch(':id')
  @Audited({ action: 'UPDATE', entity: 'admin_role' })
  update(
    @Param('id', uuid) id: string,
    @Body() body: UpdateRoleDto,
    @CurrentAdminAccess() access: AdminAccess,
  ) {
    return this.roles.update(access, id, body);
  }

  @Delete(':id')
  @Audited({ action: 'DELETE', entity: 'admin_role' })
  remove(
    @Param('id', uuid) id: string,
    @CurrentAdminAccess() access: AdminAccess,
  ) {
    return this.roles.remove(access, id);
  }
}
