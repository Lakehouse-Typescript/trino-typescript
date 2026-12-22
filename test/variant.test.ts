import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { RemoteWorker, type Worker } from '../src/execution/worker.js';
import { QueryManager } from '../src/query-manager.js';
import { createTrinoWorkerServer } from '../src/worker-server.js';

test('variant values and NaNs survive distributed grouping and aggregation', async () => {
  const memory = new MemoryConnector(13);
  Object.assign(memory, { supportsRemoteExecution: true });
  memory.registerTable('default', 'items', Array.from({ length: 120 }, (_, index) => ({
    id: BigInt(index),
  })), [{ name: 'id', type: 'bigint', nullable: false }]);
  const catalogs = new CatalogManager().register('memory', memory);
  const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const remote = new RemoteWorker('remote', `http://127.0.0.1:${address.port}/`);
    let tasks = 0;
    const worker: Worker = {
      id: remote.id,
      execute(task, signal) {
        tasks++;
        return remote.execute(task, signal);
      },
    };
    const distributed = new QueryManager(new QueryEngine(catalogs, [worker]));
    const local = new QueryManager(new QueryEngine(catalogs));
    const session = { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} };
    const value = `CASE WHEN mod(id, 4) IN (0, 3)
      THEN CAST(CAST('NaN' AS double) AS variant)
      ELSE CAST(mod(id, 4) AS variant) END`;
    const source = `SELECT ${value} AS v FROM items`;
    const queries = [
      `SELECT count(DISTINCT ${value}), cardinality(histogram(${value})) FROM items`,
      `SELECT count(DISTINCT v), cardinality(histogram(v)) FROM (${source}) t`,
      `SELECT count(*), sum(c) FROM (SELECT count(*) c FROM (${source}) t GROUP BY v) g`,
      `SELECT count(*) FROM (SELECT DISTINCT v FROM (${source}) t) d`,
    ];
    for (const sql of queries) {
      const expected = await local.submit(sql, session);
      const actual = await distributed.submit(sql, session);
      assert.equal(expected.error, undefined, expected.error?.message);
      assert.equal(actual.error, undefined, actual.error?.message);
      assert.deepEqual(actual.data, expected.data);
    }
    assert.ok(tasks > 0);
  } finally {
    await server.close();
  }
});
