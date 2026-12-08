import type { Knex } from 'knex';

/**
 * Admin RBAC: roles with read/write per dashboard feature, and a role per
 * admin. Seeds four system roles; every existing admin becomes Super Admin so
 * nobody loses access. A null role_id means signed in but no access.
 */
const ROLE_IDS = {
  superAdmin: '00000000-0000-4000-8000-000000000001',
  admin: '00000000-0000-4000-8000-000000000002',
  support: '00000000-0000-4000-8000-000000000003',
  bankReviewer: '00000000-0000-4000-8000-000000000004',
};

const ALL = [
  'dashboard',
  'member',
  'transaction',
  'bank_review',
  'settlement_review',
  'log',
  'iam',
  'mcp',
];

type Grant = [feature: string, write: boolean];

const SEED: {
  id: string;
  name: string;
  description: string;
  grants: Grant[];
}[] = [
  {
    id: ROLE_IDS.superAdmin,
    name: 'Super Admin',
    description: 'Full access, including admins and roles',
    grants: ALL.map((f) => [f, true]),
  },
  {
    id: ROLE_IDS.admin,
    name: 'Admin',
    description: 'Everything except managing admins and roles',
    grants: ALL.filter((f) => f !== 'iam').map((f) => [f, true]),
  },
  {
    id: ROLE_IDS.support,
    name: 'Support',
    description:
      'Read-only: dashboard, members, transactions, bank and settlement reviews',
    grants: [
      ['dashboard', false],
      ['member', false],
      ['transaction', false],
      ['bank_review', false],
      ['settlement_review', false],
    ],
  },
  {
    id: ROLE_IDS.bankReviewer,
    name: 'Bank Reviewer',
    description: 'Approves and rejects bank accounts',
    grants: [
      ['bank_review', true],
      ['member', false],
    ],
  },
];

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('admin_role', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    table.string('name', 100).notNullable();
    table.string('description', 500).notNullable().defaultTo('');
    table.boolean('is_system').notNullable().defaultTo(false);
    table.timestamps(true, true);
  });
  await knex.raw(
    'CREATE UNIQUE INDEX admin_role_name_lower ON admin_role (lower(name))',
  );

  await knex.schema.createTable('admin_role_permission', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    table
      .uuid('role_id')
      .notNullable()
      .references('id')
      .inTable('admin_role')
      .onDelete('CASCADE');
    table.string('feature', 50).notNullable();
    table.boolean('can_read').notNullable().defaultTo(true);
    table.boolean('can_write').notNullable().defaultTo(false);
    table.timestamps(true, true);
    table.unique(['role_id', 'feature']);
  });
  await knex.raw(`
    ALTER TABLE admin_role_permission
      ADD CONSTRAINT admin_role_permission_write_needs_read CHECK (NOT can_write OR can_read),
      ADD CONSTRAINT admin_role_permission_grants_something CHECK (can_read OR can_write)
  `);

  // Keeps updated_at current (20261211000000_updated_at_triggers). Our
  // tables, unlike Better Auth's admin_* ones, which set their own.
  for (const table of ['admin_role', 'admin_role_permission']) {
    await knex.raw(
      `CREATE TRIGGER ?? BEFORE UPDATE ON ?? FOR EACH ROW EXECUTE FUNCTION set_updated_at()`,
      [`${table}_set_updated_at`, table],
    );
  }

  await knex.schema.alterTable('admin_user', (table) => {
    table
      .uuid('role_id')
      .nullable()
      .references('id')
      .inTable('admin_role')
      .onDelete('SET NULL');
    table.index(['role_id']);
  });

  for (const role of SEED) {
    await knex('admin_role').insert({
      id: role.id,
      name: role.name,
      description: role.description,
      is_system: true,
    });
    await knex('admin_role_permission').insert(
      role.grants.map(([feature, write]) => ({
        role_id: role.id,
        feature,
        can_read: true,
        can_write: write,
      })),
    );
  }

  await knex('admin_user')
    .where({ role: 'admin' })
    .update({ role_id: ROLE_IDS.superAdmin });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('admin_user', (table) => {
    table.dropColumn('role_id');
  });
  await knex.schema.dropTableIfExists('admin_role_permission');
  await knex.schema.dropTableIfExists('admin_role');
}
