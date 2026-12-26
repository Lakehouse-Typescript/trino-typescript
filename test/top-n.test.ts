import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { TopN } from '../src/execution/top-n.js';
import type { TrinoValue } from '../src/types.js';

const session = { user: 'test', catalog: 'memory', schema: 'default', properties: {} };
const memory = new MemoryConnector(3);
memory.registerTable('default', 'scores', [4n, 9n, 2n, 9n, 5n, 7n, 8n, 1n, 6n].map(
  (score, i) => ({ id: BigInt(i), score }),
));
const engine = new QueryEngine(new CatalogManager().register('memory', memory));
let queryId = 0;

async function execute(sql: string) {
  const query = await engine.prepare(sql, session, new AbortController().signal, `top-n-${queryId++}`);
  const rows: (readonly TrinoValue[])[] = [];
  for await (const row of query.rows) rows.push(row);
  return rows;
}

test('Top N bounds its heap and keeps the earliest rows on equal keys', () => {
  const input = Array.from({ length: 4096 }, (_, id) => ({ id, key: (id * 997) % 101 }));
  const compare = (a: { key: number }, b: { key: number }) => a.key - b.key;
  const sorted = input.toSorted(compare);
  for (const count of [0, 1, 2, 17, 128, 4095, 4096, 4097]) {
    const top = new TopN<(typeof input)[number]>(count, compare);
    for (const row of input) {
      top.add(row);
      assert.ok(top.size <= count);
    }
    assert.deepEqual(top.sorted(), sorted.slice(0, count));
  }
});

test('ordered limits use hidden sort keys across splits and trim them from the output', async () => {
  const sql = 'SELECT id FROM scores ORDER BY score DESC, id ASC';
  assert.deepEqual(await execute(sql + ' LIMIT 1'), [[1n]]);
  assert.deepEqual(await execute(sql + ' OFFSET 1 ROW FETCH NEXT 3 ROWS ONLY'), [[3n], [6n], [5n]]);
  assert.deepEqual(await execute(sql + ' OFFSET 10 LIMIT 4'), []);
  assert.deepEqual(await execute(sql + ' LIMIT 9007199254740991'), await execute(sql));
  assert.deepEqual(await execute('SELECT score, count(*) AS n FROM scores GROUP BY score ORDER BY n DESC, score LIMIT 2'),
    [[9n, 2n], [1n, 1n]]);
});

test('bounded ordering matches a stable full sort across ties, nulls and offsets', async () => {
  const data = Array.from({ length: 97 }, (_, i) => `(${i}, ${i % 11 === 0 ? 'NULL' : i * 17 % 7})`).join(',');
  for (const sql of [
    `SELECT id FROM (VALUES ${data}) t(id, k) ORDER BY k DESC NULLS LAST`,
    `VALUES ${data} ORDER BY 2 ASC NULLS FIRST`,
    `VALUES ${data} UNION ALL VALUES (97, NULL), (98, 1) ORDER BY 2 DESC NULLS FIRST, 1`,
  ]) {
    const sorted = await execute(sql);
    for (const [offset, limit] of [[0, 1], [2, 7], [8, 21], [50, 46], [95, 8]] as const) {
      assert.deepEqual(await execute(`${sql} OFFSET ${offset} LIMIT ${limit}`), sorted.slice(offset, offset + limit));
    }
  }
});

test('DISTINCT and WITH TIES can require more rows than the requested count', async () => {
  assert.deepEqual(await execute('SELECT DISTINCT score FROM scores ORDER BY score DESC LIMIT 2'), [[9n], [8n]]);
  assert.deepEqual(await execute('SELECT score FROM scores ORDER BY score DESC FETCH FIRST ROW WITH TIES'), [[9n], [9n]]);
  assert.deepEqual(await execute('VALUES 2, 1, 3, 2, 2 ORDER BY 1 OFFSET 1 ROW FETCH FIRST ROW WITH TIES'),
    [[2n], [2n], [2n]]);
});

test('an unordered limit stops before evaluating another row, while Top N reads the full input', async () => {
  const sql = 'SELECT 10 / n FROM (VALUES (1), (0)) t(n)';
  assert.deepEqual(await execute(sql + ' LIMIT 1'), [[10n]]);
  assert.deepEqual(await execute(sql + ' FETCH FIRST ROW ONLY'), [[10n]]);
  assert.deepEqual(await execute(sql + ' ORDER BY 1 LIMIT 0'), []);
  assert.deepEqual(await execute('SELECT DISTINCT 10 / n FROM (VALUES (2), (2), (1), (0)) t(n) OFFSET 1 LIMIT 1'),
    [[10n]]);
  await assert.rejects(execute(sql + ' ORDER BY 1 LIMIT 1'), /Division by zero/);
});

test('EXPLAIN distinguishes bounded ordering from full sorting', async () => {
  for (const sql of [
    'SELECT id FROM scores ORDER BY score OFFSET 3 LIMIT 2',
    'VALUES 3, 2, 1 ORDER BY 1 OFFSET 3 ROWS FETCH NEXT 2 ROWS ONLY',
  ]) {
    assert.match(String((await execute('EXPLAIN ' + sql))[0]?.[0]), /TopN\[5\]/);
  }
  for (const sql of [
    'SELECT DISTINCT score FROM scores ORDER BY score LIMIT 2',
    'SELECT id FROM scores ORDER BY score',
    'VALUES 3, 2, 1 ORDER BY 1 FETCH FIRST ROW WITH TIES',
  ]) {
    assert.match(String((await execute('EXPLAIN ' + sql))[0]?.[0]), /\bSort\b/);
  }
});
