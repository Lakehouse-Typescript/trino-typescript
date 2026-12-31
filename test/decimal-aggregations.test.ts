import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager, MemoryConnector, QueryEngine, QueryManager, RemoteWorker,
  createTrinoWorkerServer, type Worker } from '../src/index.js';
import { TrinoSqlError } from '../src/sql/errors.js';
import { decimalFromString } from '../src/sql/decimal.js';

const maximum = '9'.repeat(36) + '.99';
const previous = '9'.repeat(36) + '.98';
const third = '3'.repeat(36) + '.33';
const session = { user: 'test', catalog: 'memory', schema: 'default', properties: {} };
const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
let nextQueryId = 0;

async function query(sql: string) {
  const prepared = await engine.prepare(sql, session, new AbortController().signal, `decimal-${nextQueryId++}`);
  return { types: prepared.columns.map(({ type }) => type), rows: await Array.fromAsync(prepared.rows) };
}

test('decimal averages round both signs at the declared scale after wide addition', async () => {
  const result = await query(`
    SELECT avg(x), avg(-x), avg(DISTINCT x), avg(x) FILTER (WHERE false),
           avg(CAST(1.25 AS DECIMAL(5,2))), sum(CAST(1.25 AS DECIMAL(5,2)))
    FROM (VALUES (DECIMAL '${maximum}'), (DECIMAL '${previous}'), (NULL)) t(x)
  `);
  assert.deepEqual(result.types, ['decimal(38,2)', 'decimal(38,2)', 'decimal(38,2)', 'decimal(38,2)',
    'decimal(5,2)', 'decimal(38,2)']);
  assert.deepEqual(result.rows, [[decimalFromString(maximum), decimalFromString('-' + maximum),
    decimalFromString(maximum), null, decimalFromString('1.25', 5, 2), decimalFromString('3.75', 38, 2)]]);
});

test('decimal sums check the final result after offsets, including empty input and genuine overflow', async () => {
  for (const values of [[maximum, previous, '-' + previous], ['-' + previous, previous, maximum]]) {
    const rows = values.map((value) => `(DECIMAL '${value}')`).join(', ');
    const result = await query(`SELECT sum(x), avg(x), sum(-x), avg(-x) FROM (VALUES ${rows}) t(x)`);
    assert.deepEqual(result.rows, [[maximum, third, '-' + maximum, '-' + third].map((x) => decimalFromString(x))]);
  }
  assert.deepEqual((await query('SELECT sum(x), avg(x) FROM (VALUES CAST(NULL AS DECIMAL(38,2))) t(x)')).rows,
    [[null, null]]);
  for (const sign of ['', '-']) {
    await assert.rejects(query(`SELECT sum(${sign}x) FROM (VALUES DECIMAL '${maximum}', DECIMAL '0.01') t(x)`),
      (error) => error instanceof TrinoSqlError && error.errorName === 'NUMERIC_VALUE_OUT_OF_RANGE');
  }
});

test('running, bounded and whole-partition windows use exact decimal totals', async () => {
  const { rows } = await query(`
    SELECT avg(x) OVER (ORDER BY id), avg(x) OVER (ORDER BY id ROWS 1 PRECEDING), sum(x) OVER ()
    FROM (VALUES (1, DECIMAL '${maximum}'), (2, DECIMAL '${previous}'), (3, DECIMAL '-${previous}')) t(id, x)
    ORDER BY id
  `);
  const max = decimalFromString(maximum);
  assert.deepEqual(rows, [[max, max, max], [max, max, max], [decimalFromString(third), decimalFromString('0', 38, 2), max]]);
});

test('decimal frame exclusions subtract wide prefixes before rounding or checking overflow', async () => {
  const source = `FROM (VALUES (1, DECIMAL '${maximum}'), (2, DECIMAL '${previous}'),
                               (3, DECIMAL '-${previous}'), (4, NULL)) t(id, x)`;
  const { rows } = await query(`
    SELECT sum(x) OVER w, avg(x) OVER w, avg(-x) OVER w
    ${source}
    WINDOW w AS (ORDER BY id GROUPS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE CURRENT ROW)
    ORDER BY id
  `);
  const decimal = (x: string) => decimalFromString(x, 38, 2);
  assert.deepEqual(rows, [
    [decimal(previous), decimal(previous), decimal('-' + previous)],
    [decimal('0.01'), decimal('0.01'), decimal('-0.01')],
    [decimal(previous), decimal(previous), decimal('-' + previous)],
    [decimal('-' + previous), decimal('-' + previous), decimal(previous)],
  ]);
  await assert.rejects(query(`SELECT sum(x) OVER (ORDER BY id GROUPS 1 PRECEDING) ${source}`),
    (error) => error instanceof TrinoSqlError && error.errorName === 'NUMERIC_VALUE_OUT_OF_RANGE');
});

test('remote decimal partials carry wide totals and non-null counts across uneven splits', async () => {
  const memory = new MemoryConnector(2);
  Object.assign(memory, { supportsRemoteExecution: true });
  memory.registerTable('default', 'amounts',
    [maximum, previous, '-' + previous, null, null].map((amount) => ({
      amount: amount === null ? null : decimalFromString(amount),
    })), [{ name: 'amount', type: 'decimal(38,2)', nullable: true }]);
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
      SELECT sum(amount), avg(amount), avg(amount) FILTER (WHERE amount > 0),
             avg(DISTINCT amount), count(amount), count(*) FROM amounts
    `, session);
    assert.equal(page.error, undefined, page.error?.message);
    assert.ok(partialTasks > 1);
    assert.deepEqual(page.data, [[maximum, third, maximum, third, 3, 5]]);
  } finally {
    await server.close();
  }
});
