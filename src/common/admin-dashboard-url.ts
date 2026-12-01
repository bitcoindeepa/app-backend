import { adminAppOrigins } from '../modules/admin/auth/admin-auth.constants';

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
