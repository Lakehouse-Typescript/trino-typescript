#!/usr/bin/env node
import { createRequire } from 'node:module';
import { RestCatalog } from 'iceberg-typescript';
import { CatalogManager } from './connectors/connector.js';
import { IcebergRestConnector } from './connectors/iceberg-rest.js';
import { MemoryConnector } from './connectors/memory.js';
import { createTrinoServer } from './server.js';
import { createTrinoWorkerServer } from './worker-server.js';

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === 'trino-ts' || invokedName === 'trino-typescript'
  ? invokedName
  : 'trino-server';
if (process.argv.length === 3 && process.argv[2] === '--version') {
  const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
  console.log(version);
  process.exit(0);
}
if (process.argv.length === 3 && ['--help', '-h', 'help'].includes(process.argv[2] ?? '')) {
  console.log(`Usage: ${cliName} [options]

Start a Trino coordinator or worker. Set TRINO_ROLE to coordinator or worker.
TRINO_HTTP_HOST and TRINO_HTTP_PORT select the listening address.

Options:
  -h, --help  Show this help
  --version   Print the installed version

Example:
  TRINO_ROLE=coordinator TRINO_HTTP_PORT=8080 ${cliName}`);
  process.exit(0);
}
if (process.argv.length > 2) {
  console.error(`${cliName}: Unexpected argument ${process.argv[2]}. Run ${cliName} --help for usage.`);
  process.exit(2);
}

const host = process.env.TRINO_HTTP_HOST ?? '127.0.0.1';
const role = process.env.TRINO_ROLE ?? 'coordinator';
if (role !== 'coordinator' && role !== 'worker') throw new Error(`Invalid TRINO_ROLE ${role}`);
const port = parsePort(process.env.TRINO_HTTP_PORT ?? (role === 'worker' ? '8081' : '8080'));
const workerAuthToken = process.env.TRINO_WORKER_AUTH_TOKEN;
const httpAuthToken = process.env.TRINO_HTTP_AUTH_TOKEN;
const memory = new MemoryConnector();
memory.registerTable('default', 'numbers', [
  { value: 1 },
  { value: 2 },
  { value: 3 },
], [{ name: 'value', type: 'bigint', nullable: false }]);

const catalogs = new CatalogManager()
  .registerFactory('memory', createMemoryConnector)
  .registerFactory('iceberg', createIcebergRestConnector)
  .register('memory', memory);
const icebergUrl = process.env.TRINO_ICEBERG_REST_CATALOG_URL?.trim();
if (icebergUrl) {
  const catalogName = process.env.TRINO_ICEBERG_CATALOG_NAME?.trim() || 'iceberg';
  const warehouse = process.env.TRINO_ICEBERG_WAREHOUSE?.trim();
  const token = process.env.TRINO_ICEBERG_TOKEN;
  const icebergCatalog = await RestCatalog.connect(icebergUrl, {
    ...(warehouse ? { warehouse } : {}),
    ...(token ? { token } : {}),
  });
  catalogs.register(catalogName, new IcebergRestConnector(icebergCatalog));
}
if (role === 'worker') {
  const nodeId = process.env.TRINO_NODE_ID ?? `worker-${port}`;
  const maxExchangeBytes = parseOptionalPositiveInteger(process.env.TRINO_MAX_EXCHANGE_BYTES);
  const maxSpillBytes = parseOptionalNonNegativeInteger(process.env.TRINO_MAX_SPILL_BYTES);
  const maxTotalExchangeBytes = parseOptionalNonNegativeInteger(process.env.TRINO_MAX_TOTAL_EXCHANGE_BYTES);
  const maxTotalSpillBytes = parseOptionalNonNegativeInteger(process.env.TRINO_MAX_TOTAL_SPILL_BYTES);
  const maxConcurrentExchanges = parseOptionalPositiveInteger(process.env.TRINO_MAX_CONCURRENT_EXCHANGES);
  const workerMaxConcurrentTasks = parseOptionalPositiveInteger(process.env.TRINO_WORKER_MAX_CONCURRENT_TASKS);
  const spillDirectory = process.env.TRINO_SPILL_DIRECTORY?.trim();
  const worker = createTrinoWorkerServer({
    catalogs,
    host,
    port,
    nodeId,
    ...(workerAuthToken === undefined ? {} : { authToken: workerAuthToken }),
    ...(maxExchangeBytes === undefined ? {} : { maxExchangeBytes }),
    ...(maxSpillBytes === undefined ? {} : { maxSpillBytes }),
    ...(maxTotalExchangeBytes === undefined ? {} : { maxTotalExchangeBytes }),
    ...(maxTotalSpillBytes === undefined ? {} : { maxTotalSpillBytes }),
    ...(maxConcurrentExchanges === undefined ? {} : { maxConcurrentExchanges }),
    ...(workerMaxConcurrentTasks === undefined ? {} : { maxConcurrentTasks: workerMaxConcurrentTasks }),
    ...(spillDirectory === undefined || spillDirectory.length === 0 ? {} : { spillDirectory }),
  });
  await worker.listen();
  process.stdout.write(`Trino worker ${nodeId} listening on http://${host}:${port}\n`);
  const shutdown = async () => await worker.close();
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
} else {
  const workerUrls = (process.env.TRINO_WORKERS ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
  const maxConcurrentTasks = parseOptionalPositiveInteger(process.env.TRINO_MAX_CONCURRENT_TASKS);
  const queryClientTimeoutMillis = parseOptionalPositiveInteger(process.env.TRINO_QUERY_CLIENT_TIMEOUT_MS);
  const maxRetainedQueries = parseOptionalPositiveInteger(process.env.TRINO_MAX_RETAINED_QUERIES);
  const queryRetentionMillis = parseOptionalPositiveInteger(process.env.TRINO_QUERY_RETENTION_MS);
  const defaultPath = process.env.TRINO_SQL_PATH?.trim();
  const coordinator = createTrinoServer({
    catalogs,
    host,
    port,
    workerUrls,
    ...(workerAuthToken === undefined ? {} : { workerAuthToken }),
    ...(httpAuthToken === undefined ? {} : { httpAuthToken }),
    ...(maxConcurrentTasks === undefined ? {} : { maxConcurrentTasks }),
    ...(queryClientTimeoutMillis === undefined ? {} : { queryClientTimeoutMillis }),
    ...(maxRetainedQueries === undefined ? {} : { maxRetainedQueries }),
    ...(queryRetentionMillis === undefined ? {} : { queryRetentionMillis }),
    ...(defaultPath === undefined || defaultPath.length === 0 ? {} : { defaultPath }),
  });
  await coordinator.listen();
  process.stdout.write(`Trino coordinator listening on http://${host}:${port}\n`);
  if (workerUrls.length > 0) process.stdout.write(`Registered ${workerUrls.length} remote worker(s)\n`);
  const shutdown = async () => await coordinator.close();
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error(`Invalid HTTP port ${value}`);
  return port;
}

function parseOptionalPositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Invalid positive integer ${value}`);
  return parsed;
}

function parseOptionalNonNegativeInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid nonnegative integer ${value}`);
  return parsed;
}

function createMemoryConnector(properties: Readonly<Record<string, string>>): MemoryConnector {
  assertCatalogProperties(properties, ['split-size']);
  const splitSize = propertyValue(properties, 'split-size');
  if (splitSize === undefined) return new MemoryConnector();
  return new MemoryConnector(parsePositiveInteger(splitSize, 'split-size'));
}

async function createIcebergRestConnector(
  properties: Readonly<Record<string, string>>,
): Promise<IcebergRestConnector> {
  assertCatalogProperties(properties, ['uri', 'warehouse', 'token']);
  const uri = propertyValue(properties, 'uri');
  if (uri === undefined || uri.trim().length === 0) throw new Error('Iceberg catalogs require a uri property');
  const warehouse = propertyValue(properties, 'warehouse');
  const token = propertyValue(properties, 'token');
  const catalog = await RestCatalog.connect(uri, {
    ...(warehouse === undefined ? {} : { warehouse }),
    ...(token === undefined ? {} : { token }),
  });
  return new IcebergRestConnector(catalog);
}

function assertCatalogProperties(properties: Readonly<Record<string, string>>, allowed: readonly string[]): void {
  const allowedNames = new Set(allowed.map((name) => name.toLowerCase()));
  const unknown = Object.keys(properties).find((name) => !allowedNames.has(name.toLowerCase()));
  if (unknown !== undefined) throw new Error(`Unknown catalog property ${unknown}`);
}

function propertyValue(properties: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.entries(properties).find(([property]) => property.toLowerCase() === name.toLowerCase())?.[1];
}

function parsePositiveInteger(value: string, property: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Catalog property ${property} must be a positive integer`);
  return parsed;
}
