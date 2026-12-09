import {
  migrationNames,
  reportOutOfOrder,
  shouldRunMigrations,
} from './run-migrations';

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

describe('migration order on startup (#84)', () => {
  it("reads knex's list entries in any of its shapes", () => {
    expect(
      migrationNames([
        { name: '20261210000000_a.ts' },
        { file: '20261211000000_b.ts', directory: '/x' },
        '20261212000000_c.js',
      ]),
    ).toEqual([
      '20261210000000_a.ts',
      '20261211000000_b.ts',
      '20261212000000_c.js',
    ]);
  });

  it('reports pending migrations that sort before applied ones, and only those', () => {
    const log = jest.fn();
    expect(
      reportOutOfOrder(
        ['20261210000000_a.ts', '20261211000003_b.ts'],
        ['20261130120000_early.js', '20261212000000_late.js'],
        log,
      ),
    ).toEqual(['20261130120000_early.js']);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('20261130120000_early.js'),
    );

    log.mockClear();
    reportOutOfOrder(['20261210000000_a.ts'], ['20261212000000_late.js'], log);
    expect(log).not.toHaveBeenCalled();
  });
});
