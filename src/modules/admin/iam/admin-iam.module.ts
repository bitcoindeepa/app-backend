import { Module } from '@nestjs/common';
import {
  AdminInviteAcceptController,
  AdminInvitesController,
} from './admin-invites.controller';
import { AdminInvitesService } from './admin-invites.service';
import { AdminRolesController } from './admin-roles.controller';
import { AdminRolesService } from './admin-roles.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';

/** Admins, invites and RBAC roles (feature `iam`). AdminSessionGuard is global. */
@Module({
  controllers: [
    AdminRolesController,
    AdminUsersController,
    AdminInvitesController,
    AdminInviteAcceptController,
  ],
  providers: [AdminRolesService, AdminUsersService, AdminInvitesService],
})
export class AdminIamModule {}
