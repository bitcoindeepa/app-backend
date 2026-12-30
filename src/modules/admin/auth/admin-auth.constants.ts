/** DI token for the Better Auth instance used by the admin dashboard. */
export const ADMIN_AUTH = Symbol('ADMIN_AUTH');

/** DI token for the Express handler that serves ADMIN_AUTH_BASE_PATH. */
export const ADMIN_AUTH_HANDLER = Symbol('ADMIN_AUTH_HANDLER');

/** Where the Better Auth handler is mounted (see app.setup.ts). */
export const ADMIN_AUTH_BASE_PATH = '/api/admin-auth';

/**
 * Better Auth role of every dashboard account (staff). What an admin may do
 * comes from their RBAC role (admin_user.role_id), not from this.
 */
export const ADMIN_ROLE = 'admin';

/**
 * Better Auth's admin-plugin routes (set-role, ban, impersonate, ...): any
 * account with ADMIN_ROLE could call them, skipping RBAC and the audit log.
 * Turned off over HTTP; admins are managed through /admin/iam instead.
 * Server-side auth.api calls still work.
 */
export const ADMIN_PLUGIN_PATHS = [
  '/admin/ban-user',
  '/admin/create-user',
  '/admin/get-user',
  '/admin/has-permission',
  '/admin/impersonate-user',
  '/admin/list-user-sessions',
  '/admin/list-users',
  '/admin/remove-user',
  '/admin/revoke-user-session',
  '/admin/revoke-user-sessions',
  '/admin/set-role',
  '/admin/set-user-password',
  '/admin/stop-impersonating',
  '/admin/unban-user',
  '/admin/update-user',
];

/** Comma-separated ADMIN_APP_URL -> list of allowed admin dashboard origins. */
export function adminAppOrigins(): string[] {
  return (process.env.ADMIN_APP_URL ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

/**
 * The admin dashboard's URL for `path` (alert links), or null when neither
 * ADMIN_DASHBOARD_URL nor ADMIN_APP_URL is set.
 */
export function adminDashboardUrl(path: string): string | null {
  const base = (
    process.env.ADMIN_DASHBOARD_URL || adminAppOrigins()[0]
  )?.replace(/\/+$/, '');
  return base ? `${base}${path}` : null;
}
