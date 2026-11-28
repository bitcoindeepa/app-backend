import { auditPayload, auditRow, redactSecrets } from './audit.service';

describe('audit trail rows', () => {
  it('maps an entry to its audit_log row', () => {
    expect(
      auditRow({
        action: 'UPDATE',
        entityType: 'user_bank_account',
        entityId: 'b1',
        source: 'ADMIN',
        adminUserId: 'a1',
        actorEmail: 'a@x.io',
        succeeded: true,
        snapshot: { method: 'POST', body: { reason: 'blurry' } },
        ipAddress: '1.2.3.4',
        userAgent: 'Mozilla',
      }),
    ).toEqual({
      action: 'UPDATE',
      entity_type: 'user_bank_account',
      entity_id: 'b1',
      source: 'ADMIN',
      admin_user_id: 'a1',
      actor_email: 'a@x.io',
      succeeded: true,
      snapshot: '{"method":"POST","body":{"reason":"blurry"}}',
      ip_address: '1.2.3.4',
      user_agent: 'Mozilla',
    });
  });

  it('fills the optional fields with null and an empty snapshot', () => {
    expect(
      auditRow({
        action: 'SIGN_OUT',
        entityType: 'admin_session',
        source: 'ADMIN',
        succeeded: true,
      }),
    ).toMatchObject({
      entity_id: null,
      admin_user_id: null,
      actor_email: null,
      snapshot: '{}',
      ip_address: null,
      user_agent: null,
    });
  });

  it('never keeps secrets, at any depth', () => {
    expect(
      redactSecrets({
        email: 'a@x.io',
        password: 'hunter2hunter2',
        nested: { access_token: 't', list: [{ client_secret: 's' }] },
        oauth_query: 'client_id=x&sig=y',
        empty: { token: null },
      }),
    ).toEqual({
      email: 'a@x.io',
      password: '[REDACTED]',
      nested: {
        access_token: '[REDACTED]',
        list: [{ client_secret: '[REDACTED]' }],
      },
      oauth_query: '[REDACTED]',
      empty: { token: null },
    });
  });

  it('keeps request payloads small', () => {
    expect(auditPayload({})).toBeUndefined();
    expect(auditPayload(undefined)).toBeUndefined();
    expect(auditPayload({ q: 'x' })).toEqual({ q: 'x' });
    expect(auditPayload({ big: 'x'.repeat(5000) })).toMatch(
      /\.\.\.\[truncated\]$/,
    );
  });
});
