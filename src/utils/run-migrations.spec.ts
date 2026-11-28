import { shouldRunMigrations } from './run-migrations';

describe('shouldRunMigrations', () => {
  it('runs on startup by default, in every environment', () => {
    expect(shouldRunMigrations(undefined)).toBe(true);
    expect(shouldRunMigrations('')).toBe(true);
    expect(shouldRunMigrations('true')).toBe(true);
  });

  it('can be switched off with RUN_MIGRATIONS_ON_STARTUP=false', () => {
    expect(shouldRunMigrations('false')).toBe(false);
    expect(shouldRunMigrations(' FALSE ')).toBe(false);
  });
});
