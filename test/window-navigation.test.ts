import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { TrinoSqlError } from '../src/sql/errors.js';

const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
let queryId = 0;

async function execute(sql: string) {
  const query = await engine.prepare(sql, { user: 'test', properties: {} },
    new AbortController().signal, `navigation-${queryId++}`);
  return { types: query.columns.map(({ type }) => type), rows: await Array.fromAsync(query.rows) };
}

test('IGNORE NULLS counts from the adjacent row and offset zero preserves the current null', async () => {
  const { rows } = await execute(`
    SELECT lead(x, 2, -1) IGNORE NULLS OVER w, lag(x, 2, -1) IGNORE NULLS OVER w,
           lead(x, 0, -1) IGNORE NULLS OVER w, lag(x, 0, -1) IGNORE NULLS OVER w,
           lead(x, 2, -1) RESPECT NULLS OVER w, lag(x, 2, -1) OVER w
    FROM (VALUES (1, 10), (2, 20), (3, NULL), (4, 40), (5, 50)) t(k, x)
    WINDOW w AS (ORDER BY k) ORDER BY k
  `);
  assert.deepEqual(rows, [
    [40n, -1n, 10n, 10n, null, -1n],
    [50n, -1n, 20n, 20n, 40n, -1n],
    [50n, 10n, null, null, 50n, 10n],
    [-1n, 10n, 40n, 40n, -1n, 20n],
    [-1n, 20n, 50n, 50n, -1n, null],
  ]);
});

test('per-row offsets and defaults stay inside descending partitions, including all-null partitions', async () => {
  const { rows } = await execute(`
    SELECT lead(x, n, -k) IGNORE NULLS OVER w, lag(x, n, -k) IGNORE NULLS OVER w,
           lead(x) IGNORE NULLS OVER w, lag(x) IGNORE NULLS OVER w
    FROM (VALUES (1, 1, 10, 2), (2, 2, NULL, 1), (1, 2, NULL, 1),
                 (1, 3, 30, 9223372036854775807), (1, 4, 40, 2), (2, 1, NULL, 0)) t(p, k, x, n)
    WINDOW w AS (PARTITION BY p ORDER BY k DESC) ORDER BY p, k DESC
  `);
  assert.deepEqual(rows, [
    [10n, -4n, 30n, null], [-3n, -3n, 10n, 40n], [10n, 30n, 10n, 30n], [-1n, 40n, null, 30n],
    [-2n, -2n, null, null], [null, null, null, null],
  ]);
});

test('lead and lag coerce both the value and default before evaluating surrounding expressions', async () => {
  const result = await execute(`
    SELECT lead(x, 1, 0.5e0) OVER w, lag(x, 1, 0.5e0) OVER w / 2,
           lead(NULL, 1, x) OVER w, lag(x, 1, 9000000000) OVER w
    FROM (VALUES 1, 3) t(x) WINDOW w AS (ORDER BY x) ORDER BY x
  `);
  assert.deepEqual(result.types, ['double', 'double', 'integer', 'bigint']);
  assert.deepEqual(result.rows, [[3, 0.25, null, 9000000000n], [0.5, 0.5, 3n, 1n]]);
});

test('window argument errors use Trino function errors and preserve nullable offsets', async () => {
  const query = (call: string) => execute(`SELECT ${call} OVER (ORDER BY k) FROM (VALUES 1, 2) t(k)`);
  for (const call of ['lead(k, NULL)', 'lag(k, -1) IGNORE NULLS', 'nth_value(k, 0)', 'ntile(-1)', 'ntile(0)']) {
    await assert.rejects(query(call), (error) => error instanceof TrinoSqlError
      && error.errorName === 'INVALID_FUNCTION_ARGUMENT' && error.errorCode === 7, call);
  }
  for (const call of ["lag(k, 1, 'bad')", 'lead(k, 2e0)', 'nth_value(k, 1.5)', "ntile('2')"]) {
    await assert.rejects(query(call), (error) => error instanceof TrinoSqlError
      && error.errorName === 'FUNCTION_NOT_FOUND', call);
  }
  assert.deepEqual((await query('nth_value(k, NULL) IGNORE NULLS')).rows, [[null], [null]]);
  assert.deepEqual((await query('ntile(NULL)')).rows, [[null], [null]]);
});

test('value functions and aggregates agree with a direct frame scan across exclusions and nulls', async () => {
  const input = Array.from({ length: 19 }, (_, i) => ({
    id: i, key: Math.floor(i / 3) * 2, x: i % 4 === 0 || i % 5 === 0 ? null : BigInt(i + 1), n: i % 4 + 1,
  }));
  const tuples = input.map(({ id, key, x, n }) => `(${id}, ${key}, ${x ?? 'NULL'}, ${n})`).join(', ');
  for (const unit of ['ROWS', 'RANGE', 'GROUPS']) {
    for (const exclude of ['NO OTHERS', 'CURRENT ROW', 'GROUP', 'TIES']) {
      const frame = `${unit} BETWEEN 2 PRECEDING AND 1 FOLLOWING EXCLUDE ${exclude}`;
      const { rows } = await execute(`
        SELECT first_value(x) OVER w, last_value(x) OVER w, nth_value(x, n) OVER w,
               first_value(x) IGNORE NULLS OVER w, last_value(x) IGNORE NULLS OVER w,
               nth_value(x, n) IGNORE NULLS OVER w, count(x) OVER w, sum(x) OVER w,
               count(*) OVER w, count_if(x > 10) OVER w, avg(x) OVER w
        FROM (VALUES ${tuples}) t(id, k, x, n)
        WINDOW w AS (ORDER BY k ${frame}) ORDER BY id
      `);
      const expected = input.map((current) => {
        const values = input.filter((row) => {
          const distance = unit === 'ROWS' ? row.id - current.id
            : (row.key - current.key) / (unit === 'GROUPS' ? 2 : 1);
          if (distance < -2 || distance > 1) return false;
          if (exclude === 'CURRENT ROW') return row !== current;
          if (exclude === 'GROUP') return row.key !== current.key;
          if (exclude === 'TIES') return row.key !== current.key || row === current;
          return true;
        }).map(({ x }) => x);
        const nonNull = values.filter((x) => x !== null);
        const sum = nonNull.length ? nonNull.reduce((a, b) => a + b) : null;
        return [
          values[0] ?? null, values.at(-1) ?? null, values[current.n - 1] ?? null,
          nonNull[0] ?? null, nonNull.at(-1) ?? null, nonNull[current.n - 1] ?? null,
          BigInt(nonNull.length), sum, BigInt(values.length), BigInt(nonNull.filter(x => x > 10n).length),
          sum === null ? null : Number(sum) / nonNull.length,
        ];
      });
      assert.deepEqual(rows, expected, frame);
    }
  }
});

test('overlapping frames reuse each input to count_if exactly once', async (t) => {
  const samples = [0.1, 0.2, 0.8, 0.9];
  let next = 0;
  const random = t.mock.method(Math, 'random', () => samples[next++] ?? 0.9);
  const { rows } = await execute(`
    SELECT count_if(random() < 0.5e0) OVER (ORDER BY k RANGE BETWEEN 1 PRECEDING AND CURRENT ROW)
    FROM (VALUES 1, 1, 2, 3) t(k) ORDER BY k
  `);
  assert.deepEqual(rows, [[2n], [2n], [2n], [0n]]);
  assert.equal(random.mock.callCount(), samples.length);
});

test('count(*) counts groups after HAVING and still validates window columns', async () => {
  const { rows } = await execute(`
    SELECT k, count(*) OVER (), count(*) OVER w, sum(sum(x)) OVER w, avg(sum(x)) OVER w
    FROM (VALUES (1, 10), (1, 20), (2, 40), (3, 50), (4, NULL)) t(k, x)
    GROUP BY k HAVING k <> 2
    WINDOW w AS (ORDER BY k ROWS BETWEEN k PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW) ORDER BY k
  `);
  assert.deepEqual(rows, [[1n, 3n, 0n, null, null], [3n, 3n, 1n, 30n, 30], [4n, 3n, 2n, 80n, 40]]);
  for (const call of ['count(x) OVER ()', 'count(*) OVER (ORDER BY x)', 'count(*) OVER (PARTITION BY x)']) {
    await assert.rejects(execute(`SELECT ${call} FROM (VALUES (1, 10)) t(k, x) GROUP BY k`),
      (error) => error instanceof TrinoSqlError && error.errorName === 'EXPRESSION_NOT_AGGREGATE', call);
  }
});

test('variable descending RANGE offsets keep exact integers across disjoint ranges and partitions', async () => {
  const { rows } = await execute(`
    SELECT id, sum(x) OVER w, avg(x) OVER w, count(x) OVER w, count(*) OVER w
    FROM (VALUES (1, 1, 2, 9007199254740993, 1), (2, 1, 1, -9007199254740992, 1),
                 (3, 1, 1, NULL, 0), (4, 1, 0, 10, 2), (5, 2, 1, 7, 3)) t(id, p, k, x, n)
    WINDOW w AS (PARTITION BY p ORDER BY k DESC RANGE BETWEEN n PRECEDING AND n FOLLOWING EXCLUDE TIES)
    ORDER BY id
  `);
  assert.deepEqual(rows, [
    [1n, 1n, 0.5, 2n, 3n], [2n, 11n, 11 / 3, 3n, 3n], [3n, null, null, 0n, 1n],
    [4n, 11n, 11 / 3, 3n, 4n], [5n, 7n, 7, 1n, 1n],
  ]);
});

test('only rows used by a frame evaluate aggregate arguments, including dynamic offsets and exclusions', async () => {
  const source = 'FROM (VALUES (1, 0, 0), (2, 5, 1), (3, 5, 1)) t(i, x, n)';
  for (const unit of ['ROWS', 'GROUPS', 'RANGE']) {
    const { rows } = await execute(`
      SELECT sum(10 / x) OVER w, count(10 / x) OVER w, count_if(10 / x > 1) OVER w
      ${source}
      WINDOW w AS (ORDER BY i ${unit} BETWEEN n FOLLOWING AND 2 FOLLOWING EXCLUDE CURRENT ROW)
      ORDER BY i
    `);
    assert.deepEqual(rows, [[4n, 2n, 2n], [2n, 1n, 1n], [null, 0n, 0n]], unit);
    await assert.rejects(execute(`SELECT sum(10 / x) OVER (ORDER BY i ${unit} BETWEEN n FOLLOWING AND 2 FOLLOWING) ${source}`),
      (error) => error instanceof TrinoSqlError && error.errorName === 'DIVISION_BY_ZERO', unit);
  }
});

test('distinct aggregates and floating-point totals retain frame-local evaluation', async () => {
  const { rows } = await execute(`
    SELECT sum(DISTINCT x) OVER w, avg(DISTINCT x) OVER w, count(DISTINCT x) OVER w, sum(d) OVER w, avg(d) OVER w
    FROM (VALUES (1, 1, 1e30), (2, 2, 1e0), (3, 2, 2e0), (4, 3, 3e0)) t(k, x, d)
    WINDOW w AS (ORDER BY k RANGE BETWEEN 1 PRECEDING AND CURRENT ROW) ORDER BY k
  `);
  assert.deepEqual(rows, [
    [1n, 1, 1n, 1e30, 1e30], [3n, 1.5, 2n, 1e30, 5e29],
    [2n, 2, 1n, 3, 1.5], [5n, 2.5, 2n, 5, 2.5],
  ]);
});

test('RANGE time offsets can wrap beyond every key without including nulls', async () => {
  for (const direction of ['ASC NULLS LAST', 'DESC NULLS FIRST']) {
    const { rows } = await execute(`
      SELECT count(*) OVER (ORDER BY x ${direction} RANGE BETWEEN INTERVAL '1' SECOND PRECEDING AND CURRENT ROW),
             sum(id) OVER (ORDER BY x ${direction} RANGE BETWEEN CURRENT ROW AND INTERVAL '1' SECOND FOLLOWING)
      FROM (VALUES (1, TIME '00:00:00'), (2, TIME '00:01:00'), (3, NULL)) t(id, x)
      ORDER BY id
    `);
    assert.deepEqual(rows, direction.startsWith('ASC')
      ? [[0n, 1n], [1n, 2n], [1n, 3n]]
      : [[1n, null], [1n, 2n], [1n, 3n]]);
  }
  const { rows } = await execute(`
    SELECT count(*) OVER w, sum(10 / n) OVER w, first_value(n) OVER w
    FROM (VALUES (1, TIME '12:00:00'), (0, TIME '23:59:59')) t(n, x)
    WINDOW w AS (ORDER BY x RANGE BETWEEN CURRENT ROW AND INTERVAL '1' SECOND FOLLOWING)
    ORDER BY x
  `);
  assert.deepEqual(rows, [[1n, 10n, 1n], [0n, null, null]]);
});

test('RANGE boundaries can jump across peers, leave the partition and return', async () => {
  const input = Array.from({ length: 67 }, (_, id) => ({
    id, key: id % 23 === 0 ? null : 3 * Math.floor(id / 2),
    a: [0, 1000, 3, 27, 4][id % 5]!, b: [9, 0, 1000, 17][id % 4]!,
  }));
  const tuples = input.map(({ id, key, a, b }) => `(${id}, ${key ?? 'NULL'}, ${a}, ${b})`).join(', ');
  for (const order of ['ASC NULLS FIRST', 'DESC NULLS LAST']) {
    const sign = order.startsWith('ASC') ? 1 : -1;
    for (const [start, end] of [['PRECEDING', 'FOLLOWING'], ['PRECEDING', 'PRECEDING'], ['FOLLOWING', 'FOLLOWING']]) {
      const frame = `ORDER BY k ${order} RANGE BETWEEN a ${start} AND b ${end}`;
      const { rows } = await execute(`
        SELECT count(*) OVER w, sum(id) OVER w, first_value(k) OVER w, last_value(k) OVER w
        FROM (VALUES ${tuples}) t(id, k, a, b) WINDOW w AS (${frame}) ORDER BY id
      `);
      const expected = input.map(({ key, a, b }) => {
        const lo = start === 'PRECEDING' ? -a : a;
        const hi = end === 'PRECEDING' ? -b : b;
        const selected = input.filter((row) => {
          if (key === null || row.key === null) {
            return key === row.key;
          }
          const distance = sign * (row.key - key);
          return lo <= distance && distance <= hi;
        });
        if (sign < 0) {
          selected.reverse();
        }
        const total = selected.length ? selected.reduce((sum, row) => sum + BigInt(row.id), 0n) : null;
        const keyAt = (index: number) => {
          const value = selected.at(index)?.key;
          return value == null ? null : BigInt(value);
        };
        return [BigInt(selected.length), total, keyAt(0), keyAt(-1)];
      });
      assert.deepEqual(rows, expected, frame);
    }
  }
});

test('frames outside the partition stay empty and EXCLUDE TIES never adds an out-of-frame row', async () => {
  const { rows } = await execute(`
    SELECT nth_value(x, 1) IGNORE NULLS OVER w, last_value(x) OVER w, count(*) OVER w,
           first_value(x) IGNORE NULLS OVER (ORDER BY id ROWS BETWEEN 2 FOLLOWING AND 3 FOLLOWING)
    FROM (VALUES (1, 1, 10), (2, 1, 20), (3, 2, NULL), (4, 2, 40)) t(id, k, x)
    WINDOW w AS (ORDER BY k ROWS BETWEEN 2 PRECEDING AND 1 PRECEDING EXCLUDE TIES) ORDER BY id
  `);
  assert.deepEqual(rows, [[null, null, 0n, 40n], [null, null, 0n, 40n], [10n, 20n, 2n, null], [20n, 20n, 1n, null]]);
});

test('navigation uses grouped values and the current group default after HAVING', async () => {
  const { rows } = await execute(`
    SELECT k, sum(x), lead(sum(x), 2, -k) IGNORE NULLS OVER (ORDER BY k) AS following_sum,
           lag(sum(x), 1, -k) IGNORE NULLS OVER (ORDER BY k) + 1
    FROM (VALUES (1, 10), (1, 2), (2, NULL), (3, 100), (4, 40), (5, 50)) t(k, x)
    GROUP BY k HAVING k <> 3 ORDER BY following_sum, k
  `);
  assert.deepEqual(rows, [[5n, 50n, -5n, 41n], [4n, 40n, -4n, 13n], [1n, 12n, 50n, 0n], [2n, null, 50n, 13n]]);
});

test('an ORDER BY-only window checks default types even with no output rows', async () => {
  await assert.rejects(execute(`
    SELECT k FROM (VALUES 1) t(k) WHERE false ORDER BY lead(k, 1, 'bad') OVER (ORDER BY k)
  `), (error) => error instanceof TrinoSqlError && error.errorName === 'FUNCTION_NOT_FOUND');
});
