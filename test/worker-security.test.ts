import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { RemoteWorker } from '../src/execution/worker.js';
import { createTrinoWorkerServer } from '../src/worker-server.js';

test('workers require a token for non-loopback binds and enforce active exchange limits', async () => {
  const catalogs = new CatalogManager();
  assert.throws(
    () => createTrinoWorkerServer({ catalogs, host: '0.0.0.0', port: 0 }),
    /authToken is required/,
  );

  const server = createTrinoWorkerServer({
    catalogs,
    host: '127.0.0.1',
    port: 0,
    authToken: 'shared-secret',
    maxConcurrentExchanges: 1,
  });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}/`;
    const unauthenticated = await fetch(new URL('v1/worker/info', endpoint));
    assert.equal(unauthenticated.status, 401);

    const remote = new RemoteWorker('test-worker', endpoint, 'shared-secret');
    await remote.openExchange('auth-check', 'left');
    await assert.rejects(remote.openExchange('second-exchange', 'left'), /failed: 503/);
    await remote.clearExchange('auth-check');
    const afterControl = await fetch(new URL('v1/worker/info', endpoint), {
      headers: { authorization: 'Bearer shared-secret' },
    });
    assert.equal(afterControl.status, 200);
  } finally {
    await server.close();
  }
});

test('a malformed worker path does not terminate the worker process', async () => {
  const server = createTrinoWorkerServer({
    catalogs: new CatalogManager(),
    host: '127.0.0.1',
    port: 0,
    authToken: 'shared-secret',
  });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    await new Promise<void>((resolve) => {
      const request = httpRequest({
        hostname: '127.0.0.1',
        port: address.port,
        method: 'GET',
        path: '//[',
        headers: { authorization: 'Bearer shared-secret' },
      }, (response) => {
        response.resume();
        response.once('end', resolve);
      });
      request.once('error', () => resolve());
      request.end();
    });
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/worker/info`, {
      headers: { authorization: 'Bearer shared-secret' },
    });
    assert.equal(response.status, 200);
  } finally {
    await server.close();
  }
});

test('worker exchange storage respects worker-wide byte budgets', async () => {
  const server = createTrinoWorkerServer({
    catalogs: new CatalogManager(),
    host: '127.0.0.1',
    port: 0,
    authToken: 'shared-secret',
    maxExchangeBytes: 1_000,
    maxSpillBytes: 1_000,
    maxTotalExchangeBytes: 20,
    maxTotalSpillBytes: 0,
    maxConcurrentExchanges: 2,
  });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}/`;
    const remote = new RemoteWorker('test-worker', endpoint, 'shared-secret');
    await remote.openExchange('budget-check', 'left');
    const upload = () => fetch(new URL('v1/exchange/budget-check/left', endpoint), {
      method: 'POST',
      headers: { authorization: 'Bearer shared-secret', 'content-type': 'application/json' },
      body: '{"rows":[{"a":1}]}',
    });
    assert.equal((await upload()).status, 204);
    assert.equal((await upload()).status, 413);
    await remote.clearExchange('budget-check');
  } finally {
    await server.close();
  }
});

test('worker limits simultaneous task requests', async () => {
  const server = createTrinoWorkerServer({
    catalogs: new CatalogManager(),
    host: '127.0.0.1',
    port: 0,
    authToken: 'shared-secret',
    maxConcurrentTasks: 1,
  });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}`;
    const firstArrived = new Promise<void>((resolve) => {
      server.httpServer.once('request', (request) => {
        if (request.url === '/v1/task') resolve();
      });
    });
    const firstRequest = httpRequest({
      hostname: '127.0.0.1',
      port: address.port,
      method: 'POST',
      path: '/v1/task',
      headers: { authorization: 'Bearer shared-secret', 'content-type': 'application/json' },
    }, (response) => response.resume());
    firstRequest.on('error', () => undefined);
    firstRequest.write('{');
    await firstArrived;

    const rejected = await fetch(`${endpoint}/v1/task`, {
      method: 'POST',
      headers: { authorization: 'Bearer shared-secret', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(rejected.status, 503);
    const firstClosed = new Promise<void>((resolve) => firstRequest.once('close', resolve));
    firstRequest.destroy();
    await firstClosed;
  } finally {
    await server.close();
  }
});
