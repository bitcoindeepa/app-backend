import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { Observable, tap } from 'rxjs';
import type { AdminSession } from '../admin/auth/admin-auth.config';
import { AuditEntity, type AuditAction } from './audit.constants';
import { auditPayload, AuditService } from './audit.service';
import {
  AUDITED_KEY,
  SKIP_AUDIT_KEY,
  type AuditedOptions,
} from './audited.decorator';

type AdminRequest = Request & { admin?: AdminSession };

const ACTION_BY_METHOD: Record<string, AuditAction> = {
  GET: 'READ',
  HEAD: 'READ',
  POST: 'CREATE',
  PUT: 'UPDATE',
  PATCH: 'UPDATE',
  DELETE: 'DELETE',
};

/**
 * Writes an audit_log entry for every admin dashboard request: anything that
 * got past AdminSessionGuard (which sets `request.admin`). Reads and writes,
 * succeeded or refused, with method, path, route, query, redacted body,
 * status and duration. Guards run before interceptors, so a request refused
 * at sign-in level (401) never reaches here; those are covered by the
 * sign-in entries.
 *
 * Global (registered by AuditModule); requests without an admin pass through
 * untouched.
 */
@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<AdminRequest>();
    if (!req?.admin) return next.handle();

    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(SKIP_AUDIT_KEY, targets)) {
      return next.handle();
    }
    const options = this.reflector.getAllAndOverride<
      AuditedOptions | undefined
    >(AUDITED_KEY, targets);
    const started = Date.now();
    // Nest sets the success status after interceptors run: work it out the same way
    const successStatus =
      this.reflector.get<number | undefined>(
        HTTP_CODE_METADATA,
        context.getHandler(),
      ) ?? (req.method.toUpperCase() === 'POST' ? 201 : 200);

    const record = (statusCode: number, result?: unknown, error?: unknown) =>
      this.audit.log(
        adminRequestEntry(req, options, {
          statusCode,
          durationMs: Date.now() - started,
          result,
          error,
        }),
      );

    return next.handle().pipe(
      tap({
        next: (result) => record(successStatus, result),
        error: (error: unknown) =>
          record(
            error instanceof HttpException ? error.getStatus() : 500,
            undefined,
            error,
          ),
      }),
    );
  }
}

/** The audit entry for one admin request. */
export function adminRequestEntry(
  req: AdminRequest,
  options: AuditedOptions | undefined,
  outcome: {
    statusCode: number;
    durationMs: number;
    result?: unknown;
    error?: unknown;
  },
) {
  const method = req.method.toUpperCase();
  const action = options?.action ?? ACTION_BY_METHOD[method] ?? 'READ';
  const params = (req.params ?? {}) as Record<string, string>;
  const idFrom = options?.idFrom ?? 'id';
  const entityId =
    idFrom === 'response'
      ? responseId(outcome.result)
      : (params[idFrom] ?? null);
  const userAgent = req.headers['user-agent'];
  const route = (req.route as { path?: string } | undefined)?.path;
  const succeeded = outcome.statusCode < 400;

  return {
    action,
    entityType: options?.entity ?? AuditEntity.ADMIN_REQUEST,
    entityId: options ? entityId : null,
    source: 'ADMIN' as const,
    adminUserId: req.admin?.user.id ?? null,
    actorEmail: req.admin?.user.email ?? null,
    succeeded,
    snapshot: {
      method,
      path: req.path,
      ...(route ? { route } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {}),
      ...(auditPayload(req.query) ? { query: auditPayload(req.query) } : {}),
      ...(method !== 'GET' && auditPayload(req.body)
        ? { body: auditPayload(req.body) }
        : {}),
      status: outcome.statusCode,
      duration_ms: outcome.durationMs,
      ...(!succeeded && outcome.error
        ? { error: errorText(outcome.error) }
        : {}),
    },
    ipAddress: req.ip ?? null,
    userAgent: typeof userAgent === 'string' ? userAgent : null,
  };
}

function responseId(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const id = (result as { id?: unknown }).id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

function errorText(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'string') return response.slice(0, 500);
    const message = (response as { message?: unknown }).message;
    const text = Array.isArray(message)
      ? message.join('; ')
      : typeof message === 'string'
        ? message
        : error.message;
    return text.slice(0, 500);
  }
  // Unexpected errors: don't keep internals, the error log has them
  return 'Internal error';
}
