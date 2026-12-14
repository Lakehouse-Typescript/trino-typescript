import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import type { SessionContext } from '../src/types.js';

const queryStartTime = Date.parse('2024-01-02T03:04:05.678Z');
let nextQueryId = 0;

function session(user: string): SessionContext {
  return { user, catalog: 'memory', schema: 'default', properties: {} };
}

function createTable(connector: MemoryConnector): void {
  connector.registerTable('default', 'items', [{ id: 1n }], [
    { name: 'id', type: 'bigint', nullable: false },
  ]);
}

async function prepare(engine: QueryEngine, sql: string, context: SessionContext) {
  return engine.prepare(sql, context, new AbortController().signal, `access-${nextQueryId++}`, queryStartTime);
}

test('enforced access control protects table drops and function creation', async () => {
  const connector = new MemoryConnector(1024, { enforcePrivileges: true, privilegeAdmins: ['admin'] });
  createTable(connector);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));

  await assert.rejects(prepare(engine, 'DROP TABLE items', session('writer')), /cannot drop TABLE/i);
  assert.ok(await connector.getTable('default', 'items'));
  await assert.rejects(
    prepare(engine, 'CREATE FUNCTION memory.default.abs(x bigint) RETURNS bigint RETURN x', session('writer')),
    /cannot create FUNCTION/i,
  );

  await prepare(engine, 'DROP TABLE items', session('admin'));
  assert.equal(await connector.getTable('default', 'items'), undefined);
});

test('UPDATE requires SELECT when it scans rows internally', async () => {
  const connector = new MemoryConnector(1024, { enforcePrivileges: true, privilegeAdmins: ['admin'] });
  createTable(connector);
  const object = { kind: 'TABLE', schema: 'default', table: 'items' } as const;
  connector.grantPrivileges(object, ['UPDATE'], [{ kind: 'USER', name: 'writer' }], { kind: 'USER', name: 'admin' }, false);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));

  await assert.rejects(prepare(engine, 'UPDATE items SET id = id + 1', session('writer')), /cannot select/i);
  connector.grantPrivileges(object, ['SELECT'], [{ kind: 'USER', name: 'writer' }], { kind: 'USER', name: 'admin' }, false);
  const prepared = await prepare(engine, 'UPDATE items SET id = id + 1', session('writer'));
  for await (const _row of prepared.rows) {}
  const select = await prepare(engine, 'SELECT id FROM items', session('writer'));
  const rows = [];
  for await (const row of select.rows) rows.push(row);
  assert.deepEqual(rows, [[2n]]);
});
