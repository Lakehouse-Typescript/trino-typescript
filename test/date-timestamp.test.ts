import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager, MemoryConnector, QueryEngine } from '../src/index.js';
import { TrinoSqlError } from '../src/sql/errors.js';
import { formatTemporalValue } from '../src/sql/temporal.js';
import { isTemporalValue } from '../src/types.js';

const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
let nextId = 0;

async function query(sql: string, timeZone = 'UTC') {
  const prepared = await engine.prepare(sql, { user: 'test', properties: { time_zone: timeZone } },
    new AbortController().signal, `temporal-${nextId++}`);
  const rows = await Array.fromAsync(prepared.rows, (row) => row.map((value) =>
    isTemporalValue(value) ? formatTemporalValue(value) : value));
  return { types: prepared.columns.map(({ type }) => type), rows };
}

test('date bounds select the same rows as explicit local midnight timestamps', async () => {
  const events = `FROM (VALUES
    (1, TIMESTAMP '2024-02-29 23:59:59.999999999999'),
    (2, TIMESTAMP '2024-03-01 00:00:00'),
    (3, TIMESTAMP '2024-03-31 23:59:59.999999999999'),
    (4, TIMESTAMP '2024-04-01 00:00:00'),
    (5, NULL)) t(id, event_at)`;
  const sql = `SELECT id ${events} WHERE event_at >= DATE '2024-03-01' AND DATE '2024-04-01' > event_at ORDER BY id`;
  const explicit = await query(`SELECT id ${events} WHERE event_at >= TIMESTAMP '2024-03-01 00:00:00'
    AND event_at < TIMESTAMP '2024-04-01 00:00:00' ORDER BY id`);
  assert.deepEqual(explicit.rows, [[2n], [3n]]);
  for (const zone of ['UTC', 'Europe/Berlin', 'America/Los_Angeles']) {
    assert.deepEqual(await query(sql, zone), explicit);
  }
});

test('mixed comparisons preserve nulls and distinguish midnight from the next picosecond', async () => {
  const { rows } = await query(`
    SELECT d = ts, ts IS DISTINCT FROM d, d < ts, ts IN (d, NULL), ts BETWEEN d AND d,
           CASE d WHEN ts THEN 'same' ELSE 'other' END
    FROM (VALUES (1, DATE '1969-12-31', TIMESTAMP '1969-12-31 00:00:00'),
                 (2, DATE '1969-12-31', TIMESTAMP '1969-12-31 00:00:00.000000000001'),
                 (3, NULL, NULL)) t(id, d, ts) ORDER BY id
  `);
  assert.deepEqual(rows, [[true, false, false, true, true, 'same'],
    [false, true, true, null, false, 'other'], [null, false, null, null, null, 'other']]);
});

test('mixed joins match only midnight and USING exposes the common timestamp type', async () => {
  const days = "(VALUES (DATE '2025-03-01'), (DATE '2025-03-02')) d(k)";
  const visits = "(VALUES (TIMESTAMP '2025-03-01 00:00:00.000000'), (TIMESTAMP '2025-03-01 12:00:00.000001')) v(k)";
  assert.deepEqual((await query(`SELECT count(*) FROM ${days} JOIN ${visits} ON d.k = v.k`)).rows, [[1n]]);
  const result = await query(`SELECT k FROM ${days} FULL JOIN ${visits} USING (k) ORDER BY k`);
  assert.deepEqual(result.types, ['timestamp(6)']);
  assert.deepEqual(result.rows, [['2025-03-01 00:00:00.000000'], ['2025-03-01 12:00:00.000001'],
    ['2025-03-02 00:00:00.000000']]);
});

test('date promotion is symmetric across set operations and preserves the widest timestamp', async () => {
  const day = "SELECT DATE '2020-01-01'";
  const midnight = "SELECT TIMESTAMP '2020-01-01 00:00:00.000000000'";
  const result = { types: ['timestamp(9)'], rows: [['2020-01-01 00:00:00.000000000']] };
  for (const sql of [`${day} UNION ${midnight}`, `${midnight} INTERSECT ${day}`]) {
    assert.deepEqual(await query(sql), result);
  }
  assert.deepEqual(await query(`${day} EXCEPT ${midnight}`), { ...result, rows: [] });
  assert.deepEqual(await query(`SELECT x FROM (VALUES DATE '2020-01-01',
    TIMESTAMP '2020-01-01 00:00:00.1', TIMESTAMP '2020-01-01 00:00:00.000000001') t(x) ORDER BY x`),
  { types: ['timestamp(9)'], rows: [...result.rows, ['2020-01-01 00:00:00.000000001'], ['2020-01-01 00:00:00.100000000']] });
});

test('expression results, date_diff and sequences apply the same midnight conversion', async () => {
  const result = await query(`
    SELECT coalesce(CAST(NULL AS TIMESTAMP(4)), DATE '2024-02-29'),
           greatest(DATE '2024-02-29', TIMESTAMP '2024-02-28 15:00:00.12'),
           date_diff('hour', DATE '2024-02-29', TIMESTAMP '2024-03-01 01:30:00'),
           cardinality(sequence(TIMESTAMP '2024-02-28 12:00:00', DATE '2024-03-01', INTERVAL '12' HOUR))
  `);
  assert.deepEqual(result.rows, [['2024-02-29 00:00:00.0000', '2024-02-29 00:00:00.00', 25n, 4n]]);
});

test('pure dates stay dates, clock times stay separate and explicit zoned casts use the session zone', async () => {
  assert.deepEqual(await query("SELECT greatest(DATE '2025-01-01', DATE '2025-01-02')"),
    { types: ['date'], rows: [['2025-01-02']] });
  await assert.rejects(query("SELECT DATE '2025-01-01' = TIME '00:00:00'"),
    (error) => error instanceof TrinoSqlError && error.errorName === 'TYPE_MISMATCH');
  const zoned = await query(`SELECT CAST(DATE '2025-07-01' AS TIMESTAMP WITH TIME ZONE)
    = TIMESTAMP '2025-06-30 22:00:00 UTC'`, 'Europe/Berlin');
  assert.deepEqual(zoned.rows, [[true]]);
});
