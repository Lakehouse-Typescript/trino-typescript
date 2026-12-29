import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager, MemoryConnector, QueryEngine, RemoteWorker, createTrinoWorkerServer, type Worker } from '../src/index.js';
import { StatisticsAccumulator } from '../src/execution/statistics-aggregations.js';

const session = { user: 'test', catalog: 'memory', schema: 'default', properties: {} };
const local = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
let queryId = 0;
async function query(sql: string, engine = local) {
  const plan = await engine.prepare(sql, session, new AbortController().signal, `variance-${queryId++}`);
  return Array.fromAsync(plan.rows);
}

function close(actual: unknown, expected: number) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual) &&
    Math.abs(actual - expected) <= 8 * Number.EPSILON * Math.abs(expected), `${actual} ≈ ${expected}`);
}

test('all variance and deviation aliases preserve small differences in either order', async () => {
  for (const pair of ['(1e16),(10000000000000002e0)', '(10000000000000002e0),(1e16)']) {
    assert.deepEqual(await query(`
      SELECT variance(x), var_samp(x), var_pop(x), stddev(x), stddev_samp(x), stddev_pop(x),
             var_pop(x) FILTER (WHERE false), var_samp(x) FILTER (WHERE x = 1e16)
      FROM (VALUES ${pair},(NULL)) t(x)
    `), [[2, 2, 1, Math.SQRT2, Math.SQRT2, 1, null, null]]);
  }
  assert.deepEqual(await query(`
    SELECT var_pop(x) OVER (), stddev_pop(x) OVER (ORDER BY id ROWS 1 PRECEDING)
    FROM (VALUES (1,1e16),(2,10000000000000002e0),(3,1e16),(4,10000000000000002e0)) t(id,x)
    ORDER BY id
  `), [[1, 0], [1, 1], [1, 1], [1, 1]]);
});

test('deviations retain range through partials, including subnormals and zero', () => {
  for (const x of [0, Number.MIN_VALUE, 1e-200, 1e-100, 1e100, 1e308, Number.MAX_VALUE]) {
    const state = new StatisticsAccumulator('stddev_pop', 'double');
    state.add(x);
    state.add(-x);
    close(state.result(), x);
    const restored = new StatisticsAccumulator('stddev_pop', 'double');
    restored.merge(state.serialize());
    close(restored.result(), x);
  }
  const wide = new StatisticsAccumulator('var_pop', 'double');
  wide.add(Number.MAX_VALUE);
  wide.add(-Number.MAX_VALUE);
  wide.add(-Number.MAX_VALUE);
  assert.equal(wide.result(), Infinity);
  close(wide.serialize().values[1], -Number.MAX_VALUE / 3);
  const pop = new StatisticsAccumulator('stddev_pop', 'double');
  const sample = new StatisticsAccumulator('stddev_samp', 'double');
  for (const sign of [-1, 1, 1, 1, 1, -1, -1, -1]) {
    const one = new StatisticsAccumulator('stddev_pop', 'double');
    one.add(sign * Number.MAX_VALUE);
    pop.merge(one.serialize());
    sample.merge(one.serialize());
  }
  assert.equal(pop.result(), Number.MAX_VALUE);
  assert.equal(sample.result(), Infinity);
  const real = new StatisticsAccumulator('stddev_samp', 'real');
  real.add(1);
  real.add(3);
  assert.equal(real.result(), Math.fround(Math.SQRT2));
  for (const x of [NaN, Infinity, -Infinity]) {
    const state = new StatisticsAccumulator('var_pop', 'double');
    state.add(x);
    state.add(1);
    assert.equal(state.result(), NaN);
  }
});

test('legacy mean and M2 slots remain readable in both directions', () => {
  const state = new StatisticsAccumulator('var_pop', 'double');
  state.add(1);
  state.add(3);
  const partial = state.serialize();
  assert.equal(partial.values.length, 8);
  const [count, mean, , m2] = partial.values;
  assert.deepEqual([count, mean, m2], [2n, 2, 2]);
  const legacy = { ...partial, values: [2n, 6, 0, 2, 0, 0, 0, 0] };
  for (const order of [[partial, legacy], [legacy, partial]]) {
    const combined = new StatisticsAccumulator('var_pop', 'double');
    for (const part of order) combined.merge(part);
    assert.equal(combined.result(), 5);
  }
  const zeros = new StatisticsAccumulator('stddev_pop', 'double');
  zeros.merge({ ...partial, values: [2n, 0, 0, 0, 0, 0, 0, 0] });
  assert.equal(zeros.result(), 0);
  zeros.add(3);
  close(zeros.result(), Math.SQRT2);
  assert.throws(() => zeros.merge({ ...partial, values: [1n, 0, 0, 0, 0, 0, 0, 2] }), /Invalid statistics state/);
});

test('HTTP worker splits agree for uneven groups, large offsets, extreme scales and DISTINCT', async () => {
  for (const size of [1, 2, 3, 4]) {
    const memory = new MemoryConnector(size);
    Object.assign(memory, { supportsRemoteExecution: true });
    const values = [1e16, 1e16 + 2, 1e16, 1e16 + 2];
    const rows = [values, values.toReversed()].flatMap((xs, group) =>
      xs.map((x, i) => ({ g: BigInt(group), x, large: i % 2 ? 1e308 : -1e308, small: i % 2 ? 1e-200 : -1e-200 })));
    memory.registerTable('default', 'points', rows, [
      { name: 'g', type: 'bigint', nullable: false },
      { name: 'x', type: 'double', nullable: false },
      { name: 'large', type: 'double', nullable: false },
      { name: 'small', type: 'double', nullable: false },
    ]);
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
          if (task.partialAggregation) tasks++;
          return remote.execute(task, signal);
        },
      };
      const results = await query(`
        SELECT var_pop(x), var_samp(x), stddev_pop(x), stddev_samp(x), variance(DISTINCT x),
               stddev_pop(large), stddev_pop(small)
        FROM points GROUP BY g
      `, new QueryEngine(catalogs, [worker]));
      assert.equal(tasks, Math.ceil(rows.length / size));
      assert.equal(results.length, 2);
      for (const row of results) {
        const expected = [1, 4 / 3, 1, Math.sqrt(4 / 3), 2, 1e308, 1e-200];
        expected.forEach((value, i) => close(row[i], value));
      }
    } finally {
      await server.close();
    }
  }
});
