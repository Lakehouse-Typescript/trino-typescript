import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defineSchema, optional, required, RestCatalog } from 'iceberg-typescript';
import { SQLiteCatalog } from 'iceberg-typescript/catalog-sql';
import { createIcebergRestHandler } from 'iceberg-typescript/server';
import { decodeVariant as decodeIcebergVariant, encodeVariant as encodeIcebergVariant, type Variant as IcebergVariant } from 'iceberg-typescript/variant';
import { CatalogManager } from '../src/connectors/connector.js';
import { IcebergRestConnector } from '../src/connectors/iceberg-rest.js';
import { QueryEngine } from '../src/execution/engine.js';
import { RemoteWorker, type Worker } from '../src/execution/worker.js';
import type { TrinoValue } from '../src/types.js';
import { createTrinoWorkerServer } from '../src/worker-server.js';

test('Iceberg REST tables support SQL reads, writes, and schema evolution', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'trino-iceberg-'));
  let closeStore = () => {};
  t.after(async () => {
    try {
      closeStore();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const store = await SQLiteCatalog.open(join(directory, 'catalog.db'), { warehouse: join(directory, 'warehouse') });
  closeStore = () => store.close();
  const handler = createIcebergRestHandler(store, { allowUnauthenticated: true });
  const catalog = await RestCatalog.connect('http://iceberg.test', {
    fetch: (input, init) => handler(new Request(input, init)),
    allowLocalFileIO: true,
  });
  await catalog.createNamespace(['sales']);
  const connector = new IcebergRestConnector(catalog);
  const catalogs = new CatalogManager().register('iceberg', connector);
  const engine = new QueryEngine(catalogs);
  let queryId = 0;
  const execute = async (sql: string, queryEngine = engine) => {
    const query = await queryEngine.prepare(sql, {
      user: 'test', catalog: 'iceberg', schema: 'sales', properties: {},
    }, new AbortController().signal, `iceberg-${queryId++}`, Date.now());
    const rows: (readonly TrinoValue[])[] = [];
    for await (const row of query.rows) rows.push(row);
    return { rows, columns: query.columns, updateCount: query.updateCount };
  };

  await t.test('nested values and exact decimals round-trip through files', async () => {
    await execute('CREATE TABLE orders (id BIGINT, name VARCHAR, amount DECIMAL(20, 4), day DATE, nums ARRAY(BIGINT), attrs MAP(VARCHAR, BIGINT), detail ROW(code VARCHAR, n BIGINT))');
    const inserted = await execute(`INSERT INTO orders VALUES
      (1, 'alpha', DECIMAL '1234567890123456.1234', DATE '2024-02-29', ARRAY[1, 2], MAP(ARRAY['a'], ARRAY[3]), ROW('x', 4)),
      (2, 'beta', DECIMAL '-0.0001', DATE '1969-12-31', ARRAY[3], MAP(ARRAY['b'], ARRAY[4]), ROW('y', 5))`);
    assert.equal(inserted.updateCount, 2);
    const result = await execute(`SELECT id, name, CAST(amount AS VARCHAR), CAST(day AS VARCHAR),
      nums[1], element_at(attrs, 'a'), detail.code, detail.n FROM orders ORDER BY id`);
    assert.deepEqual(result.rows, [
      [1n, 'alpha', '1234567890123456.1234', '2024-02-29', 1n, 3n, 'x', 4n],
      [2n, 'beta', '-0.0001', '1969-12-31', 3n, null, 'y', 5n],
    ]);
  });

  await t.test('direct scans request only the physical columns used by each worker', async (t) => {
    const table = await catalog.createTable({ namespace: ['sales'], name: 'receipts' }, defineSchema([
      required('Id', 'long'), optional('amount', 'decimal(24,4)'), optional('Region', 'string'),
      optional('payload', 'binary'), optional('clock', 'timestamp'), optional('__proto__', 'string'),
    ]), { formatVersion: 2 });
    t.after(async () => { await execute('DROP TABLE receipts'); });
    const id = 9007199254740993n;
    const amount = '12345678901234567890.1234';
    await table.append([
      { Id: id, amount, Region: 'north', payload: Uint8Array.of(0, 255), clock: 1n, ['__proto__']: 'written' },
      { Id: id + 1n, amount: null, Region: 'north', payload: null, clock: -1n, ['__proto__']: null },
      { Id: id + 2n, amount, Region: 'south', payload: null, clock: 0n, ['__proto__']: null },
    ]);
    const requested: string[][] = [];
    class ObservedConnector extends IcebergRestConnector {
      override readSplit(...args: Parameters<IcebergRestConnector['readSplit']>) {
        requested.push(args[2].map(({ name }) => name));
        return super.readSplit(...args);
      }
    }
    const reader = new QueryEngine(new CatalogManager().register('iceberg', new ObservedConnector(catalog)));
    const scan = async (sql: string, fields: string[]) => {
      requested.length = 0;
      const result = await execute(sql, reader);
      assert.ok(requested.length > 0);
      for (const columns of requested) assert.deepEqual(columns, fields);
      return result.rows;
    };
    assert.deepEqual(await scan(`SELECT a.id, CAST(amount AS VARCHAR) FROM receipts a
      WHERE a.region = 'north' ORDER BY clock`, ['Id', 'amount', 'Region', 'clock']),
    [[id + 1n, null], [id, amount]]);
    assert.deepEqual(await scan('SELECT count(*) FROM receipts', []), [[3n]]);
    assert.deepEqual(await scan(`SELECT region, count(amount) FILTER (WHERE clock <= TIMESTAMP '1970-01-01 00:00:00.000000') FROM receipts
      GROUP BY region ORDER BY region`, ['amount', 'Region', 'clock']), [['north', 0n], ['south', 1n]]);
    assert.deepEqual(await scan('SELECT "__proto__" FROM receipts WHERE id = ' + id, ['Id', '__proto__']), [['written']]);
    await execute(`INSERT INTO receipts (id, "__proto__") VALUES (42, 'inserted')`);
    assert.deepEqual(await scan('SELECT "__proto__" FROM receipts WHERE id = 42', ['Id', '__proto__']), [['inserted']]);
    await execute(`UPDATE receipts SET "__proto__" = 'changed' WHERE id = 42`);
    assert.deepEqual(await scan('SELECT "__proto__" FROM receipts WHERE id = 42', ['Id', '__proto__']), [['changed']]);
  });

  await t.test('temporal values retain microseconds and instants', async () => {
    await execute('CREATE TABLE clocks (d DATE, t TIME(6), ts TIMESTAMP(6), tz TIMESTAMP(6) WITH TIME ZONE, u UUID, bytes VARBINARY)');
    await execute(`INSERT INTO clocks VALUES (
      DATE '1969-12-31', TIME '12:34:56.123456', TIMESTAMP '1969-12-31 23:59:59.123456',
      TIMESTAMP '2024-03-31 01:30:00.123456 Europe/Berlin',
      CAST('123e4567-e89b-12d3-a456-426614174000' AS UUID), X'00FF10')`);
    assert.deepEqual((await execute(`SELECT CAST(d AS VARCHAR), CAST(t AS VARCHAR), CAST(ts AS VARCHAR),
      tz = TIMESTAMP '2024-03-31 00:30:00.123456 UTC', CAST(u AS VARCHAR), to_hex(bytes) FROM clocks`)).rows,
    [['1969-12-31', '12:34:56.123456', '1969-12-31 23:59:59.123456', true,
      '123e4567-e89b-12d3-a456-426614174000', '00FF10']]);
    await execute('DROP TABLE clocks');
  });

  await t.test('version 3 timestamps retain nanoseconds', async () => {
    await execute(`CREATE TABLE clocks_ns (ts TIMESTAMP(9), tz TIMESTAMP(9) WITH TIME ZONE)
      WITH (format_version = 3)`);
    await execute(`INSERT INTO clocks_ns VALUES (
      TIMESTAMP '1969-12-31 23:59:59.123456789', TIMESTAMP '2024-03-31 01:30:00.123456789 Europe/Berlin')`);
    assert.deepEqual((await execute(`SELECT CAST(ts AS VARCHAR),
      tz = TIMESTAMP '2024-03-31 00:30:00.123456789 UTC' FROM clocks_ns`)).rows,
    [['1969-12-31 23:59:59.123456789', true]]);
    await execute('DROP TABLE clocks_ns');
  });

  await t.test('version 3 variants retain values and SQL nulls', async () => {
    await execute('CREATE TABLE variants (id BIGINT, v VARIANT, nested ARRAY(VARIANT)) WITH (format_version = 3)');
    await execute(`INSERT INTO variants VALUES
      (1, CAST(JSON '{"x":"hello","n":[1,null,true]}' AS VARIANT), ARRAY[CAST(DECIMAL '1234567890123456.1234' AS VARIANT)]),
      (2, CAST(JSON 'null' AS VARIANT), ARRAY[CAST(42 AS VARIANT)]),
      (3, NULL, NULL)`);
    assert.deepEqual((await execute(`SELECT id, CAST(v['x'] AS VARCHAR), CAST(v['n'][1] AS BIGINT),
      variant_is_null(v['n'][2]), CAST(nested[1] AS DECIMAL(20, 4)) = DECIMAL '1234567890123456.1234'
      FROM variants WHERE id = 1`)).rows, [[1n, 'hello', 1n, true, true]]);
    assert.deepEqual((await execute('SELECT id, v IS NULL, variant_is_null(v) FROM variants WHERE id > 1 ORDER BY id')).rows,
      [[2n, false, true], [3n, true, null]]);
    const icebergTable = await catalog.loadTable({ namespace: ['sales'], name: 'variants' });
    let decoded = false;
    for await (const row of icebergTable.scan().rows()) {
      if (row.id === 1n) {
        const value = decodeIcebergVariant(row.v as IcebergVariant) as Readonly<Record<string, unknown>>;
        assert.equal(value.x, 'hello');
        decoded = true;
      }
    }
    assert.ok(decoded);
    await icebergTable.append([{ id: 4n, v: encodeIcebergVariant({ external: 'written' }), nested: [] }]);
    assert.deepEqual((await execute(`SELECT CAST(v['external'] AS VARCHAR) FROM variants WHERE id = 4`)).rows,
      [['written']]);
    await execute('DROP TABLE variants');
  });

  await t.test('partition transforms write and scan multiple partitions', async () => {
    await execute(`CREATE TABLE partitioned (id BIGINT, region VARCHAR, d DATE)
      WITH (format_version = 2, partitioning = ARRAY['bucket(id, 4)', 'month(d)', 'region'])`);
    assert.equal((await execute(`INSERT INTO partitioned VALUES
      (1, 'east', DATE '2024-01-01'), (2, 'west', DATE '2024-02-01'),
      (3, 'east', DATE '2024-02-29'), (4, 'west', DATE '2023-12-31')`)).updateCount, 4);
    assert.deepEqual((await execute('SELECT id, region FROM partitioned ORDER BY id')).rows,
      [[1n, 'east'], [2n, 'west'], [3n, 'east'], [4n, 'west']]);
    await execute('DROP TABLE partitioned');
  });

  const original = await connector.getTable('sales', 'orders');
  assert.ok(original);
  const originalId = connector.getTableVersionId(connector.getTableForVersion(original, 'main'));
  assert.equal(typeof originalId, 'bigint');
  const originalSnapshot = (await catalog.loadTable({ namespace: ['sales'], name: 'orders' })).currentSnapshot();
  assert.ok(originalSnapshot);
  const originalTime = new Date(Number(originalSnapshot['timestamp-ms'])).toISOString().replace('T', ' ').replace('Z', ' UTC');

  await t.test('current and historical schemas follow their snapshots', async () => {
    await execute('ALTER TABLE orders ADD COLUMN extra VARCHAR');
    assert.deepEqual((await execute('SELECT id, extra FROM orders ORDER BY id')).rows, [[1n, null], [2n, null]]);
    const historical = await execute(`SELECT * FROM orders FOR VERSION AS OF ${originalId}`);
    assert.equal(historical.columns.length, 7);
    assert.equal(historical.rows.length, 2);
    const asOf = await execute(`SELECT * FROM orders FOR TIMESTAMP AS OF TIMESTAMP '${originalTime}'`);
    assert.equal(asOf.columns.length, 7);
    assert.equal(asOf.rows.length, 2);
    await assert.rejects(execute(`SELECT extra FROM orders FOR VERSION AS OF ${originalId}`), /cannot be resolved/);
    await execute('ALTER TABLE orders RENAME COLUMN extra TO label');
    assert.deepEqual((await execute('SELECT label FROM orders ORDER BY id')).rows, [[null], [null]]);
  });

  await t.test('remote workers read current and historical schemas', async () => {
    const server = createTrinoWorkerServer({ catalogs, host: '127.0.0.1', port: 0 });
    await server.listen();
    try {
      const address = server.httpServer.address();
      assert.ok(address && typeof address !== 'string');
      const remote = new RemoteWorker('iceberg-worker', `http://127.0.0.1:${address.port}/`);
      let tasks = 0;
      const worker: Worker = {
        id: remote.id,
        execute(task, signal) {
          tasks++;
          return remote.execute(task, signal);
        },
      };
      const distributed = new QueryEngine(catalogs, [worker]);
      assert.deepEqual((await execute('SELECT id, label FROM orders ORDER BY id', distributed)).rows,
        [[1n, null], [2n, null]]);
      assert.deepEqual((await execute(`SELECT id, detail.code FROM orders FOR VERSION AS OF ${originalId} ORDER BY id`, distributed)).rows,
        [[1n, 'x'], [2n, 'y']]);
      assert.ok(tasks > 0);
    } finally {
      await server.close();
    }
  });

  await t.test('branch mutations use the current schema and preserve main', async () => {
    await execute('CREATE BRANCH audit IN TABLE orders FROM main');
    const updated = await execute("UPDATE orders @ audit SET name = 'reviewed', label = 'checked' WHERE id = 1");
    assert.equal(updated.updateCount, 1);
    assert.deepEqual((await execute("SELECT id, name, label FROM orders FOR VERSION AS OF 'audit' ORDER BY id")).rows,
      [[1n, 'reviewed', 'checked'], [2n, 'beta', null]]);
    assert.deepEqual((await execute('SELECT id, name, label FROM orders ORDER BY id')).rows,
      [[1n, 'alpha', null], [2n, 'beta', null]]);
    assert.equal((await execute('DELETE FROM orders @ audit WHERE id = 2')).updateCount, 1);
    assert.deepEqual((await execute("SELECT id FROM orders FOR VERSION AS OF 'audit'")).rows, [[1n]]);
    const merged = await execute(`MERGE INTO orders @ audit t
      USING (VALUES (1, 'approved'), (3, 'gamma')) AS s(id, name) ON t.id = s.id
      WHEN MATCHED THEN UPDATE SET name = s.name
      WHEN NOT MATCHED THEN INSERT (id, name) VALUES (s.id, s.name)`);
    assert.equal(merged.updateCount, 2);
    await execute('ALTER BRANCH main IN TABLE orders FAST FORWARD TO audit');
    assert.deepEqual((await execute('SELECT id, name, label FROM orders ORDER BY id')).rows,
      [[1n, 'approved', 'checked'], [3n, 'gamma', null]]);
    await execute('DROP BRANCH audit IN TABLE orders');
  });

  await t.test('CTAS, column changes, and purge use the REST catalog', async () => {
    assert.equal((await execute('CREATE TABLE copy AS SELECT id, name FROM orders')).updateCount, 2);
    assert.deepEqual((await execute('SELECT * FROM copy ORDER BY id')).rows, [[1n, 'approved'], [3n, 'gamma']]);
    assert.equal((await execute('CREATE OR REPLACE TABLE copy AS SELECT id, label FROM orders')).updateCount, 2);
    assert.deepEqual((await execute('SELECT * FROM copy ORDER BY id')).rows, [[1n, 'checked'], [3n, null]]);
    await execute('ALTER TABLE orders DROP COLUMN label');
    await execute('DROP TABLE copy');
    assert.equal(await connector.getTable('sales', 'copy'), undefined);
    assert.deepEqual(await connector.listTables('sales'), ['orders']);
  });
});
