import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTrinoServer } from '../src/server.js';
import { parseProtocolJson, stringifyProtocolJson } from '../src/protocol/json.js';
import { coerceNestedValue, mapType, arrayType, rowType } from '../src/sql/complex.js';

test('the worker protocol preserves floating point special values', () => {
  const values = [NaN, Infinity, -Infinity, -0, 0, 1.25];
  const restored = parseProtocolJson<number[]>(stringifyProtocolJson(values));
  assert.equal(restored.length, values.length);
  values.forEach((value, index) => assert.ok(Object.is(restored[index], value)));
});

test('the worker protocol round trips nested values', () => {
  const type = mapType('varchar', arrayType(rowType([{ type: 'double' }, { type: 'bigint' }])));
  const value = coerceNestedValue([['a', [[-0, 9223372036854775807n], [Infinity, null]]]], type);
  assert.deepEqual(parseProtocolJson(stringifyProtocolJson(value)), value);
});

test('the client protocol preserves large integers and signed zero', async () => {
  const server = createTrinoServer({ host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/statement`, {
      method: 'POST',
      headers: { 'x-trino-user': 'fixture' },
      body: "SELECT 9223372036854775807, ARRAY[-9223372036854775808], -0e0, REAL '1.2'",
    });
    const body = await response.text();
    assert.match(body, /9223372036854775807/);
    assert.match(body, /-9223372036854775808/);
    assert.match(body, /-0\.0/);
    assert.match(body, /1\.2\]/);
    assert.doesNotMatch(body, /1\.200000047/);
  } finally {
    await server.close();
  }
});

test('statement pages report a node count and pair data with column metadata', async (t) => {
  const server = createTrinoServer({ host: '127.0.0.1', port: 0 });
  await server.listen();
  t.after(() => server.close());
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== 'string');
  for (const sql of ['SELECT 1 WHERE false', 'SELECT missing_column']) {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/statement`, {
      method: 'POST', headers: { 'x-trino-user': 'fixture' }, body: sql,
    });
    const page = await response.json() as { stats: { nodes: number }; columns?: unknown[]; data?: unknown[]; error?: unknown };
    assert.ok(Number.isInteger(page.stats.nodes));
    if (sql.includes('missing_column')) {
      assert.ok(page.error);
      assert.equal(page.columns, undefined);
      assert.equal(page.data, undefined);
    } else {
      assert.equal(page.columns?.length, 1);
      assert.deepEqual(page.data, []);
    }
  }
});
