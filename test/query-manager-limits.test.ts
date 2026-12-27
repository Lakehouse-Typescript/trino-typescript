import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { QueryCapacityError, QueryManager } from '../src/query-manager.js';
import type { TrinoValue } from '../src/types.js';

const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };

function withRows(rows: AsyncIterable<readonly TrinoValue[]>): QueryEngine {
  const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
  const prepare = engine.prepare.bind(engine);
  engine.prepare = async (...args) => ({ ...await prepare(...args), rows });
  return engine;
}

test('protocol conversion releases the suspended row source and keeps the original error', async () => {
  let closed = 0;
  async function* rows(): AsyncGenerator<readonly TrinoValue[]> {
    try {
      yield [{ kind: 'map', type: 'map(varchar,bigint)', entries: [['x', 1n], ['x', 2n]] }];
    } finally {
      closed++;
      throw new Error('cleanup');
    }
  }
  const manager = new QueryManager(withRows(rows()));
  const page = await manager.submit('SELECT 1', session);
  assert.equal(page.state, 'FAILED');
  assert.match(page.error!.message, /same client protocol representation/);
  assert.equal(closed, 1);
  assert.equal(manager.cancel(page.queryId), false);
});

test('a retry during an active page read keeps the query running', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers<void>();
  async function* rows() {
    yield [1n];
    await gate.promise;
    yield [2n];
  }
  const manager = new QueryManager(withRows(rows()), 1, 100);
  const first = await manager.submit('SELECT 1', session);
  const pending = manager.fetchPage(first.queryId, 1);
  try {
    assert.strictEqual(await manager.fetchPage(first.queryId, 0), first);
    t.mock.timers.tick(101);
    assert.equal(manager.getState(first.queryId), 'RUNNING');
    gate.resolve();
    assert.deepEqual((await pending).data, [[2]]);
    t.mock.timers.tick(101);
    assert.equal(manager.getState(first.queryId), 'FAILED');
  } finally {
    gate.resolve();
    manager.cancel(first.queryId);
  }
});

test('query manager bounds active query retention', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [{ value: 1n }, { value: 2n }], [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const manager = new QueryManager(engine, 1, 60_000, 1, 60_000);

  const active = await manager.submit('SELECT value FROM items', session);
  assert.equal(active.state, 'RUNNING');
  await assert.rejects(manager.submit('SELECT 1', session), QueryCapacityError);

  assert.equal(manager.cancel(active.queryId), true);
  const next = await manager.submit('SELECT 2', session);
  assert.deepEqual(next.data, [[2]]);
  assert.equal(manager.getState(active.queryId), undefined);
});

test('a page retry keeps the last four consecutive pages available', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [1n, 2n, 3n, 4n, 5n].map((value) => ({ value })), [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const manager = new QueryManager(engine, 1);
  const first = await manager.submit('SELECT value FROM items ORDER BY value', session);
  const id = first.queryId;
  try {
    const second = await manager.fetchPage(id, 1);
    await manager.fetchPage(id, 2);
    await manager.fetchPage(id, 3);
    assert.strictEqual(await manager.fetchPage(id, 0), first);
    assert.deepEqual((await manager.fetchPage(id, 4)).data, [[5]]);
    await assert.rejects(manager.fetchPage(id, 0), /has no page 0/);
    assert.strictEqual(await manager.fetchPage(id, 1), second);
    assert.equal((await manager.fetchPage(id, 5)).state, 'FINISHED');
    await assert.rejects(manager.fetchPage(id, 1), /has no page 1/);
  } finally {
    manager.cancel(id);
  }
});
