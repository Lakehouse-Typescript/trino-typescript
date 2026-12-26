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
               nth_value(x, n) IGNORE NULLS OVER w, count(x) OVER w, sum(x) OVER w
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
        return [
          values[0] ?? null, values.at(-1) ?? null, values[current.n - 1] ?? null,
          nonNull[0] ?? null, nonNull.at(-1) ?? null, nonNull[current.n - 1] ?? null,
          BigInt(nonNull.length), nonNull.length ? nonNull.reduce((a, b) => a + b) : null,
        ];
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
