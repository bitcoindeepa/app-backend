import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { knex as createKnex, Knex } from 'knex';
import { migrationNames, reportOutOfOrder } from '../src/utils/run-migrations';

// #84 against a real knex + Postgres: a migration added with a name that
// sorts before an applied one is what migrate.list() reports as pending,
// and the startup check names it. Uses its own tracking table and folder.
describe('migration order on a real database (e2e)', () => {
  const table = 'knex_migrations_order_e2e';
  let db: Knex;
  let dir: string;

  const write = (name: string) =>
    fs.writeFileSync(
      path.join(dir, name),
      'exports.up = async () => {}; exports.down = async () => {};\n',
    );

  beforeAll(() => {
    db = createKnex({ client: 'pg', connection: process.env.DATABASE_URL });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-'));
  });
  afterAll(async () => {
    await db.schema.dropTableIfExists(table);
    await db.schema.dropTableIfExists(`${table}_lock`);
    await db.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('names a pending migration that sorts before an applied one', async () => {
    const options = {
      directory: dir,
      tableName: table,
      loadExtensions: ['.js'],
    };
    write('20261211000003_applied.js');
    await db.migrate.latest(options);

    write('20261130154512_stamped_by_migrate_make.js');
    write('20261211000004_in_order.js');
    const [completed, pending] = (await db.migrate.list(options)) as [
      unknown[],
      unknown[],
    ];
    const log = jest.fn();
    expect(
      reportOutOfOrder(migrationNames(completed), migrationNames(pending), log),
    ).toEqual(['20261130154512_stamped_by_migrate_make.js']);
    expect(log).toHaveBeenCalledTimes(1);
  });
});
