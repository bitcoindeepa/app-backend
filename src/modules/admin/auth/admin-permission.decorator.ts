import { SetMetadata } from '@nestjs/common';
import type {
  AdminFeature as Feature,
  PermissionLevel,
} from '../iam/iam.constants';

export const ADMIN_FEATURE_KEY = 'admin:feature';
export const ADMIN_PERMISSION_KEY = 'admin:permission';
export const ADMIN_PUBLIC_KEY = 'admin:public';

/**
 * The feature a controller (or handler) belongs to. GET/HEAD need read on it,
 * any other method needs write. AdminSessionGuard refuses routes with neither
 * this, @AdminPermission nor @AdminPublic (fail closed).
 */
export const AdminFeature = (feature: Feature) =>
  SetMetadata(ADMIN_FEATURE_KEY, feature);

/** An explicit feature + level for one handler, overriding the method rule. */
export const AdminPermission = (feature: Feature, level: PermissionLevel) =>
  SetMetadata(ADMIN_PERMISSION_KEY, { feature, level });

/** Any signed-in admin, whatever their role (e.g. their own profile). */
export const AdminPublic = () => SetMetadata(ADMIN_PUBLIC_KEY, true);
