import {
  CallHandler,
  ExecutionContext,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import {
  AdminAuditInterceptor,
  adminRequestEntry,
} from './admin-audit.interceptor';
import type { AuditService } from './audit.service';
import { AUDITED_KEY, SKIP_AUDIT_KEY } from './audited.decorator';

const admin = { user: { id: 'a1', email: 'a@x.io' } };

function request(overrides: Record<string, unknown> = {}) {
  return {
    method: 'GET',
    path: '/admin/members',
    route: { path: '/admin/members' },
    params: {},
    query: { q: 'nimal' },
    body: {},
    headers: { 'user-agent': 'Mozilla' },
    ip: '1.2.3.4',
    admin,
    ...overrides,
  } as never;
}

describe('adminRequestEntry', () => {
  it('records a read with its query', () => {
    expect(
      adminRequestEntry(request(), undefined, {
        statusCode: 200,
        durationMs: 7,
      }),
    ).toEqual({
      action: 'READ',
      entityType: 'admin_request',
      entityId: null,
      source: 'ADMIN',
      adminUserId: 'a1',
      actorEmail: 'a@x.io',
      succeeded: true,
      snapshot: {
        method: 'GET',
        path: '/admin/members',
        route: '/admin/members',
        query: { q: 'nimal' },
        status: 200,
        duration_ms: 7,
      },
      ipAddress: '1.2.3.4',
      userAgent: 'Mozilla',
    });
  });

  it('names the row an annotated write acts on, with its redacted body', () => {
    const entry = adminRequestEntry(
      request({
        method: 'POST',
        path: '/admin/admins',
        route: { path: '/admin/admins' },
        query: {},
        body: { email: 'b@x.io', password: 'secret-password-1' },
      }),
      { action: 'CREATE', entity: 'admin_user', idFrom: 'response' },
      { statusCode: 201, durationMs: 3, result: { id: 'new-admin' } },
    );
    expect(entry).toMatchObject({
      action: 'CREATE',
      entityType: 'admin_user',
      entityId: 'new-admin',
      snapshot: {
        body: { email: 'b@x.io', password: '[REDACTED]' },
        status: 201,
      },
    });
  });

  it('takes the id from the route param and keeps a refusal', () => {
    const entry = adminRequestEntry(
      request({
        method: 'POST',
        path: '/admin/bank-reviews/b1/reject',
        params: { id: 'b1' },
        query: {},
        body: { reason: 'blurry' },
      }),
      { action: 'UPDATE', entity: 'user_bank_account' },
      {
        statusCode: 404,
        durationMs: 2,
        error: new NotFoundException('Bank account not found'),
      },
    );
    expect(entry).toMatchObject({
      action: 'UPDATE',
      entityId: 'b1',
      succeeded: false,
      snapshot: { status: 404, error: 'Bank account not found' },
    });
  });

  it('never stores the internals of an unexpected error', () => {
    const entry = adminRequestEntry(request(), undefined, {
      statusCode: 500,
      durationMs: 1,
      error: new Error('connection to db-internal:5432 refused'),
    });
    expect(entry.snapshot).toMatchObject({ error: 'Internal error' });
  });
});

describe('AdminAuditInterceptor', () => {
  function run(
    req: Record<string, unknown>,
    handler: CallHandler,
    metadata: Record<string, unknown> = {},
  ) {
    const audit = { log: jest.fn() };
    const reflector = {
      getAllAndOverride: (key: string) => metadata[key],
      get: () => undefined,
    } as unknown as Reflector;
    const context = {
      getType: () => 'http',
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    const interceptor = new AdminAuditInterceptor(
      reflector,
      audit as unknown as AuditService,
    );
    return {
      audit,
      result: lastValueFrom(interceptor.intercept(context, handler)),
    };
  }

  it('logs an admin request once it has an answer', async () => {
    const { audit, result } = run(request({ method: 'POST', query: {} }), {
      handle: () => of({ ok: true }),
    });
    await expect(result).resolves.toEqual({ ok: true });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CREATE',
        succeeded: true,
        snapshot: expect.objectContaining({ status: 201 }),
      }),
    );
  });

  it('logs a refused admin request and lets the error through', async () => {
    const { audit, result } = run(request(), {
      handle: () => throwError(() => new NotFoundException()),
    });
    await expect(result).rejects.toBeInstanceOf(NotFoundException);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ succeeded: false }),
    );
  });

  it('leaves requests without an admin, and skipped endpoints, alone', async () => {
    const anon = run(request({ admin: undefined }), { handle: () => of(1) });
    await anon.result;
    expect(anon.audit.log).not.toHaveBeenCalled();

    const skipped = run(
      request(),
      { handle: () => of(1) },
      { [SKIP_AUDIT_KEY]: true },
    );
    await skipped.result;
    expect(skipped.audit.log).not.toHaveBeenCalled();
  });

  it('uses the endpoint annotation', async () => {
    const { audit, result } = run(
      request({
        path: '/admin/bank-reviews/b1/statement',
        params: { id: 'b1' },
      }),
      { handle: () => of({ url: 'x' }) },
      { [AUDITED_KEY]: { entity: 'user_bank_account' } },
    );
    await result;
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'READ',
        entityType: 'user_bank_account',
        entityId: 'b1',
      }),
    );
  });
});
