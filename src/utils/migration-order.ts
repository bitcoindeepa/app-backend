/**
 * Migration order (#84). knex runs every migration it hasn't recorded,
 * wherever its name sorts. A fresh database (CI, db:reset, a new
 * environment) applies them in name order, but an existing one applies a
 * newly added file after everything already there. So a new migration whose
 * name sorts before an applied one runs in a different order in production
 * than everywhere else, and can build a different schema or fail on one.
 *
 * Rule: a new migration's name sorts after every existing one.
 * `npx knex migrate:make` stamps the current time, which keeps to the rule
 * once the calendar is past the newest file; until then, name it after the
 * newest (see nextMigrationPrefix).
 */

/** `YYYYMMDDhhmmss_snake_name.ts` (or .js when compiled) */
export const MIGRATION_FILE = /^(\d{14})_[a-z0-9_]+\.(ts|js)$/;

/** The name without its extension: .ts sources and compiled .js sort the same */
export const migrationStem = (name: string): string =>
  name.replace(/\.(ts|js)$/, '');

/** Names that don't follow MIGRATION_FILE */
export function malformedMigrations(names: string[]): string[] {
  return names.filter((name) => !MIGRATION_FILE.test(name));
}

/** Timestamps used by more than one migration (their order is then by name) */
export function duplicateTimestamps(names: string[]): string[] {
  const seen = new Map<string, number>();
  for (const name of names) {
    const ts = name.slice(0, 14);
    seen.set(ts, (seen.get(ts) ?? 0) + 1);
  }
  return [...seen].filter(([, count]) => count > 1).map(([ts]) => ts);
}

/** The newest name, or null for none */
export function newestMigration(names: string[]): string | null {
  return names.length ? names.map(migrationStem).sort().reverse()[0] : null;
}

/**
 * Of `added`, the ones that don't sort after every name in `existing`:
 * they'd run before migrations a database may already have applied.
 */
export function outOfOrder(added: string[], existing: string[]): string[] {
  const newest = newestMigration(existing);
  if (!newest) return [];
  return added.filter((name) => migrationStem(name) <= newest);
}

/**
 * The timestamp prefix for a new migration: now (UTC, like migrate:make),
 * or one second after the newest existing one if that is later.
 */
export function nextMigrationPrefix(
  existing: string[],
  now: Date = new Date(),
): string {
  const stamp = (d: Date) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const newest = newestMigration(existing)?.slice(0, 14);
  if (!newest || stamp(now) > newest) return stamp(now);
  const [y, mo, d, h, mi, s] = [0, 4, 6, 8, 10, 12].map((at, i) =>
    Number(newest.slice(at, i === 0 ? 4 : at + 2)),
  );
  return stamp(new Date(Date.UTC(y, mo - 1, d, h, mi, s + 1)));
}

/**
 * The migration order check (CI, `migrations:check-order`) as a pure
 * function. `production` is what `main` has: those migrations already ran in
 * production and can't be renamed, so a hotfix migration from `main` that a
 * back-merge brings into `dev` is only a warning (dev databases run it after
 * dev's own newer ones), not a failure nobody could fix.
 */
export function checkMigrationOrder({
  base,
  baseNames,
  headNames,
  production = [],
}: {
  base: string;
  baseNames: string[];
  headNames: string[];
  production?: string[];
}): { problems: string[]; warnings: string[]; added: string[] } {
  const inProduction = new Set(production.map(migrationStem));
  const applied = (name: string) => inProduction.has(migrationStem(name));
  const added = headNames.filter((n) => !baseNames.includes(n));
  const removed = baseNames.filter((n) => !headNames.includes(n));
  const problems: string[] = [];
  const warnings: string[] = [];

  for (const name of malformedMigrations(added.filter((n) => !applied(n)))) {
    problems.push(`${name}: name must be YYYYMMDDhhmmss_snake_case.ts`);
  }
  for (const ts of duplicateTimestamps(headNames)) {
    const sharing = headNames.filter((n) => n.startsWith(ts));
    const message = `timestamp ${ts} is used by more than one migration (${sharing.join(', ')})`;
    if (sharing.some(applied)) {
      warnings.push(
        `${message}: one is already applied in production, so neither is renamed`,
      );
    } else {
      problems.push(message);
    }
  }
  const late = outOfOrder(added, baseNames);
  const prefix = nextMigrationPrefix([...headNames, ...production]);
  for (const name of late) {
    const why = `${name} sorts before ${newestMigration(baseNames)}.ts on ${base}`;
    if (applied(name)) {
      warnings.push(
        `${why}: it is already applied in production (it is on main), so it keeps its name. ` +
          `Databases that have ${base}'s newer migrations run it after them.`,
      );
    } else {
      problems.push(
        `${why}: a database that already applied that one would run this after it. ` +
          `Rename it to start with ${prefix} (or later).`,
      );
    }
  }
  for (const name of removed) {
    problems.push(
      `${name} exists on ${base} but not here: never rename or delete a migration that may be applied`,
    );
  }
  return { problems, warnings, added };
}
