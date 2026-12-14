import * as fs from 'fs';
import * as path from 'path';
import {
  checkMigrationOrder,
  duplicateTimestamps,
  malformedMigrations,
  MIGRATION_FILE,
  nextMigrationPrefix,
  outOfOrder,
} from './migration-order';

describe('migration order (#84)', () => {
  const existing = [
    '20261210000000_a.ts',
    '20261211000003_add_subscription_end_tracking.ts',
  ];

  // Shared timestamps are the CI check's job: it lets one through when a
  // back-merge brings an applied hotfix migration (see checkMigrationOrder)
  it("keeps this repo's migrations well-formed", () => {
    const names = fs
      .readdirSync(path.join(__dirname, '..', 'migrations'))
      .filter((f) => f.endsWith('.ts'));
    expect(names.length).toBeGreaterThan(0);
    expect(malformedMigrations(names)).toEqual([]);
  });

  it('flags malformed names and shared timestamps', () => {
    expect(
      malformedMigrations([
        '20261212000000_ok_name.ts',
        '2026121200_short.ts',
        '20261212000000_Bad-Name.ts',
      ]),
    ).toEqual(['2026121200_short.ts', '20261212000000_Bad-Name.ts']);
    expect(MIGRATION_FILE.test('20261212000000_compiled.js')).toBe(true);
    expect(
      duplicateTimestamps(['20261212000000_a.ts', '20261212000000_b.ts']),
    ).toEqual(['20261212000000']);
  });

  it('flags added migrations that sort before an existing one', () => {
    expect(
      outOfOrder(
        ['20261130154512_stamped_by_migrate_make.ts', '20261211000004_next.ts'],
        existing,
      ),
    ).toEqual(['20261130154512_stamped_by_migrate_make.ts']);
    // .ts and compiled .js names compare by their stem
    expect(
      outOfOrder(['20261211000003_add_subscription_end_tracking.js'], existing),
    ).toHaveLength(1);
    expect(outOfOrder(['20261130000000_x.ts'], [])).toEqual([]);
  });

  describe('checkMigrationOrder', () => {
    // The suggested name is now, or newest + 1 s when that is later: pin the
    // clock before the fixtures' dates, so the test doesn't change with the day
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z') });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    const dev = [
      '20261211000003_add_subscription_end_tracking.ts',
      '20261211000004_add_transaction_refunded_at.ts',
    ];

    it('fails a new migration that sorts before the base, and suggests a name', () => {
      const { problems, warnings } = checkMigrationOrder({
        base: 'dev',
        baseNames: dev,
        headNames: [...dev, '20261211000002_late.ts'],
        production: dev.slice(0, 1),
      });
      expect(warnings).toEqual([]);
      expect(problems).toEqual([
        expect.stringContaining('Rename it to start with 20261211000005'),
      ]);
    });

    it("only warns for hotfix migrations main brings into dev (they can't be renamed)", () => {
      const main = [
        '20261211000003_add_subscription_end_tracking.ts',
        '20261211000004_hotfix.ts',
        '20261211000001_older_hotfix.ts',
      ];
      const { problems, warnings } = checkMigrationOrder({
        base: 'dev',
        baseNames: dev,
        headNames: [
          ...dev,
          '20261211000004_hotfix.ts',
          '20261211000001_older_hotfix.ts',
        ],
        production: main,
      });
      expect(problems).toEqual([]);
      expect(warnings).toEqual([
        expect.stringContaining(
          'timestamp 20261211000004 is used by more than one',
        ),
        expect.stringContaining('20261211000001_older_hotfix.ts sorts before'),
      ]);
    });

    it('fails a push to main merged out of order (production is the commit before the push)', () => {
      const before = [
        '20261211000003_add_subscription_end_tracking.ts',
        '20261211000004_hotfix.ts',
      ];
      const { problems, warnings } = checkMigrationOrder({
        base: 'main',
        baseNames: before,
        headNames: [...before, '20261211000002_merged_late.ts'],
        production: before,
      });
      expect(warnings).toEqual([]);
      expect(problems).toEqual([
        expect.stringContaining('20261211000002_merged_late.ts sorts before'),
      ]);
    });

    it('still fails a removed migration and shared timestamps not in production', () => {
      const { problems } = checkMigrationOrder({
        base: 'dev',
        baseNames: dev,
        headNames: [dev[0], '20261211000005_a.ts', '20261211000005_b.ts'],
        production: [],
      });
      expect(problems).toEqual([
        expect.stringContaining('timestamp 20261211000005'),
        expect.stringContaining(`${dev[1]} exists on dev but not here`),
      ]);
    });
  });

  describe('nextMigrationPrefix', () => {
    it('uses the current time once the calendar is past the newest file', () => {
      expect(
        nextMigrationPrefix(existing, new Date('2026-12-20T08:15:30Z')),
      ).toBe('20261220081530');
    });

    it('uses the newest timestamp + 1 s while that is in the future', () => {
      expect(
        nextMigrationPrefix(existing, new Date('2026-11-30T12:00:00Z')),
      ).toBe('20261211000004');
      expect(
        nextMigrationPrefix(
          ['20261231235959_new_year.ts'],
          new Date('2026-11-30T12:00:00Z'),
        ),
      ).toBe('20270101000000');
    });
  });
});
