import * as fs from 'fs';
import * as path from 'path';
import {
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

  it("keeps this repo's migrations well-formed and their timestamps unique", () => {
    const names = fs
      .readdirSync(path.join(__dirname, '..', 'migrations'))
      .filter((f) => f.endsWith('.ts'));
    expect(names.length).toBeGreaterThan(0);
    expect(malformedMigrations(names)).toEqual([]);
    expect(duplicateTimestamps(names)).toEqual([]);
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
