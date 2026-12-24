import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { QueryEngine } from '../src/execution/engine.js';
import { QueryManager } from '../src/query-manager.js';

test('recursive queries fail only when another step produces rows beyond the limit', async () => {
  const manager = new QueryManager(new QueryEngine(new CatalogManager()));
  const query = (end: number) => manager.submit(
    `WITH RECURSIVE t(n) AS (VALUES 1 UNION ALL SELECT n+1 FROM t WHERE n < ${end}) SELECT * FROM t`,
    { user: 'test', properties: { max_recursion_depth: '2' } },
  );
  assert.deepEqual((await query(3)).data, [[1], [2], [3]]);
  const overflow = await query(4);
  assert.match(overflow.error?.message ?? '', /Recursion depth limit exceeded \(2\)/);
  assert.deepEqual(overflow.data, []);
});
