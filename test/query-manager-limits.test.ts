import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { QueryCapacityError, QueryManager } from '../src/query-manager.js';
import type { TrinoValue } from '../src/types.js';

const session = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };

function withRows(rows: AsyncIterable<readonly TrinoValue[]>): QueryEngine {
  const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
  const prepare = engine.prepare.bind(engine);
  engine.prepare = async (...args) => ({ ...await prepare(...args), rows });
  return engine;
}

test('protocol conversion releases the suspended row source and keeps the original error', async () => {
  let closed = 0;
  async function* rows(): AsyncGenerator<readonly TrinoValue[]> {
    try {
      yield [{ kind: 'map', type: 'map(varchar,bigint)', entries: [['x', 1n], ['x', 2n]] }];
    } finally {
      closed++;
      throw new Error('cleanup');
    }
  }
  const manager = new QueryManager(withRows(rows()));
  const page = await manager.submit('SELECT 1', session);
  assert.equal(page.state, 'FAILED');
  assert.match(page.error!.message, /same client protocol representation/);
  assert.equal(closed, 1);
  assert.equal(manager.cancel(page.queryId), false);
  await assert.rejects(manager.fetchPage(page.queryId, 1), /has no page 1/);
  assert.strictEqual(await manager.fetchPage(page.queryId, 0), page);
});

test('a terminal page can be retried but has no successor, including after a prepare error', async () => {
  const manager = new QueryManager(new QueryEngine(new CatalogManager().register('memory', new MemoryConnector())));
  for (const [sql, state] of [['SELECT 1', 'FINISHED'], ['SELECT * FROM missing', 'FAILED']] as const) {
    const page = await manager.submit(sql, session);
    assert.equal(page.state, state);
    assert.equal(page.nextPage, undefined);
    assert.strictEqual(await manager.fetchPage(page.queryId, 0), page);
    await assert.rejects(manager.fetchPage(page.queryId, 1), /has no page 1/);
    await assert.rejects(manager.fetchPage(page.queryId, page.nextPage!), /has no page undefined/);
    assert.strictEqual(await manager.fetchPage(page.queryId, 0), page);
  }
});

test('only submit can publish page zero while preparation is pending', async () => {
  const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
  const prepare = engine.prepare.bind(engine);
  const started = Promise.withResolvers<string>();
  const finish = Promise.withResolvers<void>();
  engine.prepare = async (...args) => {
    const plan = await prepare(...args);
    started.resolve(args[3]);
    await finish.promise;
    return plan;
  };
  const manager = new QueryManager(engine);
  const submitted = manager.submit('SELECT 1', session);
  const id = await started.promise;
  try {
    await assert.rejects(manager.fetchPage(id, 0), /has no page 0/);
    assert.equal(manager.cancel(id), true);
    await assert.rejects(manager.fetchPage(id, 0), /has no page 0/);
  } finally {
    finish.resolve();
  }
  const page = await submitted;
  assert.equal(page.state, 'CANCELED');
  assert.strictEqual(await manager.fetchPage(id, 0), page);
  await assert.rejects(manager.fetchPage(id, 1), /has no page 1/);
});

test('cancellation completes the previously advertised page exactly once', async () => {
  const manager = new QueryManager(new QueryEngine(new CatalogManager().register('memory', new MemoryConnector())), 1);
  const first = await manager.submit('SELECT 1', session);
  assert.equal(first.nextPage, 1);
  assert.equal(manager.cancel(first.queryId), true);
  const last = await manager.fetchPage(first.queryId, 1);
  assert.equal(last.state, 'CANCELED');
  assert.equal(last.nextPage, undefined);
  assert.strictEqual(await manager.fetchPage(first.queryId, 1), last);
  await assert.rejects(manager.fetchPage(first.queryId, 2), /has no page 2/);
});

test('a retry during an active page read keeps the query running', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers<void>();
  async function* rows() {
    yield [1n];
    await gate.promise;
    yield [2n];
  }
  const manager = new QueryManager(withRows(rows()), 1, 100);
  const first = await manager.submit('SELECT 1', session);
  const pending = manager.fetchPage(first.queryId, 1);
  try {
    assert.strictEqual(await manager.fetchPage(first.queryId, 0), first);
    t.mock.timers.tick(101);
    assert.equal(manager.getState(first.queryId), 'RUNNING');
    gate.resolve();
    assert.deepEqual((await pending).data, [[2]]);
    t.mock.timers.tick(101);
    assert.equal(manager.getState(first.queryId), 'FAILED');
    const timeout = await manager.fetchPage(first.queryId, 2);
    assert.equal(timeout.state, 'FAILED');
    assert.equal(timeout.nextPage, undefined);
    await assert.rejects(manager.fetchPage(first.queryId, 3), /has no page 3/);
  } finally {
    gate.resolve();
    manager.cancel(first.queryId);
  }
});

test('query manager bounds active query retention', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [{ value: 1n }, { value: 2n }], [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const manager = new QueryManager(engine, 1, 60_000, 1, 60_000);

  const active = await manager.submit('SELECT value FROM items', session);
  assert.equal(active.state, 'RUNNING');
  await assert.rejects(manager.submit('SELECT 1', session), QueryCapacityError);

  assert.equal(manager.cancel(active.queryId), true);
  const next = await manager.submit('SELECT 2', session);
  assert.deepEqual(next.data, [[2]]);
  assert.equal(manager.getState(active.queryId), undefined);
});

test('a page retry keeps the last four consecutive pages available', async () => {
  const connector = new MemoryConnector();
  connector.registerTable('default', 'items', [1n, 2n, 3n, 4n, 5n].map((value) => ({ value })), [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const manager = new QueryManager(engine, 1);
  const first = await manager.submit('SELECT value FROM items ORDER BY value', session);
  const id = first.queryId;
  try {
    const second = await manager.fetchPage(id, 1);
    await manager.fetchPage(id, 2);
    await manager.fetchPage(id, 3);
    assert.strictEqual(await manager.fetchPage(id, 0), first);
    assert.deepEqual((await manager.fetchPage(id, 4)).data, [[5]]);
    await assert.rejects(manager.fetchPage(id, 0), /has no page 0/);
    assert.strictEqual(await manager.fetchPage(id, 1), second);
    assert.equal((await manager.fetchPage(id, 5)).state, 'FINISHED');
    await assert.rejects(manager.fetchPage(id, 1), /has no page 1/);
  } finally {
    manager.cancel(id);
  }
});

test('page iteration keeps exact integers per query and leaves the protocol default intact', async () => {
  const manager = new QueryManager(new QueryEngine(new CatalogManager().register('memory', new MemoryConnector())), 1);
  const sql = `SELECT n, CAST(n AS DOUBLE), ARRAY[n, NULL], ROW(n), MAP(ARRAY['count'], ARRAY[n])
    FROM (VALUES BIGINT '1', BIGINT '9007199254740993') t(n) ORDER BY n`;
  const pages = await Array.fromAsync(manager.pages(sql, session, { integers: 'bigint' }));
  assert.equal(pages.at(-1)?.error, undefined);
  assert.deepEqual(pages.map((page) => page.pageNumber), [0, 1, 2]);
  assert.deepEqual(pages.map((page) => page.state), ['RUNNING', 'RUNNING', 'FINISHED']);
  const rows = pages.flatMap((page) => page.data);
  assert.deepEqual(rows[0]!.slice(0, 4), [1n, 1, [1n, null], [1n]]);
  assert.equal((rows[0]![4] as { count: bigint }).count, 1n);
  assert.equal(rows[1]![0], 9007199254740993n);
  assert.equal(await manager.fetchPage(pages[0]!.queryId, 0), pages[0]);
  const defaults = await Array.fromAsync(manager.pages(sql, session));
  assert.equal(defaults[0]!.data[0]![0], 1);
  assert.equal(defaults[1]!.data[0]![0], 9007199254740993n);
});

test('stopping page iteration cancels an unfinished query and a failed query yields its error page', async () => {
  const manager = new QueryManager(new QueryEngine(new CatalogManager().register('memory', new MemoryConnector())), 1);
  let id: string | undefined;
  for await (const page of manager.pages('VALUES 1, 2, 3', session)) {
    id = page.queryId;
    assert.equal(page.state, 'RUNNING');
    break;
  }
  assert.ok(id);
  assert.equal(manager.getState(id), 'CANCELED');
  const failed = await Array.fromAsync(manager.pages('SELECT * FROM missing', session));
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.state, 'FAILED');
  assert.match(failed[0]!.error!.message, /missing/);
});

test('exact integer pages accept safe numeric connector values and flag lost precision', async () => {
  async function* rows(): AsyncGenerator<readonly TrinoValue[]> {
    yield [7, 7];
    yield [2 ** 53, 1.2];
  }
  const manager = new QueryManager(withRows(rows()), 1);
  const pages = await Array.fromAsync(manager.pages('SELECT CAST(1 AS BIGINT), CAST(1 AS DOUBLE)', session, { integers: 'bigint' }));
  assert.deepEqual(pages[0]!.data, [[7n, 7]]);
  assert.equal(pages[1]!.error?.errorName, 'NUMERIC_VALUE_OUT_OF_RANGE');
});

test('stream preserves an empty schema and emits bytes, decimals and integers by position', async () => {
  const queries = new QueryManager(new QueryEngine(new CatalogManager().register('memory', new MemoryConnector())), 1);
  const result = await queries.stream(
    "SELECT BIGINT '9223372036854775807' AS id, DECIMAL '20.40' AS amount, X'00ff' AS raw, null AS missing", session);
  assert.deepEqual(result.columns.map((c) => c.name), ['id', 'amount', 'raw', 'missing']);
  assert.deepEqual(await Array.fromAsync(result.rows), [[9223372036854775807n, '20.40', Buffer.from([0, 255]), null]]);
  assert.equal(queries.getState(result.queryId), 'FINISHED');
  const empty = await queries.stream('SELECT CAST(NULL AS BIGINT) AS id WHERE false', session);
  assert.deepEqual(empty.columns, [{ name: 'id', type: 'bigint' }]);
  assert.deepEqual(await Array.fromAsync(empty.rows), []);
});

test('stream releases a result before the first read, on early exit and on abort', async () => {
  const queries = new QueryManager(new QueryEngine(new CatalogManager().register('memory', new MemoryConnector())), 1);
  for (const mode of ['close', 'return', 'break', 'abort']) {
    const controller = new AbortController();
    const stream = await queries.stream('VALUES 1, 2, 3', session, { integers: 'bigint', signal: controller.signal });
    assert.equal(queries.getState(stream.queryId), 'RUNNING');
    if (mode === 'close') { stream.close(); }
    if (mode === 'return') { await stream.rows.return!(); }
    if (mode === 'break') {
      for await (const row of stream.rows) {
        assert.deepEqual(row, [1n]);
        break;
      }
    }
    if (mode === 'abort') {
      controller.abort(new Error('reader disconnected'));
      await assert.rejects(stream.rows.next(), /reader disconnected/);
    }
    assert.equal(queries.getState(stream.queryId), 'CANCELED');
    stream.close();
    assert.equal((await stream.rows.next()).done, true);
  }
});

test('stream reports errors before and during iteration', async () => {
  async function* failingRows(): AsyncGenerator<readonly TrinoValue[]> {
    yield [1n];
    throw new Error('scan failed');
  }
  const queries = new QueryManager(withRows(failingRows()), 1);
  await assert.rejects(queries.stream('SELECT * FROM missing', session), /missing/);
  const result = await queries.stream('SELECT 1', session);
  assert.deepEqual((await result.rows.next()).value, [1]);
  await assert.rejects(result.rows.next(), /scan failed/);
  assert.equal(queries.getState(result.queryId), 'FAILED');
});

test('aborting a pending stream reaches the engine and frees capacity', async () => {
  const engine = new QueryEngine(new CatalogManager());
  const prepare = engine.prepare.bind(engine);
  const started = Promise.withResolvers<void>();
  engine.prepare = async (sql, context, signal, id) => {
    if (sql !== 'slow') { return prepare(sql, context, signal, id); }
    started.resolve();
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const queries = new QueryManager(engine, 1, 1000, 1);
  const controller = new AbortController();
  const pending = queries.stream('slow', session, { signal: controller.signal });
  await started.promise;
  controller.abort(new Error('client left'));
  await assert.rejects(pending, /client left/);
  await assert.rejects(queries.stream('slow', session, { signal: controller.signal }), /client left/);
  const next = await queries.stream('VALUES 1', session);
  assert.deepEqual(await Array.fromAsync(next.rows), [[1]]);
});
