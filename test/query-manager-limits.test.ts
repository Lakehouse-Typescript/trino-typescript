import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { QueryCapacityError, QueryManager } from '../src/query-manager.js';

test('query manager bounds active query retention', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [{ value: 1n }, { value: 2n }], [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const manager = new QueryManager(engine, 1, 60_000, 1, 60_000);
  const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };

  const active = await manager.submit('SELECT value FROM items', session);
  assert.equal(active.state, 'RUNNING');
  await assert.rejects(manager.submit('SELECT 1', session), QueryCapacityError);

  assert.equal(manager.cancel(active.queryId), true);
  const next = await manager.submit('SELECT 2', session);
  assert.deepEqual(next.data, [['2']]);
  assert.equal(manager.getState(active.queryId), undefined);
});
