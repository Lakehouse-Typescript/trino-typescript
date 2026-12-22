import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { RemoteWorker } from '../src/execution/worker.js';
import { QueryManager } from '../src/query-manager.js';
import { createTrinoWorkerServer } from '../src/worker-server.js';
import { parseKdbTree } from '../src/sql/kdb-tree.js';

test('KDB trees validate node structure and coordinates', () => {
  assert.equal(parseKdbTree('null'), null);
  assert.deepEqual(parseKdbTree('{"root":{"extent":{},"leafId":0}}'), {
    kind: 'kdbtree', root: { extent: { xmin: 0, ymin: 0, xmax: 0, ymax: 0 }, leafId: 0 },
  });
  for (const value of ['{}', '{"root":null}', '{"root":{"extent":{},"leafId":-1}}',
    '{"root":{"extent":{"xmin":2,"xmax":1},"leafId":0}}']) {
    assert.throws(() => parseKdbTree(value), /Invalid JSON string for KDB tree/);
  }
});

test('spatial partitioning preserves session settings across worker aggregation', async () => {
  const memory = new MemoryConnector(250);
  Object.assign(memory, { supportsRemoteExecution: true });
  memory.registerTable('default', 'points', Array.from({ length: 1400 }, (_, index) => ({
    x: BigInt(index % 47), y: BigInt(index % 31),
  })), [{ name: 'x', type: 'bigint', nullable: false }, { name: 'y', type: 'bigint', nullable: false }]);
  const catalogs = new CatalogManager().register('memory', memory);
  const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const remote = new QueryManager(new QueryEngine(catalogs, [new RemoteWorker('remote', 'http://127.0.0.1:' + address.port + '/')]));
    const local = new QueryManager(new QueryEngine(catalogs));
    const session = { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} };
    const sql = 'WITH SESSION max_hash_partition_count=4 SELECT spatial_partitioning(ST_Point(x,y)) AS tree FROM points';
    const expected = await local.submit(sql, session);
    const actual = await remote.submit(sql, session);
    assert.equal(expected.error, undefined, expected.error?.message);
    assert.equal(actual.error, undefined, actual.error?.message);
    assert.deepEqual(actual.data, expected.data);
    assert.match(String(actual.data[0]?.[0]), /"leafId":3/);
  } finally {
    await server.close();
  }
});
