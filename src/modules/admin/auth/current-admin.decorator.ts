import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { AdminAccess } from '../iam/admin-access';
import type { AdminSession } from './admin-auth.config';
import type { RequestWithAdmin } from './admin-session.guard';

/** The admin session attached by AdminSessionGuard. */
export const CurrentAdmin = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AdminSession =>
    ctx.switchToHttp().getRequest<RequestWithAdmin>().admin,
);

/** The admin's role and permissions, loaded by AdminSessionGuard. */
export const CurrentAdminAccess = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AdminAccess =>
    ctx.switchToHttp().getRequest<RequestWithAdmin>().adminAccess,
);
