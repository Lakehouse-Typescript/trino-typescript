import { CatalogManager, MemoryConnector, QueryEngine, QueryManager } from 'trino-typescript';

const memory = new MemoryConnector();
memory.registerTable('default', 'orders', [{ id: 1n }, { id: 2n }], [
  { name: 'id', type: 'bigint', nullable: false },
]);
const catalogs = new CatalogManager().register('memory', memory);
const queries = new QueryManager(new QueryEngine(catalogs), 1);
const session = { user: 'analyst', catalog: 'memory', schema: 'default', properties: {} };
for await (const page of queries.pages('SELECT id FROM orders ORDER BY id', session)) {
  if (page.error) throw new Error(page.error.message);
  if (page.data.length) console.log(page.data);
}
