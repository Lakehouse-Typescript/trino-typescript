import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import type { SessionContext, TrinoValue } from '../src/types.js';

const session: SessionContext = { user: 'test', properties: {} };

async function execute(engine: QueryEngine, sql: string, context = session) {
  const query = await engine.prepare(sql, context, new AbortController().signal, 'catalog-test');
  const rows: (readonly TrinoValue[])[] = [];
  for await (const row of query.rows) rows.push(row);
  return { columns: query.columns, rows };
}

function createEngine() {
  return new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
}

test('current_groups returns the session identity groups', async () => {
  const engine = createEngine();
  const empty = await execute(engine, 'SELECT current_groups()');
  assert.deepEqual(empty.rows, [[{ kind: 'array', type: 'array(varchar)', values: [] }]]);
  const grouped = await execute(engine, 'SELECT current_groups()', { ...session, groups: ['analytics', 'finance', 'analytics'] });
  assert.deepEqual(grouped.rows, [[{ kind: 'array', type: 'array(varchar)', values: ['analytics', 'finance'] }]]);
});

test('SHOW FUNCTIONS matches the Trino 484 global catalog', async () => {
  const result = await execute(createEngine(), 'SHOW FUNCTIONS');
  assert.deepEqual(result.columns.map(({ name, type }) => [name, type]), [
    ['Function', 'varchar(30)'], ['Return Type', 'varchar(28)'], ['Argument Types', 'varchar(68)'],
    ['Function Type', 'varchar(9)'], ['Deterministic', 'boolean'], ['Description', 'varchar(205)'],
  ]);
  assert.equal(result.rows.length, 881);
  // Captured from the complete Trino 484 result, including duplicate table entries.
  assert.equal(createHash('sha256').update(JSON.stringify(result.rows)).digest('hex'),
    '91a467e3bcbcc88f78c7656afb550b61a1a1cbabfd333d5820fb45d227790e40');
});

test('SHOW FUNCTIONS filters after determining the result types', async () => {
  const engine = createEngine();
  const all = await execute(engine, 'SHOW FUNCTIONS');
  const filtered = await execute(engine, "SHOW FUNCTIONS LIKE 'abs'");
  assert.deepEqual(filtered.columns, all.columns);
  assert.equal(filtered.rows.length, 8);
  assert.deepEqual(filtered.rows[0], ['abs', 'bigint', 'bigint', 'scalar', true, 'Absolute value']);
  const empty = await execute(engine, "SHOW FUNCTIONS LIKE 'no_such_function'");
  assert.deepEqual(empty.columns, all.columns);
  assert.deepEqual(empty.rows, []);
});

test('SHOW FUNCTIONS FROM lists schema functions and handles missing schemas', async () => {
  const engine = createEngine();
  const builtin = await execute(engine, 'SHOW FUNCTIONS FROM system.builtin');
  assert.deepEqual(builtin.rows, [
    ['exclude_columns', 'unknown', 'unknown, unknown', 'table', false, ''],
    ['sequence', 'unknown', 'bigint, bigint, bigint', 'table', false, 'Sequence function to generate synthetic tables'],
  ]);
  assert.deepEqual(builtin.columns.map(({ type }) => type), [
    'varchar(15)', 'varchar(7)', 'varchar(22)', 'varchar(5)', 'boolean', 'varchar(46)',
  ]);
  const missing = await execute(engine, 'SHOW FUNCTIONS FROM missing.default');
  assert.deepEqual(missing.rows, []);
  assert.deepEqual(missing.columns.map(({ type }) => type), [
    'varchar', 'varchar', 'varchar', 'varchar', 'boolean', 'varchar',
  ]);
});

test('SHOW FUNCTIONS includes stored routines from the session path', async () => {
  const engine = createEngine();
  await execute(engine, "CREATE FUNCTION memory.default.doubleup(x bigint) RETURNS bigint COMMENT 'Doubles a value.' RETURN x * 2");
  await execute(engine, 'CREATE FUNCTION memory.default.increment(x bigint) RETURNS bigint RETURN x + 1');
  const scoped = await execute(engine, "SHOW FUNCTIONS FROM memory.default LIKE 'double%'");
  assert.deepEqual(scoped.rows, [['doubleup', 'bigint', 'bigint', 'scalar', true, 'Doubles a value.']]);
  assert.deepEqual(scoped.columns.map(({ type }) => type), [
    'varchar(9)', 'varchar(6)', 'varchar(6)', 'varchar(6)', 'boolean', 'varchar(16)',
  ]);
  assert.deepEqual((await execute(engine, "SHOW FUNCTIONS LIKE 'doubleup'")).rows, []);
  const path = { ...session, catalog: 'memory', path: 'default' };
  assert.deepEqual((await execute(engine, "SHOW FUNCTIONS LIKE 'doubleup'", path)).rows, scoped.rows);
  const repeated = await execute(engine, "SHOW FUNCTIONS LIKE 'sequence'", { ...session, path: 'system.builtin' });
  assert.equal(repeated.rows.filter((row) => row[3] === 'table').length, 3);
});
