# Trino TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Run SQL in a process

- Register rows with `MemoryConnector.registerTable` or [load an Arrow table or record batch](GUIDE.md#query-an-arrow-table) with `registerArrow`.
- Add the connector to a catalog and submit SQL with a user, catalog and schema for the session.
- Measure spread with `var_pop` and `stddev_pop` for a population, or `variance` and `stddev` for a sample. Groups, windows and worker splits use centered values to preserve small differences around a large baseline.

## Read results in pages

- Iterate with `QueryManager.pages` and choose `{ integers: 'bigint' }` for consistent integer types across pages.
- Follow the next page through `QueryManager.fetchPage` as the application consumes rows.
- Cancel a query by ID when the application has enough data.

## Serve queries over HTTP

- Send SQL to the coordinator through the Trino direct client protocol at `/v1/statement`.
- Configure catalogs for additional data sources and distribute execution across HTTP workers.

[Quick start](README.md#quick-start) · [Set branch retention in whole units](GUIDE.md#set-branch-retention-in-whole-units) · [Coordinator and worker guide](docs/guide.md)
