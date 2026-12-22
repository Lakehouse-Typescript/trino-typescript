import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SetDigest } from '../src/execution/set-digest.js';

test('SetDigest retains signed hashes, counts, and Trino wire format', () => {
  const left = new SetDigest();
  const right = new SetDigest();
  for (const value of [1n, 1n, 2n]) left.add(value, 'bigint');
  for (const value of [2n, 3n]) right.add(value, 'bigint');
  const restored = SetDigest.deserialize(left.serialize());
  restored.merge(SetDigest.deserialize(right.serialize()));
  assert.equal(restored.cardinality(), 3n);
  assert.equal(restored.intersection(right), 2n);
  assert.deepEqual(restored.hashCounts().find(([hash]) => hash === 19144387141682250n), [19144387141682250n, 2]);
  assert.deepEqual(restored.hashCounts().find(([hash]) => hash === -2447670524089286488n), [-2447670524089286488n, 2]);
  assert.equal(restored.jaccard(right), 0.5);
  assert.throws(() => SetDigest.deserialize(Uint8Array.of(0)), /Unexpected version/);
});

test('distributed SetDigest aggregation and merging preserve Trino sketches', async () => {
  const { CatalogManager } = await import('../src/connectors/connector.js');
  const { MemoryConnector } = await import('../src/connectors/memory.js');
  const { QueryEngine } = await import('../src/execution/engine.js');
  const { RemoteWorker } = await import('../src/execution/worker.js');
  const { QueryManager } = await import('../src/query-manager.js');
  const { createTrinoWorkerServer } = await import('../src/worker-server.js');

  const memory = new MemoryConnector(400);
  Object.assign(memory, { supportsRemoteExecution: true });
  memory.registerTable('default', 'items',
    Array.from({ length: 10000 }, (_, index) => ({ id: BigInt(index + 1) })),
    [{ name: 'id', type: 'bigint', nullable: false }]);
  const sketches = Array.from({ length: 20 }, (_, group) => {
    const sketch = new SetDigest();
    for (let value = group + 1; value <= 10000; value += 20) sketch.add(BigInt(value), 'bigint');
    return { sketch: sketch.serialize() };
  });
  memory.registerTable('default', 'sketches', sketches,
    [{ name: 'sketch', type: 'setdigest', nullable: false }]);
  const catalogs = new CatalogManager().register('memory', memory);
  const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const workers = [new RemoteWorker('remote', `http://127.0.0.1:${address.port}/`)];
    const queries = new QueryManager(new QueryEngine(catalogs, workers));
    for (const sql of [
      'SELECT cardinality(make_set_digest(id)), to_hex(xxhash64(CAST(make_set_digest(id) AS varbinary))) FROM items',
      'SELECT cardinality(merge_set_digest(sketch)), to_hex(xxhash64(CAST(merge_set_digest(sketch) AS varbinary))) FROM sketches',
    ]) {
      const page = await queries.submit(sql, { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} });
      assert.equal(page.error, undefined, page.error?.message);
      assert.deepEqual(page.data, [[9751, '741E07D7913FED6E']]);
    }
  } finally {
    await server.close();
  }
});
