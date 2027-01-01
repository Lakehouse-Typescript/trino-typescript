import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager, LocalWorker, MemoryConnector, QueryEngine, QueryManager, type ArrowTable } from '../src/index.js';

const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };
const min = -(1n << 63n);
const max = (1n << 63n) - 1n;

function arrow(...fields: [string, unknown, unknown[], boolean?][]): ArrowTable {
  return {
    numRows: fields[0]?.[2].length ?? 0,
    schema: { fields: fields.map(([name, type, , nullable = false]) => ({ name, type, nullable })) },
    getChildAt(index) {
      const values = fields[index]?.[2];
      return values ? { length: values.length, get: (i) => values[i] } : null;
    },
  };
}

function manager(memory: MemoryConnector, pageSize = 3) {
  return new QueryManager(new QueryEngine(new CatalogManager().register('memory', memory)), pageSize);
}

test('Arrow columns retain order, nulls, repeated rows and signed IDs through a paged ledger join', async () => {
  const memory = new MemoryConnector(2);
  const cities = ['Berlin', 'Berlin', '東京', 'Zürich'];
  const sales = arrow(
    ['trip_id', 'int64', [min, min, min, max]],
    ['cents', 'int64', [9007199254740993n, 9007199254740993n, null, 42n], true],
    ['City', 'utf8', cities],
  );
  let lookups = 0;
  const handle = memory.registerArrow('default', 'sales', {
    ...sales,
    getChildAt(i) { lookups++; return sales.getChildAt(i); },
  });
  assert.equal(lookups, 3);
  assert.deepEqual(handle.columns, [
    { name: 'trip_id', type: 'bigint', nullable: false },
    { name: 'cents', type: 'bigint', nullable: true },
    { name: 'City', type: 'varchar', nullable: false },
  ]);
  cities.fill('changed');
  const i64 = { typeId: 2, isSigned: true, bitWidth: 64 };
  memory.registerArrow('default', 'credits', arrow(
    ['city', { typeId: -1, dictionary: { typeId: 5 } }, ['Berlin', '東京', 'Zürich']],
    ['trip_id', i64, [min, min, -1n]],
    ['refund', i64, [4n, null, 5n], true],
  ));
  const sql = `SELECT s.city, count(*), count(c.refund), sum(s.cents), sum(c.refund)
    FROM sales s LEFT JOIN credits c ON s.city = c.city AND s.trip_id = c.trip_id
    GROUP BY s.city ORDER BY s.city`;
  const pages = await Array.fromAsync(manager(memory, 1).pages(sql, session, { integers: 'bigint' }));
  assert.equal(pages.at(-1)?.error, undefined);
  assert.equal(pages.at(-1)?.state, 'FINISHED');
  assert.deepEqual(pages.map((page) => page.data.length), [1, 1, 1, 0]);
  assert.deepEqual(pages.flatMap((page) => page.data), [
    ['Berlin', 2n, 2n, 18014398509481986n, 8n],
    ['Zürich', 1n, 0n, 42n, null],
    ['東京', 1n, 0n, null, null],
  ]);
  const ids = await manager(memory, 5).submit('SELECT trip_id FROM sales ORDER BY trip_id', session);
  assert.deepEqual(ids.data, [[min], [min], [min], [max]]);
});

test('empty Arrow tables retain their schema, and binary buffers belong to the registered snapshot', async () => {
  const memory = new MemoryConnector();
  const empty = memory.registerArrow('default', 'empty', arrow(['key', 'int64', [], true]));
  assert.deepEqual(empty.columns, [{ name: 'key', type: 'bigint', nullable: true }]);
  assert.deepEqual(await memory.getSplits(empty), []);
  const binary = Buffer.from([10, 20]);
  memory.registerArrow('default', 'scalars', arrow(
    ['payload', { typeId: 4 }, [binary]], ['ok', 'bool', [false]], ['ratio', 'float32', [0.25]],
    ['amount', { typeId: 3, precision: 2 }, [1]], ['small', 'int8', [-128]],
    ['medium', 'uint8', [255]], ['wide', 'uint16', [65535]],
    ['large_num', 'uint32', [4294967295]], ['unsigned_num', 'uint64', [(1n << 64n) - 1n]],
    ['missing', 'null', [null], true],
  ));
  binary.fill(0);
  const page = await manager(memory).submit('SELECT * FROM scalars', session, { integers: 'bigint' });
  assert.equal(page.error, undefined);
  assert.deepEqual(page.data, [['ChQ=', false, 0.25, 1, -128n, 255n, 65535n, 4294967295n, '18446744073709551615', null]]);
});

test('Arrow field names are own properties even when they shadow Object members', async () => {
  const memory = new MemoryConnector();
  memory.registerArrow('default', 'special', arrow(
    ['__proto__', 'utf8', ['text']], ['constructor', 'bool', [false]], ['toString', 'int64', [4n]],
  ));
  const page = await manager(memory).submit('SELECT * FROM special', session);
  assert.equal(page.error, undefined);
  assert.deepEqual(page.data, [['text', false, 4]]);
});

test('invalid Arrow input leaves the catalog unchanged and never overwrites registered data', async () => {
  const memory = new MemoryConnector();
  const valid = arrow(['id', 'int64', [1n]]);
  const failures: [ArrowTable, RegExp][] = [
    [{ ...valid, numRows: -1 }, /row count/],
    [arrow(['', 'int64', [1n]]), /name/],
    [arrow(['id', 'int64', [1n]], ['ID', 'int32', [1]]), /Duplicate Arrow column ID/],
    [arrow(['at', { kind: 'timestamp', unit: 'ns' }, []]), /Unsupported Arrow type for column at/],
    [{ ...valid, getChildAt: () => null }, /vector/],
    [arrow(['a', 'bool', [true]], ['b', 'int64', []]), /vector for column b/],
    [arrow(['id', 'int64', [1n, null]]), /id at row 1/],
    [arrow(['id', 'int64', [undefined], true]), /id at row 0/],
    [arrow(['id', 'int64', [2 ** 53]]), /id at row 0/],
    [arrow(['id', 'int64', [max + 1n]]), /id at row 0/],
    [arrow(['id', 'int64', [min - 1n]]), /id at row 0/],
    [arrow(['id', 'uint8', [-1]]), /id at row 0/],
    [arrow(['id', 'uint16', [65536]]), /id at row 0/],
    [arrow(['city', 'utf8', [true]]), /city at row 0/],
    [arrow(['amt', { kind: 'decimal', precision: 38, scale: -1 }, []]), /Unsupported Arrow type/],
    [arrow(['amt', { kind: 'decimal', precision: 4, scale: 39 }, []]), /Unsupported Arrow type/],
    [arrow(['amt', { kind: 'decimal', precision: 2, scale: 1 }, [100n]]), /amt at row 0/],
    [arrow(['amt', { kind: 'decimal', precision: 2, scale: 1 }, [-100n]]), /amt at row 0/],
    [arrow(['amt', { typeId: 7, bitWidth: 128, precision: 9, scale: 1 }, [Uint32Array.of(1)]]), /amt at row 0/],
  ];
  for (const [table, error] of failures) {
    assert.throws(() => memory.registerArrow('new_schema', 'bad', table), error);
    assert.equal(await memory.getTable('new_schema', 'bad'), undefined);
  }
  assert.deepEqual(await memory.listSchemas(), ['default']);
  const handle = memory.registerArrow('default', 'items', valid);
  const unread = { ...valid, getChildAt(): never { throw new Error('read'); } };
  assert.throws(() => memory.registerArrow('default', 'ITEMS', unread), /already registered/);
  assert.equal(await memory.getTable('default', 'items'), handle);
  memory.beginTransaction('readonly', true);
  const tx = memory.getTransactionConnector('readonly') as MemoryConnector;
  assert.throws(() => tx.registerArrow('default', 'more', unread), /read.only/i);
});

test('row registration rebinds reordered, mixed-case and missing keys without losing the first match', async () => {
  const memory = new MemoryConnector();
  memory.registerTable('default', 'mixed', [
    { id: 1, label: 'a' },
    { id: 2, label: 'b' },
    { LABEL: 'c', ID: 3 },
    { id: 4 },
    { id: 5, ID: 50, label: 'e' },
    { ID: 6, id: 60, label: 'f' },
  ], [{ name: 'id', type: 'bigint', nullable: false }, { name: 'label', type: 'varchar', nullable: true }]);
  const page = await manager(memory, 10).submit('SELECT * FROM mixed ORDER BY id', session);
  assert.deepEqual(page.data, [[1, 'a'], [2, 'b'], [3, 'c'], [4, null], [5, 'e'], [6, 'f']]);
});

test('a multi-split ledger agrees across local, custom and partitioned joins with residual filters', async () => {
  const memory = new MemoryConnector(127);
  const sales = Array.from({ length: 4097 }, (_, i) => ({
    city: ['A', 'B', 'C', 'D'][i % 4]!,
    id: i < 4 ? min : i < 8 ? max : 9007199254740993n + BigInt(Math.floor(i / 4)),
    bucket: BigInt(Math.floor(i / 64)),
    cents: i % 4 === 2 ? null : i === 0 ? 9007199254740993n : BigInt(i),
  }));
  const credits = sales.flatMap(({ city, id }, i) => {
    if (i % 3 !== 0) { return []; }
    const credit = { city, id, refund: i % 5 === 1 ? null : BigInt(i % 7), active: i % 11 !== 0 };
    return i % 13 === 0 ? [credit, credit] : [credit];
  });
  const expected = new Map<string, { city: string; bucket: bigint; trips: bigint; claims: bigint; gross: bigint | null }>();
  const byId = new Map<bigint, typeof credits>();
  for (const row of credits) {
    if (!row.active) { continue; }
    const matches = byId.get(row.id) ?? [];
    matches.push(row);
    byId.set(row.id, matches);
  }
  for (const { city, id, bucket, cents } of sales) {
    if (bucket >= 64n) { continue; }
    const key = city + bucket;
    const group = expected.get(key) ?? { city, bucket, trips: 0n, claims: 0n, gross: null };
    const matches = (byId.get(id) ?? []).filter((credit) => credit.city === city);
    const multiplicity = BigInt(Math.max(1, matches.length));
    group.trips += multiplicity;
    group.claims += BigInt(matches.filter((credit) => credit.refund !== null).length);
    if (cents !== null) { group.gross = (group.gross ?? 0n) + cents * multiplicity; }
    expected.set(key, group);
  }
  memory.registerArrow('default', 'sales', arrow(
    ['city', 'utf8', sales.map((r) => r.city)], ['id', 'int64', sales.map((r) => r.id)],
    ['bucket', 'int64', sales.map((r) => r.bucket)], ['cents', 'int64', sales.map((r) => r.cents), true],
  ));
  memory.registerArrow('default', 'credits', arrow(
    ['id', 'int64', credits.map((r) => r.id)], ['city', 'utf8', credits.map((r) => r.city)],
    ['refund', 'int64', credits.map((r) => r.refund), true], ['active', 'bool', credits.map((r) => r.active)],
  ));
  const sql = `SELECT s.city, s.bucket, count(*), count(c.refund), sum(s.cents)
    FROM (SELECT city, id, bucket, cents FROM sales WHERE bucket < CAST(64 AS BIGINT)) s
    LEFT JOIN credits c ON s.city = c.city AND s.id = c.id AND c.active
    GROUP BY s.city, s.bucket ORDER BY s.bucket, s.city`;
  const catalogs = new CatalogManager().register('memory', memory);
  const custom = new LocalWorker('custom', catalogs);
  const join = custom.executePartitionedJoin.bind(custom);
  let calls = 0;
  custom.executePartitionedJoin = (...args) => { calls++; return join(...args); };
  for (const workers of [undefined, [custom], [new LocalWorker('a', catalogs), new LocalWorker('b', catalogs)]]) {
    const queries = new QueryManager(new QueryEngine(catalogs, workers), 17);
    const pages = await Array.fromAsync(queries.pages(sql, session, { integers: 'bigint' }));
    assert.equal(pages.at(-1)?.error, undefined);
    assert.equal(pages.at(-1)?.state, 'FINISHED');
    assert.equal(pages.at(-1)?.stats.completedSplits, Math.ceil(sales.length / 127) + Math.ceil(credits.length / 127));
    assert.deepEqual(pages.flatMap((p) => p.data), Array.from(expected.values(), (g) => [g.city, g.bucket, g.trips, g.claims, g.gross]));
  }
  assert.equal(calls, 1);
});

test('local FULL JOIN USING keeps both null keys, repeated matches and the unmatched right key', async () => {
  const memory = new MemoryConnector();
  memory.registerArrow('default', 'a', arrow(['id', 'int64', [min, null, 4n], true], ['a', 'utf8', ['a', 'x', 'b']]));
  memory.registerArrow('default', 'b', arrow(['id', 'int64', [4n, 4n, max, null], true], ['b', 'utf8', ['c', 'd', 'e', 'y']]));
  const result = await manager(memory, 10).submit(
    'SELECT id, a.a, b.b FROM a FULL JOIN b USING (id) ORDER BY id, a.a, b.b', session, { integers: 'bigint' },
  );
  assert.equal(result.error, undefined);
  assert.deepEqual(result.data, [
    [min, 'a', null], [4n, 'b', 'c'], [4n, 'b', 'd'], [max, null, 'e'], [null, 'x', null], [null, null, 'y'],
  ]);
});

test('column statistics stay available on demand and describe the original snapshot', async () => {
  const memory = new MemoryConnector();
  const table = memory.registerArrow('default', 'events', arrow(
    ['city', 'utf8', ['東京', '東京', null], true], ['id', 'int64', [min, max, null], true],
  ));
  const stats = await memory.getTableStatistics(table);
  assert.equal(stats?.rowCount, 3);
  const queries = manager(memory, 10);
  assert.equal((await queries.submit('ANALYZE events', session)).error, undefined);
  const report = await queries.submit('SHOW STATS FOR events', session);
  assert.deepEqual(report.data, [
    ['city', 12, 1, 1 / 3, null, null, null],
    ['id', null, 2, 1 / 3, null, String(min), String(max)],
    [null, null, null, null, 3, null, null],
  ]);
  memory.dropTable('default', 'events', false);
  memory.registerArrow('default', 'events', arrow(['id', 'int64', [1n]]));
  assert.deepEqual(stats?.columnStatistics?.id, {
    distinctValuesCount: 2, nullsFraction: 1 / 3, lowValue: String(min), highValue: String(max),
  });
  assert.equal(stats?.columnStatistics?.city?.dataSizeBytes, 12);
  assert.equal(stats?.columnStatistics, stats?.columnStatistics);
});

test('coordinator groups and worker partials agree on ordered, distinct and empty aggregate inputs', async () => {
  const memory = new MemoryConnector(2);
  memory.registerArrow('default', 'items', arrow(
    ['id', 'int64', [min, max, min, min, max]],
    ['name', 'utf8', ['b', 'z', null, 'b', 'x'], true],
    ['price', 'int64', [20n, null, 2n, 3n, null], true],
  ));
  const queries = manager(memory, 10);
  for (const from of ['items', '(SELECT * FROM items) t']) {
    const query = `SELECT id, count(DISTINCT name), sum(price), array_agg(name ORDER BY name)
      FROM ${from} GROUP BY id HAVING count(*) > 1 ORDER BY id`;
    const result = await queries.submit(query, session, { integers: 'bigint' });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.data, [[min, 1n, 25n, ['b', 'b', null]], [max, 2n, null, ['x', 'z']]]);
    const empty = await queries.submit(`SELECT count(*), sum(price) FROM ${from} WHERE id = 0`, session);
    assert.deepEqual(empty.data, [[0, null]]);
  }
});

test('logical run values retain wide integers and nulls across Trino pages', async () => {
  const memory = new MemoryConnector(2);
  const runs = { kind: 'runEndEncoded', fields: [{ type: 'int32', nullable: false }, { type: 'int64' }] };
  memory.registerArrow('default', 'events', arrow(['id', runs, [max, max, null, min], true]));
  const pages = await Array.fromAsync(manager(memory, 1).pages(
    'SELECT id FROM events ORDER BY id NULLS LAST', session, { integers: 'bigint' },
  ));
  assert.equal(pages.at(-1)?.error, undefined);
  assert.deepEqual(pages.flatMap(page => page.data), [[min], [max], [max], [null]]);
});

test('Arrow decimals preserve 38 digits, sign, scale and nulls through SQL', async () => {
  const memory = new MemoryConnector();
  const amount = { kind: 'decimal', precision: 38, scale: 9 };
  const cents = { typeId: 7, precision: 20, scale: 2, bitWidth: 128 };
  const runs = { kind: 'runEndEncoded', fields: [{ type: 'int32', nullable: false }, { type: amount }] };
  const handle = memory.registerArrow('default', 'amounts', arrow(
    ['amount', runs, [-12345678901234567890123456789123456789n, 1n, null], true],
    ['cents', { typeId: -1, dictionary: cents }, [
      Uint32Array.of(0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff), Uint32Array.of(1, 1, 0, 0), null,
    ], true],
    ['hundreds', { kind: 'decimal', precision: 3, scale: -2 }, [12n, -999n, 0n]],
    ['fraction', { kind: 'decimal', precision: 2, scale: 4 }, [1n, 99n, 0n]],
  ));
  assert.deepEqual(handle.columns.map(column => column.type),
    ['decimal(38,9)', 'decimal(20,2)', 'decimal(5,0)', 'decimal(4,4)']);
  const page = await manager(memory).submit('SELECT * FROM amounts ORDER BY amount NULLS LAST', session);
  assert.equal(page.error, undefined);
  assert.deepEqual(page.data, [
    ['-12345678901234567890123456789.123456789', '-0.01', '1200', '0.0001'],
    ['0.000000001', '42949672.97', '-99900', '0.0099'],
    [null, null, '0', '0.0000'],
  ]);
});
