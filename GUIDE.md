# Trino TypeScript query and coordinator guide

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Query an Arrow table](#query-an-arrow-table) · [Read a result page](#read-a-result-page) · [Start the coordinator](#start-the-coordinator) · [Set branch retention in whole units](#set-branch-retention-in-whole-units) · [Scope a local cluster](#scope-a-local-cluster) · [Check error types](#check-error-types) · [Development](#development)

## Query an Arrow table

Install `arrow-typescript` or `apache-arrow` alongside `trino-typescript`. Both
packages expose `tableFromIPC` for Arrow files and streams. This example takes
IPC bytes for a table with a UTF-8 `city` column and a nullable int64 `cents` column.

```ts
import { tableFromIPC } from 'arrow-typescript';
import { CatalogManager, MemoryConnector, QueryEngine, QueryManager } from 'trino-typescript';

export async function totals(bytes: Uint8Array) {
  const memory = new MemoryConnector();
  memory.registerArrow('default', 'sales', tableFromIPC(bytes));
  const catalogs = new CatalogManager().register('memory', memory);
  const queries = new QueryManager(new QueryEngine(catalogs));
  const session = { user: 'analyst', catalog: 'memory', schema: 'default', properties: {} };
  const sql = 'SELECT city, sum(cents) AS gross FROM sales GROUP BY city ORDER BY city';
  for await (const page of queries.pages(sql, session, { integers: 'bigint' })) {
    if (page.error) throw new Error(page.error.message);
    for (const [city, gross] of page.data) console.log(city, gross);
  }
}
```

`registerArrow` accepts a table or a single record batch. It binds each vector
once and snapshots the rows directly into the memory connector. The snapshot
keeps field order, nullability and duplicate rows. Choose unique field names
under case-insensitive matching. The connector validates the entire input
before publishing the table. For run-end encoded columns from `arrow-typescript`,
each run contributes its full logical row count, including repeated nulls.

| Arrow values | SQL type |
| --- | --- |
| int8, int16, int32, int64 | tinyint, smallint, integer, bigint |
| uint8, uint16, uint32, uint64 | smallint, integer, bigint, decimal(20,0) |
| float16, float32, float64 | real, real, double |
| UTF-8, large UTF-8, UTF-8 view | varchar |
| Binary, large binary, binary view | varbinary |
| Boolean, null | boolean, unknown |
| Decimal | decimal(p,s), up to 38 digits |

Dictionary vectors use their decoded value type. Decimal columns preserve the
unscaled integer and its scale. Negative scales expand to whole numbers, so
Arrow decimal(3,-2) becomes decimal(5,0). A scale larger than the precision
widens the SQL precision to match. The resulting precision must fit 38 digits.
For temporal or nested fields, use `registerTable` with explicit SQL columns
and Trino values.

## Read a result page

`QueryManager.pages` fetches each page as you iterate. A terminal page carries
the final state and any query error. Leaving the loop early cancels a running query.
The default returns safe integers as JavaScript numbers and larger integers
as `bigint`. Pass `{ integers: 'bigint' }` to `pages` or `submit` to keep SQL integers
as `bigint` throughout a result, including array elements, row fields and map values.

For manual paging, start with `submit` and call `fetchPage(page.queryId, page.nextPage)`
while `nextPage` is present, including on empty pages. Call `cancel(page.queryId)`
if you stop early.

For a consumer such as `namedRows` in `spark-sql` or `iceberg-sql`, pass
`{ columns: page.columns, rows: page.data }` for each successful page. Use a
unique alias for each selected column so every value has its own key.
Passing the arrays directly keeps large integer IDs as `bigint`.

For a one-row preview, change the SQL to
`SELECT id FROM orders ORDER BY id LIMIT 1`. A page size of one controls
how many rows arrive together. The SQL limit controls how many rows the
query returns across all pages.

## Start the coordinator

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

## Check error types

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
