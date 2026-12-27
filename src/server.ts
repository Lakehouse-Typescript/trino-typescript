import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { CatalogManager } from './connectors/connector.js';
import { MemoryConnector } from './connectors/memory.js';
import { QueryEngine } from './execution/engine.js';
import { LocalWorker, RemoteWorker, type Worker } from './execution/worker.js';
import { QueryCapacityError, QueryManager, type QueryPage } from './query-manager.js';
import { clientTypeSignature } from './protocol/type-signature.js';
import type { SessionAuthorizationCheck, SessionContext } from './types.js';
import { hasValidBearerToken, isLoopbackHost } from './http-security.js';

export interface TrinoServerOptions {
  readonly catalogs?: CatalogManager;
  readonly host?: string;
  readonly port?: number;
  readonly pageSize?: number;
  readonly queryClientTimeoutMillis?: number;
  readonly maxRetainedQueries?: number;
  readonly queryRetentionMillis?: number;
  readonly maxRequestBytes?: number;
  readonly maxConcurrentTasks?: number;
  readonly workerUrls?: readonly string[];
  readonly workerAuthToken?: string;
  readonly httpAuthToken?: string;
  readonly workers?: readonly Worker[];
  readonly defaultPath?: string;
  readonly checkCanImpersonateUser?: SessionAuthorizationCheck;
}

export interface TrinoServer {
  readonly httpServer: Server;
  listen(): Promise<void>;
  close(): Promise<void>;
}

class RequestTooLargeError extends Error {}

export function createTrinoServer(options: TrinoServerOptions = {}): TrinoServer & AsyncDisposable {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8080;
  const maxRequestBytes = options.maxRequestBytes ?? 1_048_576;
  if (options.httpAuthToken !== undefined && options.httpAuthToken.length === 0) {
    throw new Error('httpAuthToken cannot be empty');
  }
  if (!isLoopbackHost(host) && options.httpAuthToken === undefined) {
    throw new Error('httpAuthToken is required when binding beyond loopback');
  }
  const catalogs = options.catalogs ?? new CatalogManager()
    .registerFactory('memory', (properties) => {
      if (Object.keys(properties).length > 0) throw new Error('The default memory factory takes no properties');
      return new MemoryConnector();
    })
    .register('memory', new MemoryConnector());
  const workers = options.workers ?? (options.workerUrls !== undefined && options.workerUrls.length > 0
    ? options.workerUrls.map((url, index) => new RemoteWorker(`worker-${index + 1}`, url, options.workerAuthToken))
    : [new LocalWorker('local', catalogs)]);
  const engine = new QueryEngine(
    catalogs,
    workers,
    options.maxConcurrentTasks,
    options.defaultPath,
    options.checkCanImpersonateUser,
  );
  const queryManager = new QueryManager(
    engine,
    options.pageSize ?? 1_000,
    options.queryClientTimeoutMillis,
    options.maxRetainedQueries,
    options.queryRetentionMillis,
  );
  const httpServer = createHttpServer((request, response) => {
    void handleRequest(request, response, queryManager, {
      host,
      port,
      maxRequestBytes,
      ...(options.httpAuthToken === undefined ? {} : { httpAuthToken: options.httpAuthToken }),
    });
  });

  return {
    httpServer,
    async listen() {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        httpServer.once('error', onError);
        httpServer.listen(port, host, () => {
          httpServer.off('error', onError);
          resolve();
        });
      });
    },
    [Symbol.asyncDispose]() {
      return this.close();
    },
    async close() {
      if (!httpServer.listening) return;
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => error === undefined ? resolve() : reject(error));
      });
    },
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  queries: QueryManager,
  options: {
    readonly host: string;
    readonly port: number;
    readonly maxRequestBytes: number;
    readonly httpAuthToken?: string;
  },
): Promise<void> {
  try {
    if (options.httpAuthToken !== undefined
      && !hasValidBearerToken(request.headers.authorization, options.httpAuthToken)) {
      request.resume();
      writeJson(response, 401, { error: 'Unauthorized' }, { 'www-authenticate': 'Bearer' });
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/v1/info') {
      writeJson(response, 200, {
        nodeVersion: { version: '0.2.0' },
        environment: 'development',
        coordinator: true,
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/statement') {
      const sql = await readBody(request, options.maxRequestBytes);
      if (sql.trim().length === 0) {
        writeJson(response, 400, { error: 'SQL statement is empty' });
        return;
      }
      const page = await queries.submit(sql, sessionFrom(request));
      writeJson(response, 200, formatPage(page, request, options), protocolHeaders(page));
      return;
    }

    const statementPath = /^\/v1\/statement\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (statementPath !== null) {
      const queryId = statementPath[1] ?? '';
      const pageNumber = Number(statementPath[2]);
      if (request.method === 'GET') {
        const page = await queries.fetchPage(queryId, pageNumber);
        writeJson(response, 200, formatPage(page, request, options), protocolHeaders(page));
        return;
      }
      if (request.method === 'DELETE') {
        queries.cancel(queryId);
        response.writeHead(204);
        response.end();
        return;
      }
    }

    const queryPath = /^\/v1\/query\/([^/]+)$/.exec(url.pathname);
    if (queryPath !== null && request.method === 'DELETE') {
      queries.cancel(queryPath[1] ?? '');
      response.writeHead(204);
      response.end();
      return;
    }

    writeJson(response, 404, { error: 'Not found' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const statusCode = error instanceof RequestTooLargeError
      ? 413
      : error instanceof QueryCapacityError
        ? 503
      : message.includes('does not exist') || message.includes('has no page')
        ? 404
        : 500;
    writeJson(response, statusCode, { error: message });
  }
}

function sessionFrom(request: IncomingMessage): SessionContext {
  const properties: Record<string, string> = {};
  for (const entry of header(request, 'x-trino-session')?.split(',') ?? []) {
    const separator = entry.indexOf('=');
    if (separator < 1) continue;
    const key = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();
    if (key.length > 0) properties[key] = decodeHeaderValue(value);
  }
  const catalog = header(request, 'x-trino-catalog');
  const schema = header(request, 'x-trino-schema');
  const source = header(request, 'x-trino-source');
  const timeZone = header(request, 'x-trino-time-zone');
  const language = header(request, 'x-trino-language');
  const path = header(request, 'x-trino-path');
  const clientCapabilities = header(request, 'x-trino-client-capabilities')
    ?.split(',')
    .map((capability) => capability.trim())
    .filter((capability) => capability.length > 0);
  const preparedStatements = preparedStatementsFrom(header(request, 'x-trino-prepared-statement'));
  const selectedRoles = selectedRolesFrom(header(request, 'x-trino-role'));
  const transactionId = header(request, 'x-trino-transaction-id');
  const user = header(request, 'x-trino-user') ?? 'trino';
  const originalUser = header(request, 'x-trino-original-user') ?? user;
  return {
    user,
    originalUser,
    ...(catalog === undefined ? {} : { catalog }),
    ...(schema === undefined ? {} : { schema }),
    ...(source === undefined ? {} : { source }),
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(language === undefined ? {} : { language }),
    ...(path === undefined || path.trim().length === 0 ? {} : { path }),
    ...(clientCapabilities === undefined ? {} : { clientCapabilities }),
    properties,
    ...(preparedStatements === undefined ? {} : { preparedStatements }),
    ...(selectedRoles === undefined ? {} : { selectedRoles }),
    ...(transactionId === undefined || transactionId.trim().toUpperCase() === 'NONE'
      ? {}
      : { transactionId }),
  };
}

function selectedRolesFrom(value: string | undefined): Readonly<Record<string, string>> | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const selectedRoles = Object.create(null) as Record<string, string>;
  for (const entry of value.split(',')) {
    const separator = entry.indexOf('=');
    if (separator < 1) throw new Error('Malformed X-Trino-Role header');
    const catalog = decodeHeaderValue(entry.slice(0, separator).trim());
    if (catalog.length === 0) throw new Error('Malformed X-Trino-Role header');
    selectedRoles[catalog.toLocaleLowerCase('en-US')] = decodeHeaderValue(entry.slice(separator + 1).trim());
  }
  return selectedRoles;
}

function preparedStatementsFrom(value: string | undefined): Readonly<Record<string, string>> | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const preparedStatements = Object.create(null) as Record<string, string>;
  for (const entry of value.split(',')) {
    const separator = entry.indexOf('=');
    if (separator < 1) throw new Error('Malformed X-Trino-Prepared-Statement header');
    const name = entry.slice(0, separator).trim();
    if (name.length === 0) throw new Error('Malformed X-Trino-Prepared-Statement header');
    preparedStatements[name] = decodeHeaderValue(entry.slice(separator + 1).trim());
  }
  return preparedStatements;
}

function protocolHeaders(page: QueryPage): Record<string, string> {
  return {
    ...(page.addedPrepare === undefined ? {} : { 'X-Trino-Added-Prepare': page.addedPrepare }),
    ...(page.deallocatedPrepare === undefined ? {} : { 'X-Trino-Deallocated-Prepare': page.deallocatedPrepare }),
    ...(page.setCatalog === undefined ? {} : { 'X-Trino-Set-Catalog': page.setCatalog }),
    ...(page.setSchema === undefined ? {} : { 'X-Trino-Set-Schema': page.setSchema }),
    ...(page.setSession === undefined ? {} : { 'X-Trino-Set-Session': page.setSession }),
    ...(page.setAuthorizationUser === undefined
      ? {}
      : { 'X-Trino-Set-Authorization-User': page.setAuthorizationUser }),
    ...(page.resetAuthorizationUser ? { 'X-Trino-Reset-Authorization-User': 'true' } : {}),
    ...(page.clearSession === undefined ? {} : { 'X-Trino-Clear-Session': page.clearSession }),
    ...(page.setPath === undefined ? {} : { 'X-Trino-Set-Path': page.setPath }),
    ...(page.setRole === undefined ? {} : { 'X-Trino-Set-Role': page.setRole }),
    ...(page.startedTransactionId === undefined
      ? {}
      : { 'X-Trino-Started-Transaction-Id': page.startedTransactionId }),
    ...(page.clearTransactionId ? { 'X-Trino-Clear-Transaction-Id': 'true' } : {}),
  };
}

function formatPage(
  page: QueryPage,
  request: IncomingMessage,
  options: { readonly host: string; readonly port: number },
): Record<string, unknown> {
  const protocol = header(request, 'x-forwarded-proto') ?? 'http';
  const host = header(request, 'x-forwarded-host') ?? header(request, 'host') ?? `${options.host}:${options.port}`;
  const base = `${protocol}://${host}`;
  const capabilities = new Set((header(request, 'x-trino-client-capabilities') ?? '')
    .split(',')
    .map((capability) => capability.trim().toUpperCase())
    .filter((capability) => capability.length > 0));
  return {
    id: page.queryId,
    infoUri: `${base}/v1/query/${page.queryId}`,
    partialCancelUri: `${base}/v1/query/${page.queryId}`,
    ...(page.nextPage === undefined ? {} : { nextUri: `${base}/v1/statement/${page.queryId}/${page.nextPage}` }),
    ...(page.updateType === undefined ? {} : { updateType: page.updateType }),
    ...(page.updateCount === undefined ? {} : { updateCount: page.updateCount }),
    ...(page.columns.length === 0 ? {} : {
      columns: page.columns.map((column) => {
        return {
          name: column.name,
          type: column.type,
          typeSignature: clientTypeSignature(column.type, {
            parametricDateTime: capabilities.has('PARAMETRIC_DATETIME'),
            parametricInterval: capabilities.has('PARAMETRIC_INTERVAL'),
          }),
        };
      }),
      data: page.data,
    }),
    stats: page.stats,
    ...(page.error === undefined ? {} : { error: page.error }),
  };
}

async function readBody(request: IncomingMessage, maximumBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += data.length;
    if (size > maximumBytes) throw new RequestTooLargeError(`SQL statement exceeds ${maximumBytes} bytes`);
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(body, (_key, value: unknown) => {
    if (typeof value === 'bigint' || (typeof value === 'number' && Object.is(value, -0))) {
      const json = JSON as typeof JSON & { rawJSON(text: string): unknown };
      return json.rawJSON(typeof value === 'bigint' ? value.toString() : '-0.0');
    }
    return value;
  }));
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function decodeHeaderValue(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll('+', ' '));
  } catch {
    return value;
  }
}
