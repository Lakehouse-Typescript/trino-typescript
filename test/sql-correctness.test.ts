import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { isTemporalValue, type SessionContext, type TrinoValue } from '../src/types.js';
import { formatTemporalValue } from '../src/sql/temporal.js';
import { expressionKey } from '../src/sql/evaluator.js';
import { evaluateSqlJsonPath } from '../src/sql/json.js';

const queryStartTime = Date.parse('2024-01-02T03:04:05.678Z');
let nextQueryId = 0;

function createEngine(): QueryEngine {
  return new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
}

async function execute(
  engine: QueryEngine,
  sql: string,
  session: SessionContext = { user: 'test-user', properties: {} },
): Promise<{ readonly columns: readonly { readonly name: string; readonly type: string }[]; readonly rows: readonly (readonly TrinoValue[])[] }> {
  const prepared = await engine.prepare(
    sql,
    session,
    new AbortController().signal,
    `test-${nextQueryId++}`,
    queryStartTime,
  );
  const rows: (readonly TrinoValue[])[] = [];
  for await (const row of prepared.rows) rows.push(row);
  return { columns: prepared.columns, rows };
}

test('integer and scientific-notation literals keep distinct SQL types', async () => {
  const result = await execute(createEngine(), 'SELECT 7 / 2, 7 / 2 * 2, 5e0');
  assert.deepEqual(result.rows, [[3n, 6n, 5]]);
  assert.deepEqual(result.columns.map(({ type }) => type), ['integer', 'integer', 'double']);
});

test('JSON_EXISTS finds matches in arrays larger than the JavaScript argument limit', async () => {
  const input = `[${'0,'.repeat(150_000)}null]`;
  const result = await execute(createEngine(), `SELECT JSON_EXISTS('${input}', 'lax $[*]')`);
  assert.deepEqual(result.rows, [[true]]);
});

test('JSON paths collect large objects and nested arrays in order', () => {
  const first = { kind: 'null' } as const;
  const last = { kind: 'number', text: '42' } as const;
  const entries = Array.from({ length: 150_000 }, (_, i) => ({ key: 'x', value: i === 0 ? first : last }));
  const object = { kind: 'object', entries } as const;
  for (const path of ['strict $.*', 'lax $.x']) {
    const matches = evaluateSqlJsonPath(object, path);
    assert.equal(matches.length, entries.length);
    assert.equal(matches[0], first);
    assert.equal(matches.at(-1), last);
  }
  const nested = { kind: 'array', values: [
    { kind: 'array', values: Array(150_000).fill(first) },
    { kind: 'array', values: [last] },
  ] } as const;
  const matches = evaluateSqlJsonPath(nested, 'strict $[*][*]');
  assert.equal(matches.length, 150_001);
  assert.equal(matches[0], first);
  assert.equal(matches.at(-1), last);
});

test('JSON path member wildcards are distinct from multiplication', async () => {
  const result = await execute(createEngine(), `
    SELECT JSON_VALUE('{"x":3}', 'strict $.* * 2' RETURNING INTEGER),
           JSON_VALUE('{"x":3}', 'strict 2 * $.*' RETURNING INTEGER),
           JSON_VALUE('{"x":3}', 'strict $.* + 1' RETURNING INTEGER),
           JSON_VALUE('{"item12":{"x":3}}', 'strict $.item12.* - 1' RETURNING INTEGER),
           JSON_VALUE('{}', 'strict 2 * 3' RETURNING INTEGER)
  `);
  assert.deepEqual(result.rows, [[6n, 6n, 4n, 2n, 6n]]);
});

test('JSON path member errors apply to each input and lax mode preserves duplicates', async () => {
  const input = '[{"x":1,"x":null},{"y":2},{"x":3}]';
  const result = await execute(createEngine(), `
    SELECT JSON_EXISTS('${input}', 'strict $[*].x' UNKNOWN ON ERROR),
           JSON_QUERY('${input}', 'lax $.x' WITH ARRAY WRAPPER),
           JSON_QUERY('[1,[2,null],3]', 'lax $[*][*]' WITH ARRAY WRAPPER)
  `);
  assert.deepEqual(result.rows, [[null, '[1,null,3]', '[1,2,null,3]']]);
});

test('VARCHAR comparisons, ordering and extrema follow UTF-8 order across the BMP boundary', async () => {
  const engine = createEngine();
  const input = "FROM (VALUES ('x😀'), ('xＺ'), ('x中'), ('x'), ('x😁')) t(s)";
  const sorted = [['x'], ['x中'], ['xＺ'], ['x😀'], ['x😁']];
  assert.deepEqual((await execute(engine, "SELECT 'x😀' > 'xＺ', 'x😀' < 'x😁'")).rows, [[true, true]]);
  assert.deepEqual((await execute(engine, 'SELECT s ' + input + ' ORDER BY s')).rows, sorted);
  assert.deepEqual((await execute(engine, 'SELECT s ' + input + ' ORDER BY s LIMIT 3')).rows, sorted.slice(0, 3));
  assert.deepEqual((await execute(engine, "SELECT min(s), max(s) FROM (VALUES ('😀'), ('Ｚ')) t(s)")).rows,
    [['Ｚ', '😀']]);
});

test('CHAR compares the missing suffix as spaces while VARCHAR keeps prefix order', async () => {
  const result = await execute(createEngine(), `
    SELECT CAST('a' AS CHAR(2)) > CAST('a' || chr(1) AS CHAR(2)),
           CAST('a ' || chr(1) AS CHAR(3)) < CAST('a' AS CHAR(1)),
           CAST('a' AS CHAR(1)) = CAST('a' AS CHAR(4)),
           CAST('a' AS CHAR(1)) < CAST('a!' AS CHAR(2)),
           'a' < 'a' || chr(1), 'a' <> 'a '
  `);
  assert.deepEqual(result.rows, [[true, true, true, true, true, true]]);
});

test('map identity, DISTINCT and hash joins ignore entry order even for canonically equivalent keys', async () => {
  const engine = createEngine();
  const a = "map(ARRAY['\u00e9', 'e\u0301'], ARRAY[1, 2])";
  const b = "map(ARRAY['e\u0301', '\u00e9'], ARRAY[2, 1])";
  const c = "map(ARRAY['e\u0301', '\u00e9'], ARRAY[1, 2])";
  assert.deepEqual((await execute(engine, `SELECT ${a} = ${b}, ${a} IS NOT DISTINCT FROM ${b}, ${a} IS DISTINCT FROM ${c}`)).rows,
    [[true, true, true]]);
  assert.deepEqual((await execute(engine, `SELECT count(DISTINCT x) FROM (VALUES (${a}), (${b}), (${c})) t(x)`)).rows, [[2n]]);
  assert.deepEqual((await execute(engine, `SELECT count(*) FROM (VALUES (${a})) t(x) JOIN (VALUES (${b})) u(y) ON x = y`)).rows, [[1n]]);
});

test('expression keys preserve special floating-point values', () => {
  const keys = [null, NaN, Infinity, -Infinity, 0, -0].map((value) =>
    expressionKey({ kind: 'literal', value, type: 'double' }));
  assert.equal(new Set(keys).size, keys.length);
});

test('higher-order array functions evaluate lambda parameters', async () => {
  const result = await execute(createEngine(), 'SELECT transform(ARRAY[1, 2], x -> x + 1)');
  const array = result.rows[0]?.[0];
  assert.equal(typeof array, 'object');
  assert.deepEqual((array as { readonly values: readonly TrinoValue[] }).values, [2n, 3n]);
});

test('current-time functions and timestamp-to-date casts return temporal values', async () => {
  const result = await execute(
    createEngine(),
    "SELECT current_date, now(), current_timestamp, CAST(TIMESTAMP '2024-06-08 12:30:00' AS DATE)",
  );
  assert.deepEqual(result.columns.map(({ type }) => type), [
    'date', 'timestamp(3) with time zone', 'timestamp(3) with time zone', 'date',
  ]);
  assert.equal(result.rows[0]?.[0] && typeof result.rows[0][0], 'object');
  assert.equal(result.rows[0]?.[3] && typeof result.rows[0][3], 'object');
});

test('casts to integers round decimal inputs', async () => {
  const result = await execute(createEngine(), 'SELECT CAST(2.5 AS INTEGER), CAST(-2.5 AS INTEGER), CAST(2.5e0 AS INTEGER), CAST(-2.5e0 AS INTEGER)');
  assert.deepEqual(result.rows, [[3n, -3n, 3n, -3n]]);
});

test('timestamp with time zone casts to date in its own time zone', async () => {
  const result = await execute(
    createEngine(),
    "SELECT CAST(from_iso8601_timestamp('2024-06-08T23:30:00Z') AS DATE)",
    { user: 'test-user', properties: { time_zone: 'Europe/Berlin' } },
  );
  const value = result.rows[0]?.[0];
  assert.ok(isTemporalValue(value));
  assert.equal(formatTemporalValue(value), '2024-06-08');
});

test('deeply nested expressions fail with a parser error', async () => {
  const nested = `${'('.repeat(33)}1${')'.repeat(33)}`;
  await assert.rejects(execute(createEngine(), `SELECT ${nested}`), /nesting limit of 32/);
});

test('regular expressions with nested ambiguous quantifiers are rejected', async () => {
  await assert.rejects(
    execute(createEngine(), "SELECT regexp_like(rpad('a', 10000, 'a') || '!', '^(a+)+$')"),
    /nested or repeated ambiguous quantifiers/,
  );
  await assert.rejects(
    execute(createEngine(), "SELECT regexp_like(rpad('a', 10000, 'a') || '!', '^a*a*a*a*a*a*a*b$')"),
    /adjacent ambiguous quantifiers/,
  );
});

test('DOUBLE NaN does not compare equal to finite values', async () => {
  const result = await execute(createEngine(), "SELECT CAST('NaN' AS DOUBLE) = 3e0, CAST('NaN' AS DOUBLE) = CAST('NaN' AS DOUBLE), CAST('NaN' AS DOUBLE) > 3e0");
  assert.deepEqual(result.rows, [[false, false, false]]);
});

test('prepared statement recursion returns an error', async () => {
  const engine = createEngine();
  await assert.rejects(
    engine.prepare('EXECUTE loop', {
      user: 'test-user',
      properties: {},
      preparedStatements: { loop: 'EXECUTE loop' },
    }, new AbortController().signal, `test-${nextQueryId++}`, queryStartTime),
    /recursively executes itself/,
  );
});

test('prepared parameter expressions cannot escape their placeholder', async () => {
  const engine = createEngine();
  await assert.rejects(
    execute(engine, 'EXECUTE lookup USING 1 OR true', {
      user: 'test-user',
      properties: {},
      preparedStatements: { lookup: 'SELECT 1 WHERE 1 = ?' },
    }),
  );
});

test('correlated subqueries can read an outer plain-table row', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [{ id: 1n }, { id: 2n }], [
    { name: 'id', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const result = await execute(
    engine,
    'SELECT outer_item.id FROM items outer_item WHERE EXISTS (SELECT 1 FROM items inner_item WHERE inner_item.id = outer_item.id)',
    { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} },
  );
  assert.deepEqual(result.rows, [[1n], [2n]]);
});

test('coordinator joins retain matching and unmatched rows without allocating candidate lists', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'left_items', [{ id: 1n }, { id: 2n }], [
    { name: 'id', type: 'bigint', nullable: false },
  ]);
  connector.registerTable('default', 'right_items', [{ id: 2n }, { id: 3n }], [
    { name: 'id', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };

  const inner = await execute(engine,
    'SELECT l.id, r.id FROM left_items l JOIN right_items r ON l.id = r.id ORDER BY l.id', session);
  assert.deepEqual(inner.rows, [[2n, 2n]]);
  const left = await execute(engine,
    'SELECT l.id, r.id FROM left_items l LEFT JOIN right_items r ON l.id = r.id ORDER BY l.id', session);
  assert.deepEqual(left.rows, [[1n, null], [2n, 2n]]);
  const nonEqui = await execute(engine,
    'SELECT l.id, r.id FROM left_items l JOIN right_items r ON l.id < r.id ORDER BY l.id, r.id', session);
  assert.deepEqual(nonEqui.rows, [[1n, 2n], [1n, 3n], [2n, 3n]]);
});

test('ROLLUP and CUBE bind columns from plain table scans', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [{ id: 1n }, { id: 2n }], [
    { name: 'id', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };
  const rollup = await execute(engine, 'SELECT id, count(*) FROM items GROUP BY ROLLUP (id)', session);
  const normalized = (rows: readonly (readonly TrinoValue[])[]) => rows.map((row) => row.map(String).join(',')).sort();
  assert.deepEqual(normalized(rollup.rows), ['1,1', '2,1', 'null,2']);
  const cube = await execute(engine, 'SELECT id, count(*) FROM items GROUP BY CUBE (id)', session);
  assert.deepEqual(normalized(cube.rows), ['1,1', '2,1', 'null,2']);

  connector.registerTable('default', 'repeated', [
    { group_id: 1n, value: 10n },
    { group_id: 1n, value: 20n },
    { group_id: 1n, value: 30n },
  ], [
    { name: 'group_id', type: 'bigint', nullable: false },
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const groupedRows = await execute(engine,
    'SELECT group_id, count(*), sum(value) FROM repeated GROUP BY ROLLUP (group_id)', session);
  assert.deepEqual(groupedRows.rows, [[1n, 3n, 60n], [null, 3n, 60n]]);
});

test('CUBE counts honor the session limit before grouping-set expansion', async () => {
  const expressions = Array.from({ length: 12 }, (_unused, index) => `c${index}`).join(', ');
  await assert.rejects(
    execute(createEngine(), `SELECT 1 GROUP BY CUBE (${expressions})`),
    /GROUP BY has 4096 grouping sets but can contain at most 2048/,
  );
  const session = { user: 'test-user', properties: { max_grouping_sets: '2' } };
  await assert.rejects(
    execute(createEngine(), 'SELECT count(*) FROM (VALUES 1) t(a) GROUP BY DISTINCT CUBE (a, a)', session),
    /GROUP BY has 4 grouping sets but can contain at most 2/,
  );
  const names = Array.from({ length: 9 }, (_unused, index) => `c${index}`);
  const values = names.map(() => '1').join(', ');
  const query = `SELECT count(*) FROM (VALUES (${values})) t(${names.join(', ')}) GROUP BY CUBE (${names.join(', ')})`;
  assert.equal((await execute(createEngine(), query)).rows.length, 512);
});

test('window cumulative aggregates and offset RANGE frames return ordered results', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [{ value: 1n }, { value: 2n }, { value: 3n }, { value: 4n }], [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };
  const cumulative = await execute(engine,
    'SELECT value, sum(value) OVER (ORDER BY value) FROM items', session);
  assert.deepEqual(cumulative.rows, [[1n, 1n], [2n, 3n], [3n, 6n], [4n, 10n]]);
  const wholePartition = await execute(engine,
    'SELECT value, sum(value) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM items', session);
  assert.deepEqual(wholePartition.rows, [[1n, 10n], [2n, 10n], [3n, 10n], [4n, 10n]]);
  const range = await execute(engine,
    'SELECT value, sum(value) OVER (ORDER BY value RANGE BETWEEN 1 PRECEDING AND CURRENT ROW) FROM items', session);
  assert.deepEqual(range.rows, [[1n, 1n], [2n, 3n], [3n, 5n], [4n, 7n]]);
  const sliding = await execute(engine,
    'SELECT value, sum(value) OVER (ORDER BY value ROWS BETWEEN 2 PRECEDING AND 1 FOLLOWING), count(value) OVER (ORDER BY value ROWS BETWEEN 2 PRECEDING AND 1 FOLLOWING), avg(value) OVER (ORDER BY value ROWS BETWEEN 2 PRECEDING AND 1 FOLLOWING), count_if(value > 2) OVER (ORDER BY value ROWS BETWEEN 2 PRECEDING AND 1 FOLLOWING) FROM items', session);
  assert.deepEqual(sliding.rows, [
    [1n, 3n, 2n, 1.5, 0n],
    [2n, 6n, 3n, 2, 1n],
    [3n, 10n, 4n, 2.5, 2n],
    [4n, 9n, 3n, 3, 2n],
  ]);
  const subquerySliding = await execute(engine,
    'WITH input AS (SELECT value FROM items) SELECT sum(value) OVER (ORDER BY value ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) FROM input', session);
  assert.deepEqual(subquerySliding.rows, [[1n], [3n], [6n], [9n]]);
  const navigation = await execute(engine,
    'SELECT value, first_value(value) OVER (ORDER BY value), last_value(value) OVER (ORDER BY value), nth_value(value, 2) OVER (ORDER BY value) FROM items', session);
  assert.deepEqual(navigation.rows, [
    [1n, 1n, 1n, null],
    [2n, 1n, 2n, 2n],
    [3n, 1n, 3n, 2n],
    [4n, 1n, 4n, 2n],
  ]);
});

test('MATCH_RECOGNIZE finds greedy matches and bounds ambiguous backtracking', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [{ value: 1n }, { value: 2n }, { value: 3n }], [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };
  const result = await execute(engine,
    'SELECT match_id FROM items MATCH_RECOGNIZE (ORDER BY value MEASURES MATCH_NUMBER() AS match_id ONE ROW PER MATCH PATTERN (A+ B) DEFINE A AS value < 3, B AS value = 3)',
    session);
  assert.deepEqual(result.rows, [[1n]]);

  connector.registerTable('default', 'ambiguous', Array.from({ length: 20 }, () => ({ value: 1n })), [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  await assert.rejects(
    execute(engine,
      'SELECT match_id FROM ambiguous MATCH_RECOGNIZE (ORDER BY value MEASURES MATCH_NUMBER() AS match_id ONE ROW PER MATCH PATTERN ((A | A)* B) DEFINE A AS value = 1, B AS value = 2)',
      session),
    /MATCH_RECOGNIZE pattern exceeded the work limit/,
  );
});

test('array concatenation preserves elements and interval products widen precision', async () => {
  const result = await execute(createEngine(), `
    SELECT (ARRAY[1,2] || ARRAY[3])[3], (1 || ARRAY[2])[1], (ARRAY[1] || 2)[2],
           interval '1' day * 10 = interval '10' day
  `);
  assert.deepEqual(result.rows, [[3n, 1n, 2n, true]]);
});

// Set TRINO_LARGE_ARRAY_TEST=1 locally to exceed the JavaScript argument limit.
const blockLength = process.env.TRINO_LARGE_ARRAY_TEST === '1' ? 75000 : 3;

test('flatten preserves order and null elements across blocks', async () => {
  const { rows } = await execute(createEngine(), `
    SELECT cardinality(xs), xs[1], xs[${blockLength + 1}], xs[${blockLength + 2}], xs[${2 * blockLength + 2}]
    FROM (SELECT flatten(ARRAY[ARRAY[0], NULL, repeat(1, ${blockLength}) || repeat(2, ${blockLength}), ARRAY[NULL]]) AS xs)
  `);
  assert.deepEqual(rows, [[BigInt(2 * blockLength + 2), 0n, 1n, 2n, null]]);
});

test('correlated UNNEST preserves ordinality and unmatched rows', async () => {
  const { rows } = await execute(createEngine(), `
    SELECT id, item, n
    FROM (VALUES (1, ARRAY[]), (2, ARRAY[7, 8] || repeat(1, ${blockLength}) || repeat(2, ${blockLength}))) t(id, xs)
    LEFT JOIN UNNEST(xs) WITH ORDINALITY AS u(item, n) ON TRUE
    LIMIT 3
  `);
  assert.deepEqual(rows, [[1n, null, null], [2n, 7n, 1n], [2n, 8n, 2n]]);
});

test('lateral joins retain results from each input row', async () => {
  const { rows } = await execute(createEngine(), `
    SELECT id, v FROM (VALUES 1, 2) t(id)
    CROSS JOIN LATERAL (SELECT id + x AS v FROM (VALUES 10, 20) u(x))
    ORDER BY id, v
  `);
  assert.deepEqual(rows, [[1n, 11n], [1n, 21n], [2n, 12n], [2n, 22n]]);
});

test('quantified comparisons evaluate aggregates in the current group, including HAVING', async () => {
  const { rows } = await execute(createEngine(), `
    SELECT k, sum(x) = ANY (SELECT 3), sum(x) <> ALL (VALUES 4, NULL),
           sum(x) > SOME (SELECT 1 WHERE FALSE), sum(x) > ALL (SELECT 1 WHERE FALSE)
    FROM (VALUES (1, 1), (1, 2), (2, 4), (3, 1)) t(k, x)
    GROUP BY k HAVING sum(x) > ALL (VALUES 1, 2) ORDER BY k
  `);
  assert.deepEqual(rows, [[1n, true, null, false, true], [2n, false, false, false, true]]);
});

test('zoned timestamp literals reject gaps and accept overlaps', async () => {
  await assert.rejects(execute(createEngine(), "SELECT TIMESTAMP '2026-03-29 02:30:00 Europe/Berlin'"), /Invalid TIMESTAMP/);
  await execute(createEngine(), "SELECT TIMESTAMP '2026-10-25 02:30:00 Europe/Berlin'");
});

test('cosine keeps extreme vector scales independent', async () => {
  const engine = createEngine();
  for (const scale of ['1e100', '1e-100', '1e300', '1e-300']) {
    const x = `ARRAY[${scale}, 0e0]`;
    const y = `ARRAY[-${scale}, 0e0]`;
    const { rows } = await execute(engine,
      `SELECT cosine_similarity(${x}, ${x}), cosine_distance(${x}, ${y}), cosine_similarity(${x}, ARRAY[0e0, 1e0])`);
    assert.deepEqual(rows, [[1, 2, 0]]);
  }
  const { rows } = await execute(engine,
    'SELECT cosine_similarity(ARRAY[3e300, 4e300], ARRAY[3e-300, 4e-300])');
  assert.ok(Math.abs(Number(rows[0]?.[0]) - 1) < 1e-14);
  await assert.rejects(execute(engine, 'SELECT cosine_similarity(ARRAY[0e0], ARRAY[1e0])'), /magnitude cannot be zero/);
});
