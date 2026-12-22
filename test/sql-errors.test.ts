import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import type { WorkerTask } from '../src/execution/task.js';
import { RemoteWorker } from '../src/execution/worker.js';
import { TrinoSqlError } from '../src/sql/errors.js';
import { createTrinoWorkerServer } from '../src/worker-server.js';

test('SQL error codes survive the worker protocol', async () => {
  const server = createTrinoWorkerServer({ catalogs: new CatalogManager(), host: '127.0.0.1', port: 0 });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const worker = new RemoteWorker('remote', `http://127.0.0.1:${address.port}/`);
    const task: WorkerTask = {
      taskId: 'division',
      source: { kind: 'single' },
      projections: [{
        name: 'result',
        type: 'integer',
        expression: {
          kind: 'binary',
          operator: '/',
          left: { kind: 'literal', value: 10n, type: 'integer' },
          right: { kind: 'literal', value: 0n, type: 'integer' },
        },
      }],
    };
    await assert.rejects(async () => {
      for await (const _row of worker.execute(task, new AbortController().signal)) {
        assert.fail('Expected division to fail');
      }
    }, (error: unknown) => error instanceof TrinoSqlError
      && error.errorName === 'DIVISION_BY_ZERO' && error.errorCode === 8);
  } finally {
    await server.close();
  }
});
