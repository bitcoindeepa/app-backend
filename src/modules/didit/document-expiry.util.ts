const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date in YYYY-MM-DD form (2027-02-30 is not) */
export function isDateOnly(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE_ONLY.exec(value.trim());
  if (!match) return false;
  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

/**
 * When the member's ID document expires (YYYY-MM-DD), from a session decision
 * (the GET /v3/session/{id}/decision/ response or a webhook's `decision`).
 * V3 puts ID results in `id_verifications[]`, V2 in `id_verification`. Only
 * the documents Didit approved count (a session can keep one it refused,
 * e.g. an expired ID scanned before the valid one); when none says
 * `Approved` (a session a reviewer approved keeps its ID check's status),
 * all of them. With more than one, the earliest date: that is when Didit's
 * "Kyc Expired" will come. Null when the document has no readable date.
 */
export function documentExpiryFrom(decision: unknown): string | null {
  if (!decision || typeof decision !== 'object') return null;
  const d = decision as {
    id_verifications?: unknown;
    id_verification?: unknown;
  };
  const list: unknown[] = Array.isArray(d.id_verifications)
    ? (d.id_verifications as unknown[])
    : [];
  const documents = [...list, d.id_verification].filter(
    (v): v is { status?: unknown; expiration_date?: unknown } =>
      !!v && typeof v === 'object',
  );
  const approved = documents.filter((v) => v.status === 'Approved');
  const dates = (approved.length ? approved : documents)
    .map((v) => v.expiration_date)
    .filter(isDateOnly)
    .map((date) => date.trim())
    .sort();
  return dates[0] ?? null;
}

/**
 * A Postgres DATE as YYYY-MM-DD. node-pg turns DATE into a Date at local
 * midnight, so the local getters give the stored day in any server time zone.
 */
export function toDateOnly(
  value: Date | string | null | undefined,
): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}
