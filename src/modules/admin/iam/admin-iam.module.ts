import { Module } from '@nestjs/common';
import { AdminRolesController } from './admin-roles.controller';
import { AdminRolesService } from './admin-roles.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';

/** Admins and RBAC roles (feature `iam`). AdminSessionGuard is global. */
@Module({
  controllers: [AdminRolesController, AdminUsersController],
  providers: [AdminRolesService, AdminUsersService],
})
export class AdminIamModule {}
