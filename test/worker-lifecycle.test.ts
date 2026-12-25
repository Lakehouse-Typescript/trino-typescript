import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { SplitScheduler } from '../src/execution/scheduler.js';
import type { PartitionedJoinTask } from '../src/execution/task.js';
import { RemoteWorker, type Worker } from '../src/execution/worker.js';
import { createTrinoWorkerServer } from '../src/worker-server.js';

const session = { user: 'test', catalog: 'memory', schema: 'default', properties: {} };
function catalogs() {
  const connector = new MemoryConnector(1);
  connector.registerTable('default', 'items', [5n, 2n, 5n, 9n].map(value => ({ value })), [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  // Every worker has an identical, read-only copy of the four splits.
  return new CatalogManager().register('memory', {
    supportsRemoteExecution: true,
    listSchemas: connector.listSchemas.bind(connector),
    listTables: connector.listTables.bind(connector),
    getTable: connector.getTable.bind(connector),
    getSplits: connector.getSplits.bind(connector),
    readSplit: connector.readSplit.bind(connector),
  });
}
function scan(workers?: Worker[], signal = new AbortController().signal) {
  return new QueryEngine(catalogs(), workers, 2).prepare('SELECT value FROM items', session, signal, 'worker-test');
}
async function values(query: Awaited<ReturnType<typeof scan>>) {
  const result = [];
  for await (const row of query.rows) result.push(row[0]);
  return result.sort();
}

test('two HTTP workers match a local scan and a disconnected worker fails the next scan', async (t) => {
  const workers: RemoteWorker[] = [];
  const servers = [];
  for (const id of ['first', 'second']) {
    const server = createTrinoWorkerServer({ catalogs: catalogs(), host: '127.0.0.1', port: 0 });
    await server.listen();
    servers.push(server);
    t.after(async () => { if (server.httpServer.listening) await server.close(); });
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    workers.push(new RemoteWorker(id, `http://127.0.0.1:${address.port}/`));
  }
  const query = await scan(workers);
  const expected = await values(await scan());
  assert.deepEqual(expected, [2n, 5n, 5n, 9n]);
  assert.deepEqual(await values(query), expected);
  assert.deepEqual(query.progress.workerIds, new Set(['first', 'second']));
  assert.equal(query.progress.completedSplits, 4);
  assert.equal(query.progress.runningSplits, 0);
  await servers[1]!.close();
  const failed = await scan(workers);
  await assert.rejects(values(failed), /fetch failed|ECONNREFUSED|socket/i);
  assert.equal(failed.progress.runningSplits, 0);
  assert.deepEqual(await values(await scan(workers.slice(0, 1))), expected);
});

function blocking(onClose: () => void): Worker {
  return {
    id: 'blocked',
    async *execute(_task, signal) {
      try {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      } finally {
        onClose();
      }
    },
  };
}

for (const failure of ['start', 'prefetch', 'early return'] as const) {
  test(`${failure} releases a blocked sibling and balances the split count`, async () => {
    let closed = false;
    const controller = new AbortController();
    const worker: Worker = {
      id: 'second',
      execute(_task, signal) {
        if (failure === 'start') throw new Error('start failed');
        return (async function* () {
          yield [2n];
          if (failure === 'prefetch') throw new Error('prefetch failed');
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        })();
      },
    };
    const query = await scan([blocking(() => { closed = true; }), worker], controller.signal);
    const rows = query.rows[Symbol.asyncIterator]();
    if (failure === 'start') {
      await assert.rejects(rows.next(), /start failed/);
    } else {
      assert.deepEqual((await rows.next()).value, [2n]);
      if (failure === 'early return') await rows.return?.();
      else {
        await setImmediate();
        await assert.rejects(rows.next(), /prefetch failed/);
      }
    }
    await setImmediate();
    assert.ok(closed);
    assert.equal(controller.signal.aborted, false);
    assert.equal(query.progress.runningSplits, 0);
    assert.equal(query.progress.completedSplits, 0);
  });
}

test('external cancellation wakes a scan even if a worker ignores its signal', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const worker: Worker = {
    id: 'stalled',
    async *execute() {
      await new Promise<void>(() => {});
    },
  };
  const query = await scan([worker], controller.signal);
  const result = values(query);
  await setImmediate();
  assert.equal(query.progress.runningSplits, 2);
  controller.abort();
  assert.deepEqual(await result, []);
  assert.equal(query.progress.runningSplits, 0);
});

test('joining releases blocked workers when a sibling cannot start', async () => {
  let closed = false;
  const slow = blocking(() => { closed = true; });
  const joinWorker: Worker = {
    ...slow,
    async *executePartitionedJoin(_task, signal) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      closed = true;
    },
  };
  const task: PartitionedJoinTask = {
    taskId: 'a', joinType: 'INNER', leftRows: [], rightRows: [], leftKeys: [], rightKeys: [], hashKeys: [],
  };
  const progress = { workerIds: new Set<string>(), totalSplits: 1, runningSplits: 1, completedSplits: 0, spilledBytes: 0 };
  const pool = [joinWorker, { ...slow, id: 'unsupported' }];
  const results = new SplitScheduler(pool).executePartitionedJoin(
    [task, { ...task, taskId: 'b' }], new AbortController().signal, progress, pool,
  );
  await assert.rejects(results[Symbol.asyncIterator]().next(), /does not support partitioned/);
  assert.ok(closed);
  assert.equal(progress.runningSplits, 1);
});
