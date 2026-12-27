import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager, createTrinoServer, createTrinoWorkerServer } from '../src/index.js';

test('disposing the coordinator and worker releases both ports', async () => {
  const servers = [
    createTrinoServer({ port: 0 }),
    createTrinoWorkerServer({ port: 0, catalogs: new CatalogManager() }),
  ];
  for (const server of servers) {
    await server.listen();
    try {
      assert.ok(server.httpServer.listening);
    } finally {
      await server[Symbol.asyncDispose]();
    }
    assert.equal(server.httpServer.listening, false);
    await server.close();
  }
});
