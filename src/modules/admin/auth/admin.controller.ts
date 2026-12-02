import { Controller, Get, UseGuards } from '@nestjs/common';
import { SkipAudit } from '../../audit/audited.decorator';
import type { AdminAccess } from '../iam/admin-access';
import { ADMIN_FEATURES, FEATURE_CATALOGUE } from '../iam/iam.constants';
import type { AdminSession } from './admin-auth.config';
import { AdminPublic } from './admin-permission.decorator';
import { AdminSessionGuard } from './admin-session.guard';
import { CurrentAdmin, CurrentAdminAccess } from './current-admin.decorator';

@Controller('admin')
@UseGuards(AdminSessionGuard)
@AdminPublic()
export class AdminController {
  /** Who is signed in and what their role allows; the dashboard gates on this. */
  @Get('me')
  @SkipAudit()
  me(
    @CurrentAdmin() { user }: AdminSession,
    @CurrentAdminAccess() access: AdminAccess,
  ) {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: access.roleName,
      roleId: access.roleId,
      isSuperAdmin: access.isSuperAdmin,
      permissions: access.permissions,
      features: ADMIN_FEATURES.map((key) => ({
        key,
        ...FEATURE_CATALOGUE[key],
      })),
    };
  }
}
