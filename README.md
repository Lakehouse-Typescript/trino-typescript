# Trino TypeScript — Distributed SQL queries

Run distributed SQL queries with a Trino-compatible coordinator and HTTP workers written in TypeScript. Connect data sources through the connector interface and submit queries over the direct client protocol.

Node.js 22.15+ · [`npm install trino-typescript`][lh-pkg] ·
[Ecosystem][lh-hub]

[Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/FEATURES.md) · [Guides](docs/index.md) · [Development](#development) · [License](LICENSE)

## Quick start

### Query an in-memory table

After `npm install trino-typescript`, run this example in a Node.js module. The memory connector, catalog and query manager live in this process. They require no explicit close call. Read through the last page to finish the query. If you stop between pages, call `cancel` with the query ID. This example opens zero network listeners.

```ts
import { CatalogManager, MemoryConnector, QueryEngine, QueryManager } from 'trino-typescript';

const memory = new MemoryConnector();
memory.registerTable('default', 'orders', [{ id: 1n }, { id: 2n }], [
  { name: 'id', type: 'bigint', nullable: false },
]);
const catalogs = new CatalogManager().register('memory', memory);
const queries = new QueryManager(new QueryEngine(catalogs));
let page = await queries.submit('SELECT id FROM orders ORDER BY id', {
  user: 'analyst', catalog: 'memory', schema: 'default', properties: {},
});
try {
  for (;;) {
    if (page.error) throw new Error(page.error.message);
    console.log(page.data); // [[1n], [2n]]
    if (page.nextPage === undefined) break;
    page = await queries.fetchPage(page.queryId, page.nextPage);
  }
} finally {
  if (page.nextPage !== undefined) queries.cancel(page.queryId);
}
```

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

## License

Apache-2.0. See [LICENSE](LICENSE).

[lh-pkg]: https://www.npmjs.com/package/trino-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
