import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { KnexService } from '../../knex/knex.service';
import {
  type AdminAccess,
  hasPermission,
  loadAdminAccess,
} from '../iam/admin-access';
import type { AdminFeature, PermissionLevel } from '../iam/iam.constants';
import type { AdminAuth, AdminSession } from './admin-auth.config';
import {
  ADMIN_AUTH,
  ADMIN_ROLE,
  adminAppOrigins,
} from './admin-auth.constants';
import {
  ADMIN_FEATURE_KEY,
  ADMIN_PERMISSION_KEY,
  ADMIN_PUBLIC_KEY,
} from './admin-permission.decorator';

export interface RequestWithAdmin extends Request {
  admin: AdminSession;
  adminAccess: AdminAccess;
}

function toHeaders(req: Request): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/**
 * Protects admin dashboard endpoints:
 * 1. State-changing requests must come from the dashboard's origin (CSRF:
 *    the cookie alone would ride along on a form posted from another page).
 * 2. A valid Better Auth session of an active admin account.
 * 3. The admin's role must grant the route's feature: read for GET/HEAD,
 *    write otherwise (@AdminFeature), or the level set by @AdminPermission.
 *    @AdminPublic routes only need step 2. Routes that declare nothing are
 *    refused, so a new endpoint is closed until it names its feature.
 */
@Injectable()
export class AdminSessionGuard implements CanActivate {
  constructor(
    @Inject(ADMIN_AUTH) private readonly auth: AdminAuth,
    private readonly reflector: Reflector,
    private readonly db: KnexService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithAdmin>();
    if (
      !SAFE_METHODS.includes(req.method) &&
      !adminAppOrigins().includes(req.header('origin') ?? '')
    ) {
      throw new ForbiddenException('Unexpected origin');
    }
    const session = await this.auth.api.getSession({ headers: toHeaders(req) });

    if (!session) throw new UnauthorizedException();
    if (session.user.role !== ADMIN_ROLE || session.user.banned) {
      throw new ForbiddenException();
    }

    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(
      ADMIN_PUBLIC_KEY,
      targets,
    );
    const explicit = this.reflector.getAllAndOverride<
      { feature: AdminFeature; level: PermissionLevel } | undefined
    >(ADMIN_PERMISSION_KEY, targets);
    const feature = this.reflector.getAllAndOverride<AdminFeature | undefined>(
      ADMIN_FEATURE_KEY,
      targets,
    );

    const access = await loadAdminAccess(this.db.knex, session.user.id);
    req.admin = session;
    req.adminAccess = access;

    if (isPublic) return true;
    const needed =
      explicit ??
      (feature
        ? {
            feature,
            level: (SAFE_METHODS.includes(req.method)
              ? 'read'
              : 'write') as PermissionLevel,
          }
        : undefined);
    if (!needed) {
      throw new ForbiddenException('This endpoint declares no permission');
    }
    if (!hasPermission(access, needed.feature, needed.level)) {
      throw new ForbiddenException(
        `Your role can't ${needed.level === 'read' ? 'view' : 'change'} ${needed.feature}`,
      );
    }
    return true;
  }
}
