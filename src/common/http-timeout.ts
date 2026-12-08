/**
 * Timeouts for outbound `fetch` calls (#99). Node's fetch only gives up after
 * its built-in 300 s header/body limits, so a stalled connection would hold
 * the request (or a cron tick, and every payout behind it) for five minutes.
 * Pass `signal: AbortSignal.timeout(...)` on every external call.
 */
export const DIDIT_TIMEOUT_MS = 10_000;
export const TELEGRAM_TIMEOUT_MS = 5_000;

/** The error `fetch` throws when its `AbortSignal.timeout()` fires. */
export function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}
