import { BadRequestException } from '@nestjs/common';
import {
  canManageGrant,
  fullPermissionMap,
  hasPermission,
  toPermissionMap,
} from './admin-access';
import { parsePermissions } from './admin-roles.service';

describe('toPermissionMap', () => {
  it('fills every feature and treats write as read', () => {
    const map = toPermissionMap([
      { feature: 'member', can_read: true, can_write: false },
      { feature: 'bank_review', can_read: false, can_write: true },
      { feature: 'gone_feature', can_read: true, can_write: true },
    ]);
    expect(map.member).toEqual({ read: true, write: false });
    expect(map.bank_review).toEqual({ read: true, write: true });
    expect(map.iam).toEqual({ read: false, write: false });
    expect(map).not.toHaveProperty('gone_feature');
  });
});

describe('hasPermission', () => {
  const permissions = toPermissionMap([
    { feature: 'member', can_read: true, can_write: false },
  ]);

  it('checks the level', () => {
    const access = { isSuperAdmin: false, permissions };
    expect(hasPermission(access, 'member', 'read')).toBe(true);
    expect(hasPermission(access, 'member', 'write')).toBe(false);
    expect(hasPermission(access, 'iam', 'read')).toBe(false);
  });

  it('lets Super Admin do anything', () => {
    expect(
      hasPermission({ isSuperAdmin: true, permissions }, 'iam', 'write'),
    ).toBe(true);
  });
});

describe('parsePermissions', () => {
  it('keeps granted features and makes write imply read', () => {
    expect(
      parsePermissions({
        member: { read: true },
        bank_review: { write: true },
        log: { read: false, write: false },
      }),
    ).toEqual([
      { feature: 'member', can_read: true, can_write: false },
      { feature: 'bank_review', can_read: true, can_write: true },
    ]);
  });

  it('refuses unknown features and non-boolean flags', () => {
    expect(() => parsePermissions({ nope: { read: true } })).toThrow(
      BadRequestException,
    );
    expect(() => parsePermissions({ member: { read: 'yes' } })).toThrow(
      BadRequestException,
    );
  });
});

describe('canManageGrant', () => {
  const grant = (
    rows: { feature: string; can_read: boolean; can_write: boolean }[],
  ) => ({ isSuperAdmin: false, permissions: toPermissionMap(rows) });
  const manager = grant([
    { feature: 'iam', can_read: true, can_write: true },
    { feature: 'member', can_read: true, can_write: false },
  ]);
  const superAdmin = { isSuperAdmin: true, permissions: fullPermissionMap() };

  it('lets a Super Admin manage anything', () => {
    expect(canManageGrant(superAdmin, superAdmin)).toBe(true);
    expect(canManageGrant(superAdmin, manager)).toBe(true);
  });

  it('never lets anyone else touch the Super Admin role', () => {
    const everything = {
      isSuperAdmin: false,
      permissions: fullPermissionMap(),
    };
    expect(canManageGrant(manager, superAdmin)).toBe(false);
    expect(canManageGrant(everything, superAdmin)).toBe(false);
  });

  it('allows only grants within the actor’s own, read and write', () => {
    expect(canManageGrant(manager, manager)).toBe(true);
    expect(
      canManageGrant(
        manager,
        grant([{ feature: 'member', can_read: true, can_write: false }]),
      ),
    ).toBe(true);
    expect(canManageGrant(manager, grant([]))).toBe(true);
    expect(
      canManageGrant(
        manager,
        grant([{ feature: 'member', can_read: true, can_write: true }]),
      ),
    ).toBe(false);
    expect(
      canManageGrant(
        manager,
        grant([{ feature: 'log', can_read: true, can_write: false }]),
      ),
    ).toBe(false);
  });
});
