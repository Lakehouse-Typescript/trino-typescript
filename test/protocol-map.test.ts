import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { QueryManager } from '../src/query-manager.js';

test('client protocol encodes MAP values as JSON objects', async () => {
  const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
  const queries = new QueryManager(engine);
  const page = await queries.submit(
    "SELECT MAP(ARRAY['first', 'second'], ARRAY[1, 2])",
    { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} },
  );

  assert.deepEqual(JSON.parse(JSON.stringify(page.data)), [[{ first: '1', second: '2' }]]);
});
