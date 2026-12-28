# Trino TypeScript — Distributed SQL queries for Node.js

Run SQL against in-memory tables or distribute work across a Trino-compatible coordinator and HTTP workers. Add data sources through the connector API and fetch results one page at a time.

Node.js 22.15+ · [`trino-typescript` on npm](https://www.npmjs.com/package/trino-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/FEATURES.md) · [Query and coordinator guide](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

```sh
npm install trino-typescript
```

Save this as `orders.mts` and run `node --experimental-strip-types orders.mts`. The connector, catalog and query manager run in one process.

```ts
import { CatalogManager, MemoryConnector, QueryEngine, QueryManager } from 'trino-typescript';

const memory = new MemoryConnector();
memory.registerTable('default', 'orders', [{ id: 1n }, { id: 2n }], [
  { name: 'id', type: 'bigint', nullable: false },
]);
const catalogs = new CatalogManager().register('memory', memory);
const queries = new QueryManager(new QueryEngine(catalogs), 1);
let page = await queries.submit('SELECT id FROM orders ORDER BY id', {
  user: 'analyst', catalog: 'memory', schema: 'default', properties: {},
});
try {
  for (;;) {
    if (page.error) throw new Error(page.error.message);
    if (page.data.length) console.log(page.data);
    if (page.nextPage === undefined) break;
    page = await queries.fetchPage(page.queryId, page.nextPage);
  }
} finally {
  if (page.nextPage !== undefined) queries.cancel(page.queryId);
}
```

The page size is one, so the query prints `[[1]]` and `[[2]]` on separate lines. Follow `nextPage` while present, including on empty pages. Use `LIMIT 1` in SQL to return a single row across the entire query.

## Start the coordinator

Run `npx trino-server` and [submit a SQL statement](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/GUIDE.md#start-the-coordinator) to `http://127.0.0.1:8080`. The [deployment guide](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/docs/guide.md) covers catalog configuration and HTTP workers.
