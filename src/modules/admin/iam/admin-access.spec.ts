import { BadRequestException } from '@nestjs/common';
import { hasPermission, toPermissionMap } from './admin-access';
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
