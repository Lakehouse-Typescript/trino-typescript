import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import type { Row, SessionContext } from '../src/types.js';

class CountingConnector extends MemoryConnector {
  rowsRead = 0;

  override async *readSplit(...args: Parameters<MemoryConnector['readSplit']>): AsyncIterable<Row> {
    for await (const row of super.readSplit(...args)) {
      this.rowsRead++;
      yield row;
    }
  }
}

test('long local scans yield to the event loop and respond to cancellation', async () => {
  const rowCount = 50_000;
  const connector = new CountingConnector(rowCount);
  connector.registerTable('default', 'items', Array.from({ length: rowCount }, (_unused, value) => ({ value: BigInt(value) })), [
    { name: 'value', type: 'bigint', nullable: false },
  ]);
  const engine = new QueryEngine(new CatalogManager().register('memory', connector));
  const controller = new AbortController();
  const session: SessionContext = { user: 'test-user', catalog: 'memory', schema: 'default', properties: {} };
  const prepared = await engine.prepare('SELECT value FROM items', session, controller.signal, 'cancellation-check');
  let rowsAtCancellation = 0;
  let returnedRows = 0;
  const timer = new Promise<void>((resolve) => setTimeout(() => {
    rowsAtCancellation = connector.rowsRead;
    controller.abort();
    resolve();
  }, 0));
  const consume = (async () => {
    for await (const _row of prepared.rows) returnedRows++;
  })();

  await Promise.all([timer, consume]);

  assert.ok(rowsAtCancellation > 0);
  assert.ok(rowsAtCancellation < rowCount);
  assert.ok(returnedRows < rowCount);
});
