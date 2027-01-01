# trino-typescript

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

A TypeScript implementation of Trino's distributed SQL query engine. The
project includes a coordinator, HTTP worker processes, a connector interface,
and the Trino direct client protocol.

[Quick start](#run-the-coordinator) · [Documentation index](index.md) · [Development](#development) · [License](#license)

<details>
<summary>Contents</summary>

- [Run the coordinator](#run-the-coordinator)
- [Prepared statements](#prepared-statements)
- [Session context](#session-context)
- [Materialized views](#materialized-views)
- [Roles](#roles)
- [Connector procedures](#connector-procedures)
- [Inline SQL functions](#inline-sql-functions)
- [Catalog SQL functions](#catalog-sql-functions)
- [Transactions](#transactions)
- [Connect an Iceberg REST catalog](#connect-an-iceberg-rest-catalog)
- [Dynamic catalogs](#dynamic-catalogs)
- [Run a coordinator and workers](#run-a-coordinator-and-workers)
- [Use the engine in TypeScript](#use-the-engine-in-typescript)
- [Current engine surface](#current-engine-surface)
- [Intervals](#intervals)
- [Development](#development)
- [License](#license)

</details>


## Run the coordinator

Requires Node.js 22.15 or later.

```sh
npm install
npm run build
npm start
```

The coordinator listens on `http://127.0.0.1:8080`. Set `TRINO_HTTP_HOST` and
`TRINO_HTTP_PORT` to choose another address. The example process registers a
`memory` catalog with a `default.numbers` table.

Submit a query through the Trino client protocol:

```sh
curl -sS http://127.0.0.1:8080/v1/statement \
  -H 'X-Trino-User: analyst' \
  -H 'X-Trino-Catalog: memory' \
  -H 'X-Trino-Schema: default' \
  --data 'SELECT value, value * 10 AS scaled FROM numbers WHERE value >= 2'
```

The response follows the direct protocol result shape and includes a `nextUri`
when more result pages remain. Query pages use the page size configured when
creating the server. An active query is canceled after five minutes without a
client request by default; set `TRINO_QUERY_CLIENT_TIMEOUT_MS` or the server's
`queryClientTimeoutMillis` option to choose another timeout.

## Prepared statements

SQL prepared statements support positional `?` parameters:

```sql
PREPARE value_lookup FROM SELECT value FROM numbers WHERE value = ?;
EXECUTE value_lookup USING 2;
DEALLOCATE PREPARE value_lookup;
```

Inspect prepared statement inputs and output columns with `DESCRIBE INPUT` and
`DESCRIBE OUTPUT`. Output can also be described directly from a query:

```sql
PREPARE value_lookup FROM SELECT value FROM numbers WHERE value = ?;
DESCRIBE INPUT value_lookup;
DESCRIBE OUTPUT value_lookup;
DESCRIBE OUTPUT (SELECT value AS result FROM numbers);
```

Input descriptions report each parameter position and its inferred type, using
`unknown` for parameters whose type depends on the bound value. Output descriptions
include column names, types, sizes, and source table details for direct table
columns.

Run a one-off dynamic statement with `EXECUTE IMMEDIATE`:

```sql
EXECUTE IMMEDIATE
  'SELECT value FROM numbers WHERE value = ?'
  USING 2;
```

For protocol clients, the coordinator returns `X-Trino-Added-Prepare` and
`X-Trino-Deallocated-Prepare` response headers. Clients send their accumulated
prepared statements in `X-Trino-Prepared-Statement` on later requests.

## Session context

Session context statements update catalog, schema, and session properties:

```sql
USE memory.default;
SET SESSION max_grouping_sets = 512;
RESET SESSION max_grouping_sets;
SET SESSION join_distribution_type = 'BROADCAST';
SET SESSION join_max_broadcast_table_size = '64MB';
SET SESSION join_reordering_strategy = 'AUTOMATIC';
SET SESSION max_reordered_joins = 8;
SHOW SESSION LIKE 'max_%';
SET TIME ZONE 'Etc/GMT-1';
SET TIME ZONE LOCAL;
SET PATH memory.default;
SET SESSION AUTHORIZATION analyst;
RESET SESSION AUTHORIZATION;
```

Queries can read the current session context with `CURRENT_CATALOG`,
`CURRENT_SCHEMA`, `CURRENT_USER`, `CURRENT_PATH`, and `current_groups()`.
Programmatic sessions can provide identity groups through `SessionContext.groups`.

The coordinator returns `X-Trino-Set-Catalog`, `X-Trino-Set-Schema`,
`X-Trino-Set-Session`, and `X-Trino-Clear-Session` headers for clients to carry
forward on later requests. `SHOW SESSION` lists the active session properties
and the defaults for built-in engine properties. `SET TIME ZONE` updates the
`time_zone` session property, and `SET TIME ZONE LOCAL` restores the session's
initial zone. Session authorization updates `CURRENT_USER`; protocol clients
advertise the `SESSION_AUTHORIZATION` client capability and carry the returned
authorization headers forward. Configure permitted user changes with the
`checkCanImpersonateUser(originalUser, targetUser)` server option. SELECT statements can use WITH SESSION to apply query-scoped
system and catalog property values through planning and connector scans.
`join_distribution_type` defaults to `AUTOMATIC`; it selects broadcast when a
connector size estimate for the build side is within
`join_max_broadcast_table_size`, which defaults to `100MB`. Set the distribution
to `PARTITIONED` for hash exchange or `BROADCAST` to replicate the build side
for supported direct scan joins. RIGHT and FULL joins keep hash partitioning to
preserve unmatched rows. CROSS joins use broadcast exchange when selected, and
use coordinator nested-loop execution with `PARTITIONED`.
`join_reordering_strategy` defaults to `AUTOMATIC`, using table statistics to
order eligible inner joins and eliminating avoidable CROSS joins as a fallback when estimates
are absent. `ELIMINATE_CROSS_JOINS` and `NONE` select structural reordering
and authored join order, respectively. `max_reordered_joins` defaults to `8` and
limits automatic cost-based enumeration.

Inspect statistics for a table or query with `SHOW STATS`:

```sql
SHOW STATS FOR numbers;
SHOW STATS FOR (SELECT value FROM numbers WHERE value > 2);
```

The result includes one row per visible column and a summary row. Connectors
provide the available row count, data size, distinct value count, null fraction,
and value bounds.

Request a statistics refresh from a connector with `ANALYZE table_name`. The
statement accepts connector-specific options in a `WITH (...)` clause, and the
memory connector derives statistics from its stored rows.

Add or clear metadata comments with `COMMENT ON`:

```sql
COMMENT ON TABLE orders IS 'Customer orders';
COMMENT ON COLUMN orders.order_id IS 'Unique order identifier';
COMMENT ON VIEW recent_orders IS 'Orders from the latest reporting period';
```

The memory connector stores table, column, and view comments. Connectors can
provide comment handling for all supported object kinds, including materialized
views.

## Materialized views

Create a materialized view from a query, refresh its stored rows, and query the
snapshot:

```sql
CREATE MATERIALIZED VIEW reporting.daily_totals
  COMMENT 'Daily order totals'
  GRACE PERIOD INTERVAL '1' HOUR
  WHEN STALE INLINE
AS
SELECT order_date, sum(total) AS total
FROM orders
GROUP BY order_date;

REFRESH MATERIALIZED VIEW reporting.daily_totals;
SELECT * FROM reporting.daily_totals;
SHOW CREATE MATERIALIZED VIEW reporting.daily_totals;
ALTER MATERIALIZED VIEW reporting.daily_totals RENAME TO reporting.totals_by_day;
ALTER MATERIALIZED VIEW reporting.totals_by_day SET PROPERTIES retention_days = 30;
ALTER MATERIALIZED VIEW reporting.totals_by_day SET PROPERTIES retention_days = DEFAULT;
ALTER MATERIALIZED VIEW reporting.totals_by_day SET AUTHORIZATION ROLE analyst;
ALTER MATERIALIZED VIEW reporting.totals_by_day EXECUTE optimize;
DROP MATERIALIZED VIEW reporting.totals_by_day;
```

The memory connector stores the view definition and refreshed result rows.
It supports renaming views, updating stored properties, and changing the owner.
It tracks the refresh time and serves the stored snapshot during the grace
period. After the period, `INLINE` runs the stored query definition and `FAIL`
returns a query error. Connectors can provide the same staleness check hook.
Connectors provide hooks for listing, creating, refreshing, and dropping
materialized views, and can register connector-defined maintenance procedures.

Rename schemas and views with `ALTER`:

```sql
ALTER SCHEMA reporting RENAME TO analytics;
ALTER SCHEMA analytics SET AUTHORIZATION ROLE data_admin;
ALTER VIEW reporting.latest_orders RENAME TO reporting.recent_orders;
```

Create schemas with an owner and connector properties:

```sql
CREATE SCHEMA reporting AUTHORIZATION USER analyst
WITH (region = 'eu-central-1', managed = true);
SHOW CREATE SCHEMA reporting;
```

The memory connector stores schema owners and properties, returns them through
`SHOW CREATE SCHEMA`, and moves schema metadata alongside tables, views, and
stored functions when a schema is renamed. Connectors can implement schema
metadata and authorization hooks for their catalog behavior.

## Roles

Create system roles and catalog roles, grant role membership, and choose an
enabled role for the session:

```sql
CREATE ROLE analyst;
GRANT analyst TO USER trino WITH ADMIN OPTION;
SET ROLE analyst;
SELECT current_role();
SHOW ROLES;
SHOW ROLE GRANTS;
SET ROLE NONE;
```

Add `IN catalog` to role statements to manage roles for a catalog. The memory
connector stores catalog roles, memberships, and admin options. The coordinator
stores system roles, and role selection is carried through the Trino client
protocol headers.

Grant data privileges on tables and schemas, then enable an assigned role for
the session:

```sql
CREATE ROLE analyst IN memory;
GRANT analyst TO USER user1 IN memory;
GRANT SELECT ON TABLE sales.orders TO analyst;
GRANT INSERT, SELECT ON SCHEMA sales TO ROLE analyst;
SET ROLE analyst IN memory;
SHOW GRANTS ON TABLE sales.orders;
DENY DELETE ON TABLE sales.orders TO USER contractor;
```

Table and schema grants support `SELECT`, `INSERT`, `UPDATE`, and `DELETE`,
including `ALL PRIVILEGES`, `WITH GRANT OPTION`, and grant-option revocation.
Schema grants apply to tables in the schema. `information_schema.table_privileges`
exposes grants that apply to the current user and enabled roles.
The memory connector also stores `DENY` rules for tables and schemas. When
privilege enforcement is enabled, a matching denial takes precedence over a
grant; connector support and enforcement policies can vary.

Privilege checks are available on the memory connector as an opt-in setting.
Allow-all behavior remains the default; configure an administrator user to
manage grants while enforcement is enabled:

```ts
const memory = new MemoryConnector(1024, {
  enforcePrivileges: true,
  privilegeAdmins: ['security_admin'],
});
```

When enforcement is enabled, role membership changes use role-admin and admin
option checks. Connectors can provide the same grant operations and access-check
hooks through the connector interface.

## Connector procedures

Connectors can expose typed procedures for data and administrative operations.
Invoke them with positional or named arguments:

```sql
CALL catalog.schema.refresh_table('orders');
CALL catalog.schema.refresh_table(table_name => 'orders');
```

Procedures can declare optional arguments and defaults, and can require named
arguments when their options are clearer by name.

Inspect an executed query plan with `EXPLAIN ANALYZE`:

```sql
EXPLAIN ANALYZE VERBOSE
SELECT value, value * 10 AS scaled FROM numbers WHERE value >= 2;
```

The result includes the distributed plan, elapsed time, output row count, and
verbose split, worker, and spill details.

`SET PATH` selects catalog schemas for scalar and table function lookup. The
coordinator returns `X-Trino-Set-Path`; clients send the selected path back as
`X-Trino-Path` and advertise the `PATH` client capability. Set `TRINO_SQL_PATH`
or the server's `defaultPath` option to configure an initial path.

## Inline SQL functions

Queries can declare scalar SQL functions with `WITH FUNCTION`. A function can
return an expression directly or use a SQL routine block with `DECLARE`, `SET`,
`RETURN`, `IF`, `CASE`, `LOOP`, `WHILE`, `REPEAT`, `ITERATE`, and `LEAVE`
statements:

```sql
WITH FUNCTION doubleup(value integer)
  RETURNS integer
  RETURN value * 2
SELECT doubleup(21);
```

```sql
WITH FUNCTION factorial(n bigint)
  RETURNS bigint
  BEGIN
    DECLARE result bigint DEFAULT 1;
    DECLARE i bigint DEFAULT 1;
    WHILE i <= n DO
      SET result = result * i;
      SET i = i + 1;
    END WHILE;
    RETURN result;
  END
SELECT factorial(5);
```

Functions are available to the query and to later function declarations in the
same `WITH FUNCTION` list.

## Catalog SQL functions

Connectors with function storage can keep SQL routines for reuse across queries.
The memory connector stores overloads with the same transaction snapshots as its
tables and views:

```sql
CREATE FUNCTION memory.default.doubleup(value bigint)
  RETURNS bigint
  COMMENT 'Doubles a value.'
  RETURN value * 2;

SELECT memory.default.doubleup(21);
SHOW FUNCTIONS FROM memory.default LIKE 'doubleup%';
SHOW CREATE FUNCTION memory.default.doubleup;
DROP FUNCTION memory.default.doubleup(bigint);
```

`SHOW FUNCTIONS` lists built-in signatures and routines in the SQL path.
Use `FROM catalog.schema` to inspect a specific schema and `LIKE` to filter
function names. The built-in metadata follows Trino 484.

Catalog functions use the same SQL routine statements and evaluator as inline
functions. `CREATE OR REPLACE FUNCTION` updates the matching overload.

## Transactions

Start and finish transactions in SQL:

```sql
START TRANSACTION READ WRITE;
INSERT INTO orders (order_id, total) VALUES (3, 18.5);
SELECT order_id, total FROM orders WHERE order_id = 3;
COMMIT;

START TRANSACTION READ ONLY;
SELECT count(*) FROM orders;
ROLLBACK;
```

The memory catalog gives each transaction a snapshot, keeps its writes visible
to later statements in the same transaction, and checks for concurrent changes
before committing writes. The coordinator returns the transaction ID in
`X-Trino-Started-Transaction-Id`; clients send it as `X-Trino-Transaction-Id`
on subsequent statements, and receive `X-Trino-Clear-Transaction-Id` after
`COMMIT` or `ROLLBACK`. Read-write queries use the coordinator's transaction
snapshot, while read-only queries can run across workers with transaction
snapshots opened on each worker.

## Connect an Iceberg REST catalog

The bundled process can register an Iceberg REST catalog. Set the same
connection variables on the coordinator and each worker:

```sh
TRINO_ICEBERG_REST_CATALOG_URL=https://catalog.example.com \
TRINO_ICEBERG_WAREHOUSE=analytics \
TRINO_ICEBERG_TOKEN="$ICEBERG_TOKEN" \
npm start
```

The catalog is available as `iceberg` by default. Set
`TRINO_ICEBERG_CATALOG_NAME` to choose another name. The connector pins each
query split to the selected table snapshot and uses the
[`iceberg-typescript`](https://www.npmjs.com/package/iceberg-typescript) scan
API for Iceberg file planning and row reads.

```sql
SELECT customer_id, sum(total)
FROM iceberg.sales.orders
GROUP BY customer_id
```

Direct scans request the fields used by the query. The example above reads
`customer_id` and `total`, so large attachments can stay in Parquet. Filters,
sort keys and aggregate inputs count as required fields even when they stay
out of the result. A plain `count(*)` requests an empty projection and counts
the visible rows. Use `EXPLAIN` to inspect the columns on the table scan.

Manage Iceberg branches with Trino SQL:

```sql
CREATE BRANCH audit WITH (min_snapshots_to_keep = 3)
  IN TABLE iceberg.sales.orders FROM main;
SHOW BRANCHES IN TABLE iceberg.sales.orders;
ALTER BRANCH main IN TABLE iceberg.sales.orders FAST FORWARD TO audit;
DROP BRANCH IF EXISTS audit IN TABLE iceberg.sales.orders;
```

Branch properties include `max_reference_age_in_ms`,
`min_snapshots_to_keep`, and `max_snapshot_age_in_ms`. The connector applies
branch creation, retention, fast-forward, and removal through Iceberg REST
catalog metadata commits.

Read a branch, tag, or snapshot by version, and write changes to a branch:

```sql
SELECT * FROM iceberg.sales.orders FOR VERSION AS OF 'audit';
SELECT * FROM iceberg.sales.orders FOR VERSION AS OF 8954597067493422955;
SELECT * FROM iceberg.sales.orders
  FOR TIMESTAMP AS OF TIMESTAMP '2022-03-23 09:59:29.803 UTC';
SELECT * FROM iceberg.sales.orders FOR TIMESTAMP AS OF DATE '2022-03-23';

INSERT INTO iceberg.sales.orders @ audit
SELECT * FROM iceberg.sales.new_orders;
UPDATE iceberg.sales.orders @ audit SET status = 'REVIEWED';
DELETE FROM iceberg.sales.orders @ audit WHERE status = 'CANCELLED';
```

Current reads use the table's current schema. Version and timestamp reads use
the schema recorded by the selected snapshot, including after column changes.

`UPDATE`, `DELETE`, and `MERGE` mutations read and publish against the selected
branch snapshot in one Iceberg transaction.
Date and local timestamp values use the session time zone; timestamp values
with a time zone identify an instant.

For programmatic deployments, create and configure a `RestCatalog` in your
application, then register it with `IcebergRestConnector` before creating the
server:

```ts
import { RestCatalog } from 'iceberg-typescript';
import {
  CatalogManager,
  IcebergRestConnector,
  createTrinoServer,
} from 'trino-typescript';

const icebergCatalog = await RestCatalog.connect(catalogUrl, { warehouse, token });
const catalogs = new CatalogManager().register(
  'iceberg',
  new IcebergRestConnector(icebergCatalog),
);
const server = createTrinoServer({ catalogs });
```

## Dynamic catalogs

The bundled coordinator and worker processes register `memory` and `iceberg`
connector factories. Create and drop catalogs with SQL:

```sql
CREATE CATALOG analytics USING iceberg WITH (
  uri = 'https://catalog.example.com',
  warehouse = 'analytics',
  token = 'catalog-token'
);
USE analytics.sales;
SELECT count(*) FROM orders;
DROP CATALOG analytics;

CREATE CATALOG scratch USING memory;
```

Catalog properties are string values. The coordinator creates the connector
on each worker using its registered factory, and connector cleanup follows the
same lifecycle. Register additional types with `CatalogManager.registerFactory`
on the coordinator and workers. The built-in memory connector uses local
coordinator execution, while shared catalogs such as Iceberg can distribute
scans across workers.

Finish active result streams and transactions before dropping a catalog so
connector cleanup completes across the worker group.

## Run a coordinator and workers

Start a worker in one terminal:

```sh
TRINO_ROLE=worker TRINO_HTTP_PORT=8081 npm start
```

Start a coordinator in another terminal:

```sh
TRINO_WORKERS=http://127.0.0.1:8081 npm start
```

Worker processes bound to a non-loopback address use a shared bearer token. Set
`TRINO_WORKER_AUTH_TOKEN` to the same secret on the worker and coordinator:

```sh
TRINO_ROLE=worker TRINO_HTTP_HOST=0.0.0.0 TRINO_HTTP_PORT=8081 \
  TRINO_WORKER_AUTH_TOKEN=replace-with-a-shared-secret npm start

TRINO_WORKERS=http://worker-host:8081 \
  TRINO_WORKER_AUTH_TOKEN=replace-with-a-shared-secret npm start
```

Loopback workers are ready for local development without a token. The
coordinator and workers use the shared token for task, exchange, catalog, and
transaction requests.

Coordinator processes bound to a non-loopback address require a bearer token
for HTTP requests. Set `TRINO_HTTP_AUTH_TOKEN` on the coordinator and send it as
`Authorization: Bearer <token>`. Loopback coordinators remain ready for local
development without a token.

The coordinator assigns connector splits and join partitions to workers.
Available connector row-count and data-size estimates guide join build-side
selection. Direct scan equi-joins use the configured automatic, broadcast, or
partitioned distribution. Broadcast joins send the build side to each worker
and round-robin the probe side; partitioned joins hash-route both sides to the
worker that owns each join partition. Join results stream back to the coordinator.
Each worker loads its connector factories at startup, and runtime catalog
creation and removal are coordinated across the worker group. Set
`TRINO_MAX_CONCURRENT_TASKS` to configure the coordinator's active task limit.
The coordinator keeps up to 256 queries for 15 minutes by default and caches
the four most recent result pages per query. Set `TRINO_MAX_RETAINED_QUERIES`
and `TRINO_QUERY_RETENTION_MS` to configure query retention.
The worker server accepts `maxJoinRequestBytes` for join requests and
`maxExchangeBytes` for the in-memory build rows per exchange (256 MiB by
default). Build sides spill to per-exchange files in the system temporary
directory, up to `maxSpillBytes` (1 GiB by default). Worker-wide limits default
to 1 GiB of exchange memory, 4 GiB of spill, and 32 open exchanges. The bundled
worker reads `TRINO_MAX_EXCHANGE_BYTES`, `TRINO_MAX_SPILL_BYTES`,
`TRINO_MAX_TOTAL_EXCHANGE_BYTES`, `TRINO_MAX_TOTAL_SPILL_BYTES`,
`TRINO_MAX_CONCURRENT_EXCHANGES`, `TRINO_WORKER_MAX_CONCURRENT_TASKS`, and
`TRINO_SPILL_DIRECTORY` to configure these bounds and the temporary file parent
directory. Workers run up to four task requests at a time by default. Probe
rows use a bounded worker queue and flow into the join as each scan task
produces them.

## Use the engine in TypeScript

```ts
import {
  CatalogManager,
  MemoryConnector,
  QueryEngine,
  QueryManager,
} from 'trino-typescript';

const memory = new MemoryConnector();
memory.registerTable('default', 'orders', [
  { order_id: 1n, total: 24.5 },
  { order_id: 2n, total: 12.0 },
], [
  { name: 'order_id', type: 'bigint', nullable: false },
  { name: 'total', type: 'double', nullable: false },
]);

const catalogs = new CatalogManager().register('memory', memory);
const queries = new QueryManager(new QueryEngine(catalogs));
const session = { user: 'analyst', catalog: 'memory', schema: 'default', properties: {} };
const firstPage = await queries.submit(
  'SELECT order_id, total FROM orders WHERE total > 15',
  session,
);
console.log(firstPage.data);
```

The TypeScript API returns large integers as `bigint`. The HTTP endpoint
encodes them as JSON numbers with full precision. Use a bigint-aware encoder
when serializing API results in your application.

## Current engine surface

- `SELECT` with constants, column references, aliases, `DISTINCT`, `WHERE`,
  `LIMIT`, `OFFSET`, and `FETCH FIRST/NEXT`, including `WITH TIES` for ordered
  results.
- For `ORDER BY` with `LIMIT` or `FETCH ... ONLY`, the coordinator scans all input
  but keeps at most `OFFSET + LIMIT` candidate rows for sorting. For example,
  `ORDER BY score DESC OFFSET 10 LIMIT 5` shows `TopN[15]` in `EXPLAIN`.
  Equal keys retain arrival order. Add a unique final sort key for repeatable
  results across workers. `SELECT DISTINCT` and `FETCH ... WITH TIES` use a full sort.
- `TABLE name` reads a relation and can be used in subqueries and set operations.
- `TABLESAMPLE BERNOULLI (percentage)` samples rows independently.
  `TABLESAMPLE SYSTEM (percentage)` samples connector splits on table scans.
  Percentages are constant numeric expressions between 0 and 100.
- `INNER`, `LEFT`, `RIGHT`, `FULL`, and `CROSS JOIN` relations with `ON`, plus
  `JOIN USING` and `NATURAL JOIN`. Equality joins on direct columns use
  partitioned hash tasks across capable workers, with automatic, broadcast, or
  partitioned exchange for direct scan inputs and outer-join unmatched-row
  handling. `EXPLAIN` includes the selected distribution and hash keys. Other
  join conditions use coordinator hash or nested-loop evaluation. `USING`
  exposes each shared column once in `SELECT *`, while qualified references
  keep both inputs.
- `UNNEST` expands ARRAY and MAP values in `FROM`, including ROW field flattening,
  multiple inputs with null padding, `WITH ORDINALITY`, and correlated `CROSS JOIN`
  or `LEFT JOIN UNNEST ... ON TRUE`.
- `TABLE(function(...))` invokes connector-registered table functions with positional
  or named scalar, descriptor, and table arguments. Built-ins include `sequence` and
  `exclude_columns`, such as `SELECT * FROM TABLE(sequence(start => 1, stop => 5))`
  and `SELECT * FROM TABLE(exclude_columns(input => TABLE(orders), columns => DESCRIPTOR(internal_note)))`.
  A connector exposes these through `getTableFunction(schema, name, session)`, with
  parameter definitions, an analysis step for output columns, and an async row stream.
- `SET PATH` resolves catalog SQL functions and connector table functions through an
  ordered path, with client protocol headers and a configurable coordinator default.
- `LATERAL` subqueries in `FROM` can reference preceding relations, including
  within parenthesized join trees. CROSS, INNER, and LEFT joins evaluate each
  lateral query against its current left row; FULL JOIN LATERAL supports `ON TRUE`.
- `NEAREST` joins select the closest matching row from a relation for each left
  row. Use `CROSS JOIN NEAREST`, `INNER JOIN NEAREST ... ON TRUE`, or
  `LEFT JOIN NEAREST ... ON TRUE`. The `MATCH` comparison supports `<`, `<=`,
  `>`, and `>=`, and an optional `WHERE` filters candidates before selection.
- `GROUP BY AUTO` derives grouping keys from non-aggregate select expressions.
  `GROUP BY` also supports `GROUPING SETS`, `ROLLUP`, and `CUBE`, duplicate set
  handling with `ALL` and `DISTINCT`, and the `GROUPING()` bit mask. Set
  expansion honors the `max_grouping_sets` session property, which defaults to
  2048. The planner materializes up to 65,536 sets and 4,194,304 potential
  expression references. `HAVING` and `ORDER BY` work across grouped results. Aggregates use
  worker partial states with coordinator-side final merging. Supported functions
  include numeric and boolean aggregates, `MIN_BY`, `MAX_BY`, `MAP_AGG`,
  `MULTIMAP_AGG`, `MAP_UNION`, `HISTOGRAM`, `CHECKSUM`, `LISTAGG`, and
  `REDUCE_AGG`. Approximate functions include `APPROX_DISTINCT`,
  `APPROX_SET`, `APPROX_PERCENTILE`, `APPROX_MOST_FREQUENT`,
  `NUMERIC_HISTOGRAM`, `TDIGEST_AGG`, `QDIGEST_AGG`, and `MAKE_SET_DIGEST`.
  HyperLogLog, T-Digest, and Q-Digest sketches support `MERGE`. Set digests support
  `MERGE_SET_DIGEST`. Each sketch supports binary casts for storage and exchange.
  Aggregate `DISTINCT` works in grouped and window queries. Grouped
  aggregates also support `FILTER`, and grouped `ARRAY_AGG` supports ordered inputs.
  `MAP_AGG`, `MULTIMAP_AGG`, and `LISTAGG` also
  support ordering within each group.
- `PIVOT` relations with one or multiple pivot columns, aliased value groups,
  aggregate expressions and filters, optional `GROUP BY` with grouping sets,
  `ROLLUP`, or `CUBE`, and relation or output-column aliases.
- `MATCH_RECOGNIZE` relations with partitioning and ordering, `ONE ROW PER MATCH`
  and `ALL ROWS PER MATCH`, empty and unmatched row modes, greedy or reluctant
  repetition, alternation, `PERMUTE`, anchors, exclusions, subsets, `DEFINE`
  predicates, and `AFTER MATCH SKIP` policies. Measures support aggregate and
  navigation expressions plus `CLASSIFIER()` and `MATCH_NUMBER()`.
- Nonrecursive and recursive `WITH` queries, chained CTE references, and
  derived tables in `FROM`. Recursive CTEs use column aliases and a base
  relation followed by `UNION [ALL]` and one recursive step, keep the base
  relation's output types, and use a recursion depth of 10 by default. Set the
  `max_recursion_depth` session property to choose a different depth. CTEs are
  planned inline at each use, following Trino's documented behavior.
- Correlated and uncorrelated `IN (SELECT ...)`, `EXISTS`, and scalar expression subqueries.
  Scalar subqueries return `NULL` when empty and enforce single-row results.
- Inline and named `WINDOW` specifications with partitioning and ordering,
  `ROWS`, `GROUPS`, and `RANGE` frames with numeric or interval offsets,
  including decimal and temporal ordering, frame exclusions,
  ranking functions, `lead`/`lag`, value functions, and aggregate windows.
  Window results are computed after `HAVING` and before final ordering.
  In a grouped query, `count(*) OVER ()` counts the groups that pass `HAVING`.
  Rolling `count`, `count_if`, and integer or decimal `sum` and `avg` reuse
  totals within each partition, including frames with exclusions. Aggregates
  with `DISTINCT` or their own `ORDER BY` use the individual frame rows.
  Value functions respect nulls by default. With `IGNORE NULLS`,
  `lead(x, 2)` looks for the second non-null value after the current row,
  and `lag(x, 2)` looks backward. Offset zero returns the current value,
  even when it is null. A default applies only when the target is outside
  the partition. The value and default must have a common type.
- `UNION`, `INTERSECT`, and `EXCEPT` with `ALL` and `DISTINCT` semantics,
  including `CORRESPONDING` name matching, `INTERSECT` precedence, and
  query-level ordering and limits.
- Lambda expressions use arrow syntax with one or more parameters and can capture
  columns from their surrounding query. Higher-order ARRAY functions include
  `transform`, `filter`, `any_match`, `all_match`, `none_match`, and `reduce`.
- ARRAY functions include distinct and set operations, element lookup and
  removal, histogram and join helpers, subsequence matching, sorting, reversal,
  sequence generation, repetition, n-grams, combinations, shuffling, slicing,
  trimming, flattening, vector math, and zip operations.
- `VALUES` inline tables at the top level, in CTEs and derived tables, and in
  set operations. Columns adopt a common type across rows, including `NULL`
  adoption, `INTEGER` to `BIGINT`, numeric widening, and decimal precision and scale
  reconciliation.
- The memory connector supports `CREATE TABLE`, `CREATE TABLE IF NOT EXISTS`,
  `CREATE TABLE AS`, `INSERT INTO` from `VALUES` or a query, and `TRUNCATE TABLE`,
  with column type checks and update metadata in statement responses. It also
  supports planner-evaluated `UPDATE` and `DELETE` statements. Connectors with
  atomic `replaceRows` support `MERGE` from a table or query, with ordered
  matched and not-matched actions.
- The Iceberg REST connector supports `CREATE TABLE` and `CREATE TABLE AS` for
  Trino types supported by its Iceberg mappings. `WITH` supports `format_version`,
  `location`, and `partitioning` with identity, temporal, bucket, truncate, and
  void transforms. A partitioning list can contain `month(order_date)`,
  `bucket(customer_id, 16)`, and `country`. CTAS publishes the table definition
  and query rows in one Iceberg table transaction.
- The memory and Iceberg REST connectors support `CREATE OR REPLACE TABLE`.
  Both support replacement CTAS, and Iceberg publishes the new table definition
  and query rows in one Iceberg table transaction.
- The Iceberg REST connector supports `DROP TABLE`, removing the table entry and
  its data through the REST catalog purge operation.
- The Iceberg REST connector supports `ALTER TABLE` to rename tables and to add,
  drop, and rename columns, including column placement and defaults supported by
  the table's Iceberg format version.
- `EXPLAIN` validates queries and presents logical, distributed, and table I/O
  plan views in text, JSON, or Graphviz formats.
- Catalog, schema, table, and column discovery through `SHOW CATALOGS`,
  `SHOW SCHEMAS`, `SHOW TABLES`, `SHOW COLUMNS`, and `DESCRIBE`, including
  `LIKE` patterns. The memory connector supports `CREATE SCHEMA` with owner and
  properties, `ALTER SCHEMA` rename and authorization changes,
  `DROP SCHEMA` with `CASCADE` or `RESTRICT`, and `DROP TABLE`.
- Executable metadata definitions through `SHOW CREATE TABLE`,
  `SHOW CREATE VIEW`, and `SHOW CREATE SCHEMA` using connector table columns,
  saved view queries, and catalog schema names.
- Catalog SQL UDFs through connector-backed `CREATE FUNCTION`,
  `CREATE OR REPLACE FUNCTION`, overload-aware `DROP FUNCTION`,
  `SHOW CREATE FUNCTION`, and `SHOW FUNCTIONS` metadata.
- Each catalog exposes read-only `information_schema.schemata`, `tables`, and
  `columns` metadata through the normal `SELECT` path.
- The memory connector supports logical views through `CREATE VIEW`,
  `CREATE OR REPLACE VIEW`, `CREATE VIEW IF NOT EXISTS`, and `DROP VIEW`.
- The memory connector supports `ALTER TABLE` to add, drop, and rename columns,
  including column placement, defaults, and the documented `IF EXISTS` forms,
  and to rename tables within a catalog.
- Arithmetic, comparisons, quantified comparisons with `ALL`, `ANY`, and `SOME`,
  boolean operators, and null checks, plus simple and searched `CASE`, `IN`,
  `BETWEEN` (including `SYMMETRIC`), `LIKE` with
  `ESCAPE`, and `IS DISTINCT FROM` predicates. `CAST` and `TRY_CAST` convert
  between `TINYINT`, `SMALLINT`, `INTEGER`, `BIGINT`, `REAL`, `DOUBLE`,
  `BOOLEAN`, `VARCHAR`, `VARCHAR(n)`, `CHAR`, `CHAR(n)`, `UUID`, `VARBINARY`,
  `DECIMAL(p, s)`, `NUMBER`, `DATE`,
  `TIME(p)`, and `TIMESTAMP(p)`
  with or without time zone, plus `INTERVAL YEAR TO MONTH` and
  `INTERVAL DAY TO SECOND`. Temporal and fractional-second precision are supported
  from 0 to 12, with interval leading and fractional precision parameters;
  typed literals, comparison, `year`, `month`, `day`, `hour`, `minute`, and
  `second` extraction functions, interval arithmetic, and date/time/timestamp
  operators follow type-aware result rules. Calendar extraction includes ISO
  weekday, day-of-year, week, week-year, quarter, and their Trino aliases;
  millisecond and time-zone offset fields preserve the timestamp's local zone.
  Timestamp values preserve fixed
  offsets and IANA zones for display and calendar arithmetic, and compare by
  their UTC instant. `AT TIME ZONE`, `at_timezone`, `with_timezone`, and
  `timezone()` convert and inspect those zones; `AT LOCAL` uses the session
  zone. `date_add` and `date_trunc` apply unit-aware calendar operations while
  preserving the input temporal type, `date_diff` returns differences in the
  selected unit, and `last_day_of_month` returns the final calendar date of a
  month. `from_iso8601_date` accepts calendar, ISO week, and ordinal dates;
  `from_iso8601_timestamp` and `from_iso8601_timestamp_nanos` parse ISO
  timestamps in the given or session time zone, and `to_iso8601` formats date
  and time values. `from_unixtime`, `from_unixtime_nanos`, and `to_unixtime`
  convert Unix time values to and from zoned timestamps at millisecond and
  nanosecond precision. `parse_duration` parses duration strings into
  millisecond-precision intervals, and `human_readable_seconds` formats
  seconds as weeks, days, hours, minutes, and seconds. `date(x)` aliases
  `CAST(x AS DATE)`. MySQL-style `date_format` and `date_parse` support Trino's
  documented percent specifiers for timestamp formatting and parsing.
  `format_datetime` and `parse_datetime` support Java-style date patterns and
  preserve the timestamp time zone.
  `OVERLAPS` compares
  temporal periods using half-open boundaries.
  Query clock functions include
  `current_date`, `current_time`, `current_timestamp`, `localtime`,
  `localtimestamp`, `now`, and `current_timezone`; each query uses one start
  instant and its effective session time zone. UUID
  literals and hexadecimal binary literals are supported. Decimal literals and arithmetic use exact
  fixed-point values with precision up to 38, including remainder via `%` and
  `mod()`. `NUMBER` literals,
  arithmetic, comparisons, and aggregates use exact values with up to 200 digits,
  variable scale, and support for `NaN`, `Infinity`, and `-Infinity`.
- Character strings preserve their declared lengths through nested types and the
  client protocol. `CHAR` defaults to `CHAR(1)`, fixed-width values pad with
  trailing spaces, and bounded casts truncate by Unicode code point. Current
  SQL-standard coercion trims `CHAR` padding when converting to `VARCHAR`;
  `CHAR` comparisons use blank padding, while mixed `CHAR` and `VARCHAR`
  comparisons follow `VARCHAR` rules.
- Conditional functions include `if`, `coalesce`, `nullif`, `greatest`,
  `least`, and `try`. Conditional expressions evaluate the values needed for
  their result, and `try` returns NULL for supported evaluation errors.
- Scalar functions for exact and floating-point math, trigonometry, random
  values, base conversion, and `width_bucket`, along with `abs`, `coalesce`,
  `concat`, `length`, `lower`, `mod`, `round`, `to_milliseconds`, and
  `upper`. Bitwise scalar functions include `bit_count`, two’s-complement
  operations, and type-preserving integer shifts; `bitwise_and_agg`,
  `bitwise_or_agg`, and `bitwise_xor_agg` support grouped and window queries.
  Distribution functions include `normal_cdf`, `inverse_normal_cdf`,
  `beta_cdf`, `inverse_beta_cdf`, `t_cdf`, and `t_pdf`. The
  `wilson_interval_lower` and `wilson_interval_upper` functions calculate
  confidence bounds from successes, trials, and a z-score.
  `empty_approx_set` and `cardinality` work with HyperLogLog sketches.
  `value_at_quantile` and `values_at_quantiles` read T-Digest and Q-Digest
  sketches. `quantile_at_value` reads the rank of a value in a Q-Digest.
  `hash_counts`, `jaccard_index`, and `intersection_cardinality` work with
  set digests. A set digest can also be cast to HyperLogLog.
  String functions include
  `substring`/`substr`, `replace`, `strpos`, `starts_with`, `ends_with`,
  `trim`, `ltrim`, `rtrim`, `reverse`, `lpad`, `rpad`, `split`, and
  `split_part`, `title_case`, `translate`, `soundex`, `luhn_check`, and
  `concat_ws`. Regular expression functions include `regexp_count`,
  `regexp_extract`, `regexp_extract_all`, `regexp_like`, `regexp_position`,
  `regexp_replace` with replacement text or a lambda, and `regexp_split`.
  Unicode property aliases include categories and scripts, and Unicode 16 block
  names translate to their code point ranges. String positions and padding
  lengths use Unicode code points. `chr`, `codepoint`, `normalize`, `to_utf8`,
  and `from_utf8` work with Unicode values and configurable replacement characters.
  `levenshtein_distance` and `hamming_distance` compare code points, while
  `split_to_map` and `split_to_multimap` create maps from delimited text.
  `word_stem` supports English by default and 20 Snowball language codes.
- Geospatial functions support WKT, WKB, EWKT, EWKB, KML, GeoJSON, Hadoop
  Spatial Framework shapes, planar and
  spherical measurements, spatial predicates, constructive operations, and
  grouped spatial aggregates. Bing tile functions convert between quadkeys,
  coordinates, polygons, and tile arrays. `ST_Transform` uses two-dimensional
  EPSG coordinate systems and their available datum operations.
  `ST_TransformXY` preserves Z coordinates while transforming X and Y.
  `spatial_partitioning` builds a KDB tree using the session's hash partition
  settings. `spatial_partitions` returns the partition IDs intersecting a
  geometry, with an optional distance around its bounds.
- `color` and `rgb` create colors for `render` and `bar`. The rendering
  functions interpolate between colors for values in a supplied range.
- `format` supports Java-style format specifiers for SQL values and uses the
  session language for localized numbers and dates. `format_number` abbreviates
  large numbers with unit symbols. `parse_data_size` and
  `parse_presto_data_size` convert binary data-size units to whole bytes.
- URL functions encode and decode form parameters and extract a URL's protocol,
  host, port, path, query, fragment, or first matching query parameter. URI
  parsing preserves the component behavior of Trino 484.
- Binary functions include Base64, URL-safe Base64, Base32, and hexadecimal
  codecs; big-endian integer and IEEE754 conversions; CRC32; MD5, SHA, and HMAC
  hashes; Murmur3, xxHash64, and SpookyHash v2. VARBINARY also supports
  byte-based substr, reverse, lpad, and rpad.
- JSON literals and values support `CAST(... AS JSON)`, `json_parse`,
  `json_format`, `json_scalar`, `is_json_scalar`, `json_extract`, `json_extract_scalar`, `json_array_get`,
  `json_array_length`, `json_array_contains`, and `json_size`. SQL/JSON query
  functions `JSON_EXISTS`, `JSON_VALUE`, and `JSON_QUERY`, plus the `JSON_TABLE`
  relation, support `PASSING`, typed value and query columns, ordinality, nested
  paths, path plans, wrappers, quote handling, and `ON EMPTY`/`ON ERROR` behaviors.
  Paths support lax and strict modes, context/current/named variables,
  member/descendant access, array indexes and ranges, member/array wildcards,
  arithmetic, and filters with comparisons, boolean logic, `exists`, `starts with`,
  and `is unknown`. Item methods include `double`, `ceiling`, `floor`, `abs`,
  `keyvalue`, `type`, and `size`. Decimal-form number precision, object member
  order, duplicate keys, structural equality, and grouping are preserved.
- `VARIANT` stores typed scalar values, arrays, and objects. Cast JSON or SQL
  values to `VARIANT`, access array elements and object fields with subscripts,
  and cast results back to SQL types. `variant_is_null` checks for a variant
  null. Clients can advertise `VARIANT` for native JSON values or
  `VARIANT_BINARY` for the binary representation in their client capabilities.
- Catalog and connector interfaces with an in-memory connector that divides
  tables into independently readable splits, plus an Iceberg REST connector
  that uses the `iceberg-typescript` scan API.
- Iceberg REST scans pin task groups to a snapshot and distribute data and
  delete-file work across workers using Iceberg's task sizing settings. Iceberg
  `date`, `time`, microsecond and nanosecond timestamps, `int`, `float`, `uuid`,
  `binary`, and `fixed` columns map to their Trino temporal types, `INTEGER`,
  `REAL`, `UUID`, and `VARBINARY` while retaining timestamp precision.
  Format version 3 tables also support native `VARIANT` values.
- Static worker registration, bounded split scheduling, streaming task output,
  and coordinator-side global `DISTINCT` and `LIMIT` processing.
- Query lifecycle states, cancellation, paged results, and the direct
  `/v1/statement` client protocol, with recursive type signatures for decimal,
  temporal, interval, bounded character, ARRAY, MAP, and ROW result columns.

Nested Iceberg list, map, and struct fields are available as Trino ARRAY, MAP,
and named ROW values. SQL can construct and access these values directly:

~~~sql
SELECT
  ARRAY[10, 20][2],
  MAP(ARRAY['north', 'south'], ARRAY[1, 2])['south'],
  CAST(ROW(7, 'ready') AS ROW(id BIGINT, status VARCHAR)).status
~~~

The current engine surface also includes recursive ARRAY, MAP, and ROW types,
named row fields, constructors, casts, one-based subscripts, row field access,
cardinality, element_at, map_keys, map_values, map_entries, and
map_from_entries. Array functions include higher-order transforms and
predicates, stable natural and comparator sorting, and distinct, intersect,
union, and except set operations, along with element membership, position,
removal, overlap checks, zip operations, map filtering, and key/value
transforms, plus array first/last selection, min/max, and flattening. The empty
map constructor is available as MAP(). Nested values work with grouping, joins,
set operations, worker streams, and query results.
Iceberg lists, maps, and structs map recursively to ARRAY, MAP, and named ROW
values.

## Intervals

Year-to-month and day-to-second intervals support typed literals, casts,
comparison, field extraction, arithmetic, and temporal operators:

~~~sql
SELECT
  DATE '2020-01-31' + INTERVAL '1' MONTH,
  INTERVAL '2 03:04:05.125' DAY TO SECOND * 2,
  EXTRACT(HOUR FROM INTERVAL '36' HOUR),
  (TIMESTAMP '2024-01-02 00:00:00.000' - TIMESTAMP '2024-01-01 00:00:00.000') DAY TO SECOND
~~~

Interval literals accept year, month, day, hour, minute, and second
qualifiers, including combined ranges and fractional-second precision.
Extraction follows the interval qualifier: leading fields return their full
value, while lower fields return their component. Date arithmetic follows
calendar month boundaries. Year-month arithmetic uses the timestamp's local
calendar, while day-time arithmetic preserves the instant and time zone.
Parenthesized datetime subtraction accepts an explicit day-time qualifier and
precision.
Day-time intervals retain Trino's approximately 292,000-year range.
`to_milliseconds` converts day-time intervals to milliseconds and truncates
sub-millisecond fractions toward zero.

## Development

```sh
npm run build
npm test
```

The build checks the TypeScript sources. The test suite exercises SQL results,
authorization, protocol encoding, query limits, cancellation, and worker
requests. The engine is organized around query planning, split scheduling,
worker task streams, and connector reads. These boundaries support continued
growth in SQL types, functions, and catalog adapters.

The SQL fixtures in `test/fixtures/trino-484.json` and the
`trino-484-text.json`, `trino-484-format.json`, `trino-484-casts.json`,
`trino-484-data-size.json`, `trino-484-json-map.json`, and
`trino-484-statistics.json` files
record results from Trino 484, including
column names, types, values, and error cases. To refresh them
against a running Trino 484 coordinator, run the following command.

```sh
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-text.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-format.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-casts.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-data-size.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-json-map.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-statistics.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-hll.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-tdigest.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-ordered-aggregates.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-setdigest.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-qdigest.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-geometry.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-spatial-aggregates.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-geometry-edge.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-spatial-algorithms.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-bing-tiles.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-stem.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-geojson-edge.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-transform.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-transform-extended.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-kml.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-hadoop-shapes.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-mercator.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-kdb-tree.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-color.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-variant.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-variant-protocol.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-variant-casts.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-variant-edge.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-variant-hash.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-variant-timestamp.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-variant-nan.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-type-properties.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-joins.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-nearest.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-corresponding.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-table.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-sample.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-grouping.json
python3 scripts/capture-trino-fixtures.py http://localhost:8080 test/fixtures/trino-484-auto.json
python3 scripts/capture-trino-cast-types.py http://localhost:8080 test/fixtures/trino-484-cast-types.json
python3 scripts/capture-trino-functions.py http://localhost:8080 > /tmp/builtin-function-catalog.ts
```

The formatting locale and time-zone data can be regenerated with Java 25.

```sh
java -XX:ActiveProcessorCount=4 -Xmx2g scripts/GenerateFormatLocales.java > src/sql/format-locale-data.ts
java -XX:ActiveProcessorCount=4 -Xmx1g scripts/GenerateZoneOffsets.java > src/sql/format-zone-offsets.ts
```

## License

Apache License 2.0.
