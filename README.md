# Trino TypeScript — Distributed SQL queries

Run distributed SQL queries with a Trino-compatible coordinator and HTTP workers written in TypeScript. Connect data sources through the connector interface and submit queries over the direct client protocol.

Node.js 22.15+ · [`npm install trino-typescript`][lh-pkg] ·
[Ecosystem][lh-hub]

[Quick start](#quick-start) · [Local cluster](#scope-a-local-cluster) · [Features](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/FEATURES.md) · [Guides](docs/index.md) · [Development](#development) · [License](LICENSE)

## Quick start

### Query an in-memory table

Run `npm install trino-typescript`, save this as `orders.mts`, then run
`node --experimental-strip-types orders.mts`. The memory connector, catalog
and query manager run in the same process. A page size of one makes the
example print `[[1]]` and `[[2]]` on separate lines.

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

Safe integer IDs arrive as JavaScript numbers. Follow `nextPage` while it is present,
including on empty pages. If you stop early, call
`cancel` with the query ID as shown in the `finally` block.

For a consumer such as `namedRows` in `spark-sql` or `iceberg-sql`, pass
`{ columns: page.columns, rows: page.data }` for each successful page. Use a
unique alias for each selected column so every value has its own key.
Passing the arrays directly keeps large integer IDs as `bigint`.

For a one-row preview, change the SQL to
`SELECT id FROM orders ORDER BY id LIMIT 1`. A page size of one controls
how many rows arrive together. The SQL limit controls how many rows the
query returns across all pages.

### Start the coordinator

With `trino-typescript` installed, run `npx trino-server` to start the coordinator.
The aliases are `trino-ts` and `trino-typescript`.

Use Node.js 22.15 or later from a checkout:

```sh
npm install
npm run build
npm start
```

The coordinator listens on `http://127.0.0.1:8080`. Run a query over the direct
client protocol:

```sh
curl -sS http://127.0.0.1:8080/v1/statement \
  -H 'X-Trino-User: analyst' \
  -H 'X-Trino-Catalog: memory' \
  -H 'X-Trino-Schema: default' \
  --data 'SELECT value FROM numbers WHERE value >= 2'
```

The [guide](docs/guide.md) covers SQL behavior, catalog configuration,
coordinator and worker setup, and the TypeScript API. See the
[documentation index](docs/index.md) to browse by topic.

## Set branch retention in whole units

```ts
import { retentionMilliseconds, type ConnectorBranchRetention } from 'trino-typescript';

const retention: ConnectorBranchRetention = {
  maxReferenceAgeInMs: retentionMilliseconds(30, 'days'),
  maxSnapshotAgeInMs: retentionMilliseconds(7, 'days'),
  minSnapshotsToKeep: 3,
};
```

Reference age governs when the branch itself becomes eligible for expiry.
Snapshot age governs the history retained for a live branch. The minimum
keeps at least three snapshots when available. Snapshot expiration applies
the policy and respects snapshots protected by other references.

## Scope a local cluster

Use `await using` for both server factories in TypeScript. Declare workers
before the coordinator so the coordinator stops accepting new queries first.
Each scope exit awaits the server's `close()` method.

## Narrow caught errors

Import `isTrinoSqlError` from `trino-typescript/errors`.
`isTrinoSqlError(error, 'SYNTAX_ERROR')` narrows `error.errorName` to
`'SYNTAX_ERROR'`. Pass several values to match any of them, or just `error` to
match the class.

## Development

```sh
npm install
npm test
```

Run `npx tsx --test test/worker-lifecycle.test.ts` to compare a local scan with two HTTP workers.
Each worker reads an identical four-row fixture. The scan returns `[2, 5, 5, 9]` after sorting
and completes four splits. The test then disconnects one worker, checks that the failed query
has zero running splits, and repeats the scan on the survivor. A separate case checks that
closing the result stream cancels blocked reads.

### Check a bounded sort

The Top N fixtures track the heap size and preserve the earliest rows on
equal keys. They also check that a sort key can span splits while staying out
of the returned columns.

```sh
node --import tsx --test test/top-n.test.ts
```

## License

Apache-2.0. See [LICENSE](LICENSE).

[lh-pkg]: https://www.npmjs.com/package/trino-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
