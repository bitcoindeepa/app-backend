/** DI token for the Better Auth instance used by the admin dashboard. */
export const ADMIN_AUTH = Symbol('ADMIN_AUTH');

/** DI token for the Express handler that serves ADMIN_AUTH_BASE_PATH. */
export const ADMIN_AUTH_HANDLER = Symbol('ADMIN_AUTH_HANDLER');

/** Where the Better Auth handler is mounted (see app.setup.ts). */
export const ADMIN_AUTH_BASE_PATH = '/api/admin-auth';

export const ADMIN_ROLE = 'admin';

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
