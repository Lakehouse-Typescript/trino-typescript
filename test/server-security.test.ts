import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createTrinoServer } from '../src/server.js';

test('remote coordinator binds require a token and protected requests reject spoofed users', async () => {
  assert.throws(
    () => createTrinoServer({ host: '0.0.0.0', port: 0 }),
    /httpAuthToken is required when binding beyond loopback/,
  );

  const server = createTrinoServer({ host: '127.0.0.1', port: 0, httpAuthToken: 'test-secret' });
  await server.listen();
  try {
    const address = server.httpServer.address();
    assert.ok(address !== null && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
    const denied = await fetch(`${baseUrl}/v1/statement`, {
      method: 'POST',
      headers: { 'x-trino-user': 'security_admin' },
      body: 'SELECT 1',
    });
    assert.equal(denied.status, 401);

    const allowed = await fetch(`${baseUrl}/v1/statement`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-secret',
        'x-trino-user': 'analyst',
        'x-trino-catalog': 'memory',
        'x-trino-schema': 'default',
      },
      body: 'SELECT 1',
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual((await allowed.json() as { readonly data: readonly (readonly string[])[] }).data, [['1']]);
  } finally {
    await server.close();
  }
});
