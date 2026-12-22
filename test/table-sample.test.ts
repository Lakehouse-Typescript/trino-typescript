import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { QueryManager } from '../src/query-manager.js';

function createSampleQuery() {
  const connector = new MemoryConnector(2);
  connector.registerTable('default', 'items', Array.from({ length: 6 }, (_, index) => ({ id: BigInt(index + 1) })), [
    { name: 'id', type: 'bigint', nullable: false },
  ]);
  const manager = new QueryManager(new QueryEngine(new CatalogManager().register('memory', connector)), 2);
  const query = async (sql: string) => {
    let page = await manager.submit(sql, { user: 'test', catalog: 'memory', schema: 'default', properties: {} });
    const rows = [...page.data];
    while (page.nextPage !== undefined) {
      page = await manager.fetchPage(page.queryId, page.nextPage);
      rows.push(...page.data);
    }
    assert.equal(page.error, undefined, page.error?.message);
    return rows;
  };
  return { connector, query };
}

test('system sampling selects complete connector splits', async (t) => {
  const { connector, query } = createSampleQuery();
  const reads = t.mock.method(connector, 'readSplit');
  const random = [0.1, 0.9, 0.2];
  let index = 0;
  t.mock.method(Math, 'random', () => random[index++] ?? 0.9);
  assert.deepEqual(await query('SELECT id FROM items TABLESAMPLE SYSTEM (50) ORDER BY id'), [[1], [2], [5], [6]]);
  assert.equal(reads.mock.callCount(), 2);
});

test('bernoulli sampling selects individual rows and handles boundary percentages', async (t) => {
  const { connector, query } = createSampleQuery();
  const reads = t.mock.method(connector, 'readSplit');
  let index = 0;
  const random = t.mock.method(Math, 'random', () => index++ % 2 === 0 ? 0.25 : 0.75);
  assert.deepEqual(await query('SELECT id FROM items TABLESAMPLE BERNOULLI (0)'), []);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await query('SELECT id FROM items TABLESAMPLE BERNOULLI (100)')).length, 6);
  assert.equal(random.mock.callCount(), 0);
  const rows = await query('SELECT id FROM items TABLESAMPLE BERNOULLI (50)');
  assert.equal(rows.length, 3);
  assert.equal(random.mock.callCount(), 6);
});
