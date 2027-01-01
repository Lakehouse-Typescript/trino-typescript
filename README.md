# Trino TypeScript

Run SQL against in-memory tables in Node.js. To distribute a query, connect HTTP workers to a Trino-compatible coordinator. Both setups let you add data sources and read results one page at a time.

Node.js 22.15+ · [`trino-typescript` on npm](https://www.npmjs.com/package/trino-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/FEATURES.md) · [Query and coordinator guide](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

```sh
npm install trino-typescript
```

Save this as `orders.mts` and run `node --experimental-strip-types orders.mts`. The in-memory table holds two orders. The `1` in `new QueryManager(..., 1)` sets the page size.

```ts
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
```

The query prints one order ID per line, with the smaller ID first.

```text
[ [ 1 ] ]
[ [ 2 ] ]
```

The iterator fetches pages on demand and cancels unfinished work on early exit.
Use `LIMIT 1` to return just the first order. See the guide to [query Arrow tables and keep exact integer types](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/GUIDE.md#query-an-arrow-table).

## Stream rows into an application

Use the same `queries` and `session` to get column names and SQL types even when the result is empty.
Each row is an array in column order. The stream reads one page at a time and raises query failures as errors.

```ts
const result = await queries.stream('SELECT id FROM orders ORDER BY id', session, { integers: 'bigint' });
console.log(result.columns);
for await (const [id] of result.rows) console.log(id);
```

A `break` releases unfinished work. Call `result.close()` when reading only the schema.
Pass `{ signal }` to cancel preparation or a pending page read. Top-level `VARBINARY` columns
carry bytes, and `DECIMAL` columns keep their exact digits as strings.

For SQL clients, pass the result directly to [`toPostgresResult`](https://github.com/Lakehouse-Typescript/postgres-protocol/blob/main/docs/server.md#serve-a-trino-or-duckdb-result)
or [`toMySqlResult`](https://github.com/Lakehouse-Typescript/mysql-protocol/blob/main/docs/server.md#serve-a-trino-or-duckdb-result).

## Start the coordinator

Run `npx trino-server` and [submit a SQL statement](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/GUIDE.md#start-the-coordinator) to `http://127.0.0.1:8080`. The [deployment guide](https://github.com/Lakehouse-Typescript/trino-typescript/blob/main/docs/guide.md) covers catalog configuration and HTTP workers.

## Command line

Use `npx trino-server --help` for options and `npx trino-server --version` to check the installed version.

Use `TRINO_HTTP_PORT` to move the coordinator to a free port. Update the URL you send statements to and follow each returned page until the query completes.

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `trino-server` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/trino-server" --version
```
