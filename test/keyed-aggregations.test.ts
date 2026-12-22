import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { RemoteWorker, type Worker } from '../src/execution/worker.js';
import { QueryManager } from '../src/query-manager.js';
import { createTrinoWorkerServer } from '../src/worker-server.js';

test('keyed aggregates merge states and distinct arguments across workers', async () => {
  const memory = new MemoryConnector(7);
  Object.assign(memory, { supportsRemoteExecution: true });
  memory.registerTable('default', 'items',
    Array.from({ length: 60 }, (_, index) => {
      const id = index % 20;
      return { id: BigInt(id), label: `v${id}`, bucket: BigInt(id % 4) };
    }),
    [
      { name: 'id', type: 'bigint', nullable: false },
      { name: 'label', type: 'varchar', nullable: false },
      { name: 'bucket', type: 'bigint', nullable: false },
    ]);
  const catalogs = new CatalogManager().register('memory', memory);
  const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const remote = new RemoteWorker('remote', `http://127.0.0.1:${address.port}/`);
    let partialTasks = 0;
    const worker: Worker = {
      id: remote.id,
      execute(task, signal) {
        if (task.partialAggregation !== undefined) partialTasks++;
        return remote.execute(task, signal);
      },
    };
    const queries = new QueryManager(new QueryEngine(catalogs, [worker]));
    const page = await queries.submit(`
      SELECT min_by(DISTINCT label,id,3), max_by(DISTINCT label,id,3),
        min(DISTINCT id,3), max(DISTINCT id,3),
        map_agg(DISTINCT id,label), multimap_agg(DISTINCT bucket,label),
        map_union(MAP(ARRAY[id],ARRAY[label])), sum(DISTINCT id), count(DISTINCT id),
        variance(DISTINCT id), var_pop(DISTINCT id), corr(id,id), covar_samp(id,id), covar_samp(DISTINCT id,id),
        regr_slope(id,id), approx_percentile(DISTINCT id,ARRAY[0e0,0.5e0,1e0]),
        skewness(DISTINCT id), kurtosis(DISTINCT id), histogram(id),
        checksum(id), checksum(DISTINCT id), checksum(label),
        listagg(label, ',') WITHIN GROUP (ORDER BY id),
        listagg(DISTINCT label, '|') WITHIN GROUP (ORDER BY label),
        geometric_mean(DISTINCT id + 1),
        reduce_agg(id, BIGINT '0', (s,x) -> s+x, (s,t) -> s+t),
        reduce_agg(id, 0, (s,x) -> s+IF(x > 10,1,0), (s,t) -> s+t),
        numeric_histogram(5, CAST(bucket AS DOUBLE)),
        numeric_histogram(2, CAST(bucket AS REAL)),
        approx_most_frequent(3, mod(id,2), 10),
        approx_most_frequent(2, IF(id < 10, 'a', 'b'), 10)
      FROM items
    `, { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} });
    assert.equal(page.error, undefined, page.error?.message);
    assert.ok(partialTasks > 1);
    const [row] = page.data;
    assert.ok(row);
    assert.deepEqual(row.slice(0, 4), [
      ['v0', 'v1', 'v2'], ['v19', 'v18', 'v17'], [0, 1, 2], [19, 18, 17],
    ]);
    const expectedMap = Object.fromEntries(Array.from({ length: 20 }, (_, id) => [String(id), `v${id}`]));
    assert.deepEqual({ ...row[4] as object }, expectedMap);
    assert.deepEqual({ ...row[6] as object }, expectedMap);
    const multimaps = row[5] as Record<string, string[]>;
    for (let bucket = 0; bucket < 4; bucket++) {
      assert.deepEqual([...multimaps[String(bucket)]!].sort(),
        Array.from({ length: 5 }, (_, index) => `v${index * 4 + bucket}`).sort());
    }
    assert.deepEqual(row.slice(7, 16), [190, 20, 35, 33.25, 1, 33.81356, 35, 1, [0, 10, 19]]);
    assert.ok(Math.abs(Number(row[16])) < 1e-12);
    assert.ok(Math.abs(Number(row[17]) + 1.2) < 1e-12);
    assert.deepEqual({ ...row[18] as object },
      Object.fromEntries(Array.from({ length: 20 }, (_, id) => [String(id), 3])));
    assert.deepEqual(row.slice(19, 22), ['9prtCZqyR0I=', 'Ut75rYg7bWs=', 'JNfCChpMiGE=']);
    assert.equal(row[22], Array.from({ length: 20 }, (_, id) => `v${id},v${id},v${id}`).join(','));
    assert.equal(row[23], Array.from({ length: 20 }, (_, id) => `v${id}`).sort().join('|'));
    const expectedMean = Math.exp(Array.from({ length: 20 }, (_, id) => Math.log(id + 1)).reduce((a, b) => a + b, 0) / 20);
    assert.ok(Math.abs(Number(row[24]) - expectedMean) < 1e-12);
    assert.deepEqual(row.slice(25, 27), [570, 27]);
    assert.deepEqual({ ...row[27] as object }, { '0.0': 15, '1.0': 15, '2.0': 15, '3.0': 15 });
    const compacted = Object.entries(row[28] as Record<string, number>);
    assert.equal(compacted.length, 2);
    assert.equal(compacted.reduce((total, [, weight]) => total + weight, 0), 60);
    assert.deepEqual({ ...row[29] as object }, { '0': 30, '1': 30 });
    assert.deepEqual({ ...row[30] as object }, { a: 30, b: 30 });
    const ordered = await queries.submit(`
      SELECT multimap_agg(DISTINCT bucket,id ORDER BY id DESC),
        map_agg(bucket,id ORDER BY id DESC)
      FROM items
    `, { user: 'fixture', catalog: 'memory', schema: 'default', properties: {} });
    assert.equal(ordered.error, undefined, ordered.error?.message);
    const [multi, map] = ordered.data[0] as [Record<string, number[]>, Record<string, number>];
    for (let bucket = 0; bucket < 4; bucket++) {
      assert.deepEqual(multi[String(bucket)], Array.from({ length: 5 }, (_, index) => 16 + bucket - index * 4));
      assert.equal(map[String(bucket)], 16 + bucket);
    }
  } finally {
    await server.close();
  }
});
