# Trino TypeScript — Query and coordinator guide

[Project and setup](README.md)

## Read a result page

Use the `page` from the [orders query](README.md#quick-start).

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
