import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HyperLogLog } from '../src/execution/hyperloglog.js';
import { parseProtocolJson, stringifyProtocolJson } from '../src/protocol/json.js';

test('HyperLogLog matches Trino estimates through sparse and dense states', () => {
  const integers = HyperLogLog.withError();
  const strings = HyperLogLog.withError();
  const expected = new Map([
    [100, [100n, 100n]],
    [250, [250n, 250n]],
    [256, [252n, 255n]],
    [1000, [1008n, 1019n]],
    [5000, [4941n, 4981n]],
    [10000, [10167n, 9984n]],
  ]);
  for (let value = 1; value <= 10000; value++) {
    integers.add(BigInt(value), 'integer');
    strings.add(String(value), 'varchar');
    const result = expected.get(value);
    if (result !== undefined) assert.deepEqual([integers.cardinality(), strings.cardinality()], result);
  }
});

test('HyperLogLog states merge across the worker protocol', () => {
  const all = HyperLogLog.withError();
  const left = HyperLogLog.withError();
  const right = HyperLogLog.withError();
  for (let value = 0; value < 5000; value++) {
    all.add(BigInt(value), 'bigint');
    (value % 2 === 0 ? left : right).add(BigInt(value), 'bigint');
  }
  const wire = stringifyProtocolJson(right.serialize());
  const restored = HyperLogLog.deserialize(parseProtocolJson<Uint8Array>(wire));
  left.merge(restored);
  assert.equal(left.cardinality(), all.cardinality());
  assert.throws(() => left.merge(HyperLogLog.withError(0.1)), /precisions must match/);
  assert.throws(() => HyperLogLog.withError(0.001), /standard error/);
});

test('distributed approx_distinct merges worker sketches', async () => {
  const { CatalogManager } = await import('../src/connectors/connector.js');
  const { MemoryConnector } = await import('../src/connectors/memory.js');
  const { QueryEngine } = await import('../src/execution/engine.js');
  const { RemoteWorker } = await import('../src/execution/worker.js');
  const { QueryManager } = await import('../src/query-manager.js');
  const { createTrinoWorkerServer } = await import('../src/worker-server.js');

  const memory = new MemoryConnector(400);
  Object.assign(memory, { supportsRemoteExecution: true });
  memory.registerTable('default', 'items',
    Array.from({ length: 5000 }, (_, index) => ({ id: BigInt(index + 1) })),
    [{ name: 'id', type: 'bigint', nullable: false }]);
  const sketches = Array.from({ length: 20 }, (_, group) => {
    const sketch = HyperLogLog.withBuckets(4096);
    for (let value = group + 1; value <= 5000; value += 20) sketch.addAirlift(BigInt(value), 'bigint');
    return { sketch: sketch.serializeTrino() };
  });
  memory.registerTable('default', 'sketches', sketches,
    [{ name: 'sketch', type: 'hyperloglog', nullable: false }]);
  const catalogs = new CatalogManager().register('memory', memory);
  const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const workers = [new RemoteWorker('remote', `http://127.0.0.1:${address.port}/`)];
    const queries = new QueryManager(new QueryEngine(catalogs, workers));
    const page = await queries.submit('SELECT approx_distinct(id) FROM items', {
      user: 'fixture', catalog: 'memory', schema: 'default', properties: {},
    });
    assert.equal(page.error, undefined, page.error?.message);
    assert.deepEqual(page.data, [[4941]]);
    const sets = await queries.submit(
      'SELECT cardinality(approx_set(id)), to_hex(xxhash64(CAST(approx_set(id) AS varbinary))) FROM items',
      { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} },
    );
    assert.equal(sets.error, undefined, sets.error?.message);
    assert.deepEqual(sets.data, [[4886, 'CC1D63B8A356A023']]);
    const merged = await queries.submit(
      'SELECT cardinality(merge(sketch)), to_hex(xxhash64(CAST(merge(sketch) AS varbinary))) FROM sketches',
      { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} },
    );
    assert.equal(merged.error, undefined, merged.error?.message);
    assert.deepEqual(merged.data, [[4886, 'CC1D63B8A356A023']]);
  } finally {
    await server.close();
  }
});
