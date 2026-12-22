import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QuantileDigest, longToQuantile, quantileToLong } from '../src/execution/quantile-digest.js';
import { parseProtocolJson, stringifyProtocolJson } from '../src/protocol/json.js';

test('Q-Digest matches Trino serialization and quantiles', () => {
  const digest = new QuantileDigest();
  for (const value of [1n, 2n, 3n]) digest.add(value, 1);
  const bytes = digest.serialize();
  assert.equal(Buffer.from(bytes).toString('base64'),
    'AHsUrkfheoQ/AAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAwAAAAAAAAAFAAAAAAAAAAAAAPA/AQAAAAAAAIAAAAAAAAAA8D8CAAAAAAAAgAAAAAAAAADwPwMAAAAAAACAAwAAAAAAAAAAAgAAAAAAAIAHAAAAAAAAAAABAAAAAAAAgA==');
  const restored = QuantileDigest.deserialize(parseProtocolJson<Uint8Array>(stringifyProtocolJson(bytes)));
  assert.deepEqual([0, 0.5, 1].map((q) => restored.valueAt(q)), [1n, 2n, 3n]);
  assert.equal(restored.quantileAt(2n), 1 / 3);
  assert.equal(restored.quantileAt(4n), null);
  assert.throws(() => restored.valueAt(NaN));
  assert.throws(() => QuantileDigest.deserialize(Uint8Array.of(0)));
});

test('sortable floating-point values preserve ordering and signed zero', () => {
  for (const type of ['real', 'double'] as const) {
    const values = [-Infinity, -10, -0, 0, 10, Infinity, NaN];
    const encoded = values.map((value) => quantileToLong(value, type));
    for (let index = 1; index < encoded.length; index++) assert.ok(encoded[index]! > encoded[index - 1]!);
    const decoded = encoded.map((value) => longToQuantile(value, type));
    for (let index = 0; index < values.length; index++) assert.ok(Object.is(decoded[index], values[index]));
  }
});

test('Q-Digest merges serialized trees across workers, including ordered inputs', async () => {
  const { CatalogManager } = await import('../src/connectors/connector.js');
  const { MemoryConnector } = await import('../src/connectors/memory.js');
  const { QueryEngine } = await import('../src/execution/engine.js');
  const { RemoteWorker } = await import('../src/execution/worker.js');
  const { QueryManager } = await import('../src/query-manager.js');
  const { createTrinoWorkerServer } = await import('../src/worker-server.js');

  const memory = new MemoryConnector(100);
  Object.assign(memory, { supportsRemoteExecution: true });
  memory.registerTable('default', 'items', Array.from({ length: 2000 }, (_, index) => ({ id: BigInt(index + 1) })),
    [{ name: 'id', type: 'bigint', nullable: false }]);
  const catalogs = new CatalogManager().register('memory', memory);
  const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const workers = [new RemoteWorker('remote', `http://127.0.0.1:${address.port}/`)];
    const queries = new QueryManager(new QueryEngine(catalogs, workers));
    for (const sql of [
      'SELECT values_at_quantiles(qdigest_agg(id), ARRAY[0e0, 0.5e0, 1e0]) FROM items',
      'SELECT values_at_quantiles(qdigest_agg(id ORDER BY id DESC), ARRAY[0e0, 0.5e0, 1e0]) FROM items',
      'SELECT values_at_quantiles(merge(q ORDER BY g), ARRAY[0e0, 0.5e0, 1e0]) FROM (SELECT mod(id, 5) g, qdigest_agg(id) q FROM items GROUP BY 1)',
    ]) {
      const page = await queries.submit(sql, { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} });
      assert.equal(page.error, undefined, page.error?.message);
      const values = page.data[0]?.[0];
      assert.ok(Array.isArray(values));
      assert.equal(values[0], 1);
      assert.equal(values[2], 2000);
      assert.ok(typeof values[1] === 'number' && Math.abs(values[1] - 1000) < 30);
    }
  } finally {
    await server.close();
  }
});
