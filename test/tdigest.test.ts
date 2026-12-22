import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TDigest } from '../src/execution/tdigest.js';
import { parseProtocolJson, stringifyProtocolJson } from '../src/protocol/json.js';

test('T-Digest matches the Trino wire format and merges serialized states', () => {
  const first = new TDigest();
  const second = new TDigest();
  first.add(1);
  first.add(2);
  second.add(3);
  const bytes = first.serializeTrino();
  const wire = stringifyProtocolJson(second.serializeTrino());
  const restored = TDigest.deserializeTrino(bytes);
  restored.mergeWith(TDigest.deserializeTrino(parseProtocolJson<Uint8Array>(wire)));
  const expected = 'AAAAAAAAAPA/AAAAAAAACEAAAAAAAABZQAAAAAAAAAhAAwAAAAAAAAAAAPA/AAAAAAAAAEAAAAAAAAAIQAAAAAAAAPA/AAAAAAAA8D8AAAAAAADwPw==';
  assert.equal(Buffer.from(restored.serializeTrino()).toString('base64'), expected);
  assert.deepEqual(restored.valuesAt([0, 0.5, 1]), [1, 2, 3]);
  assert.throws(() => TDigest.deserializeTrino(Uint8Array.of(0)), /Invalid T-Digest/);
});

test('distributed T-Digest aggregation and merging use worker states', async () => {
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
    const sketch = new TDigest();
    for (let value = group + 1; value <= 5000; value += 20) sketch.add(value);
    return { sketch: sketch.serializeTrino() };
  });
  memory.registerTable('default', 'sketches', sketches,
    [{ name: 'sketch', type: 'tdigest', nullable: false }]);
  const catalogs = new CatalogManager().register('memory', memory);
  const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const workers = [new RemoteWorker('remote', `http://127.0.0.1:${address.port}/`)];
    const queries = new QueryManager(new QueryEngine(catalogs, workers));
    for (const sql of [
      'SELECT values_at_quantiles(tdigest_agg(id), ARRAY[0e0, 0.5e0, 1e0]) FROM items',
      'SELECT values_at_quantiles(merge(sketch), ARRAY[0e0, 0.5e0, 1e0]) FROM sketches',
    ]) {
      const page = await queries.submit(sql, { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} });
      assert.equal(page.error, undefined, page.error?.message);
      const values = page.data[0]?.[0];
      assert.ok(Array.isArray(values));
      assert.equal(values[0], 1);
      assert.equal(values[2], 5000);
      assert.ok(typeof values[1] === 'number' && Math.abs(values[1] - 2500.5) < 10);
    }
  } finally {
    await server.close();
  }
});
