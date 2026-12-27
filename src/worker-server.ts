import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CatalogManager } from './connectors/connector.js';
import { LocalWorker } from './execution/worker.js';
import type {
  PartitionedJoinBuildRows,
  PartitionedJoinExchangeInput,
  PartitionedJoinTask,
  WorkerTask,
} from './execution/task.js';
import { parseProtocolJson, stringifyProtocolJson } from './protocol/json.js';
import type { ConnectorSession, Row } from './types.js';
import { hasValidBearerToken, isLoopbackHost } from './http-security.js';
import { TrinoSqlError } from './sql/errors.js';

export interface TrinoWorkerServerOptions {
  readonly catalogs: CatalogManager;
  readonly nodeId?: string;
  readonly host?: string;
  readonly port?: number;
  readonly maxRequestBytes?: number;
  readonly maxJoinRequestBytes?: number;
  readonly maxExchangeBytes?: number;
  readonly maxSpillBytes?: number;
  readonly maxTotalExchangeBytes?: number;
  readonly maxTotalSpillBytes?: number;
  readonly maxConcurrentExchanges?: number;
  readonly maxConcurrentTasks?: number;
  readonly spillDirectory?: string;
  readonly authToken?: string;
}

export interface TrinoWorkerServer {
  readonly httpServer: Server;
  listen(): Promise<void>;
  close(): Promise<void>;
}

export function createTrinoWorkerServer(options: TrinoWorkerServerOptions): TrinoWorkerServer & AsyncDisposable {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8081;
  const authToken = options.authToken;
  if (authToken !== undefined && authToken.length === 0) throw new Error('Worker authToken cannot be empty');
  if (!isLoopbackHost(host) && authToken === undefined) {
    throw new Error('Worker authToken is required when binding beyond loopback');
  }
  const maxRequestBytes = options.maxRequestBytes ?? 8_388_608;
  const maxJoinRequestBytes = options.maxJoinRequestBytes ?? 268_435_456;
  const exchanges = new WorkerExchangeStore(
    options.maxExchangeBytes ?? 268_435_456,
    options.maxSpillBytes ?? 1_073_741_824,
    options.maxTotalExchangeBytes ?? 1_073_741_824,
    options.maxTotalSpillBytes ?? 4_294_967_296,
    options.maxConcurrentExchanges ?? 32,
    options.spillDirectory,
  );
  const taskGate = new WorkerTaskGate(options.maxConcurrentTasks ?? 4);
  const nodeId = options.nodeId ?? 'worker';
  const worker = new LocalWorker(nodeId, options.catalogs, authToken);
  const httpServer = createHttpServer((request, response) => {
    const isTaskRequest = isWorkerTaskRequest(request);
    const taskRequestAuthorized = authToken === undefined || hasValidBearerToken(request.headers.authorization, authToken);
    const releaseTask = isTaskRequest && taskRequestAuthorized ? taskGate.tryAcquire() : undefined;
    if (isTaskRequest && taskRequestAuthorized && releaseTask === undefined) {
      request.resume();
      writeJson(response, 503, { error: 'Worker reached maxConcurrentTasks' });
      return;
    }
    void handleWorkerRequest(
      request,
      response,
      worker,
      options.catalogs,
      exchanges,
      nodeId,
      maxRequestBytes,
      maxJoinRequestBytes,
      authToken,
    ).catch((error: unknown) => {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const statusCode = error instanceof RequestTooLargeError ? 413 : 400;
      writeJson(response, statusCode, { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => releaseTask?.());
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
      await exchanges.close();
    },
  };
}

async function handleWorkerRequest(
  request: IncomingMessage,
  response: ServerResponse,
  worker: LocalWorker,
  catalogs: CatalogManager,
  exchanges: WorkerExchangeStore,
  nodeId: string,
  maxRequestBytes: number,
  maxJoinRequestBytes: number,
  authToken?: string,
): Promise<void> {
  if (authToken !== undefined && !hasValidBearerToken(request.headers.authorization, authToken)) {
    request.resume();
    writeJson(response, 401, { error: 'Unauthorized' }, { 'www-authenticate': 'Bearer' });
    return;
  }
  let url: URL;
  try {
    url = new URL(request.url ?? '/', 'http://localhost');
  } catch {
    writeJson(response, 400, { error: 'Malformed request path' });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/v1/worker/info') {
    writeJson(response, 200, { nodeId, catalogs: catalogs.listCatalogs() });
    return;
  }
  const exchangePath = /^\/v1\/exchange\/([^/]+)$/.exec(url.pathname);
  if (exchangePath !== null && request.method === 'PUT') {
    try {
      const command = parseProtocolJson<{ readonly buildSide?: unknown }>(await readBody(request, maxRequestBytes));
      if (command.buildSide !== 'left' && command.buildSide !== 'right') {
        throw new Error('Exchange open requests require a build side');
      }
      exchanges.open(decodeURIComponent(exchangePath[1] ?? ''), command.buildSide);
      response.writeHead(201);
      response.end();
    } catch (error) {
      const statusCode = error instanceof WorkerCapacityError ? 503 : error instanceof RequestTooLargeError ? 413 : 400;
      writeJson(response, statusCode, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (exchangePath !== null && request.method === 'DELETE') {
    try {
      await exchanges.clear(decodeURIComponent(exchangePath[1] ?? ''));
      response.writeHead(204);
      response.end();
    } catch (error) {
      writeJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const exchangeInputPath = /^\/v1\/exchange\/([^/]+)\/(left|right)$/.exec(url.pathname);
  if (exchangeInputPath !== null && request.method === 'POST') {
    try {
      const exchangeId = decodeURIComponent(exchangeInputPath[1] ?? '');
      const side = exchangeInputPath[2] as 'left' | 'right';
      const input = parseProtocolJson<{ readonly rows?: unknown }>(await readBody(request, maxJoinRequestBytes));
      if (!Array.isArray(input.rows) || !input.rows.every(isExchangeRow)) {
        throw new Error('Exchange requests require an array of rows');
      }
      await exchanges.append(exchangeId, side, input.rows);
      response.writeHead(204);
      response.end();
    } catch (error) {
      const statusCode = error instanceof RequestTooLargeError ? 413 : 400;
      writeJson(response, statusCode, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const exchangeFinishPath = /^\/v1\/exchange\/([^/]+)\/(left|right)\/finish$/.exec(url.pathname);
  if (exchangeFinishPath !== null && request.method === 'POST') {
    try {
      await exchanges.finish(
        decodeURIComponent(exchangeFinishPath[1] ?? ''),
        exchangeFinishPath[2] as 'left' | 'right',
      );
      response.writeHead(204);
      response.end();
    } catch (error) {
      writeJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (request.method === 'POST' && url.pathname === '/v1/transaction') {
    try {
      const command = parseProtocolJson<{
        readonly operation?: unknown;
        readonly transactionId?: unknown;
        readonly readOnly?: unknown;
      }>(await readBody(request, maxRequestBytes));
      if (typeof command.transactionId !== 'string' || command.transactionId.length === 0) {
        throw new Error('Transaction requests require a transactionId');
      }
      if (command.operation === 'begin') {
        if (typeof command.readOnly !== 'boolean') throw new Error('Transaction begin requires readOnly');
        await catalogs.beginTransaction(command.transactionId, command.readOnly);
      } else if (command.operation === 'prepare') {
        await catalogs.prepareTransaction(command.transactionId);
      } else if (command.operation === 'commit') {
        await catalogs.commitTransaction(command.transactionId);
      } else if (command.operation === 'rollback') {
        await catalogs.rollbackTransaction(command.transactionId);
      } else {
        throw new Error('Unknown transaction operation');
      }
      writeJson(response, 200, { transactionId: command.transactionId });
    } catch (error) {
      const statusCode = error instanceof RequestTooLargeError ? 413 : 400;
      writeJson(response, statusCode, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (request.method === 'POST' && url.pathname === '/v1/catalog') {
    try {
      const command = parseProtocolJson<{
        readonly operation?: unknown;
        readonly name?: unknown;
        readonly connectorType?: unknown;
        readonly properties?: unknown;
      }>(await readBody(request, maxRequestBytes));
      if (typeof command.name !== 'string' || command.name.length === 0) {
        throw new Error('Catalog requests require a name');
      }
      if (command.operation === 'create') {
        if (typeof command.connectorType !== 'string' || command.connectorType.length === 0) {
          throw new Error('Catalog create requests require a connectorType');
        }
        await catalogs.createCatalog(command.name, command.connectorType, catalogProperties(command.properties));
      } else if (command.operation === 'drop') {
        await catalogs.dropCatalog(command.name);
      } else {
        throw new Error('Unknown catalog operation');
      }
      writeJson(response, 200, { name: command.name });
    } catch (error) {
      const statusCode = error instanceof RequestTooLargeError ? 413 : 400;
      writeJson(response, statusCode, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (request.method === 'POST' && url.pathname === '/v1/join-task') {
    let task: PartitionedJoinTask;
    let exchangeInput: PartitionedJoinExchangeInput | undefined;
    try {
      task = await readPartitionedJoinTask(request, maxJoinRequestBytes);
      if (task.exchangeId !== undefined) {
        if (task.buildSide === undefined) throw new Error('Join exchange requires a build side');
        exchangeInput = exchanges.beginJoin(task.exchangeId, task.buildSide);
      }
    } catch (error) {
      const statusCode = error instanceof RequestTooLargeError ? 413 : 400;
      writeJson(response, statusCode, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableEnded) controller.abort();
    });
    request.on('aborted', () => controller.abort());
    response.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-trino-worker-id': nodeId,
      'x-trino-spilled-bytes': String(exchangeInput?.buildRows.spilledBytes ?? 0),
    });
    try {
      for await (const values of worker.executePartitionedJoin(task, controller.signal, exchangeInput)) {
        if (response.destroyed) return;
        await writeLine(response, stringifyProtocolJson({ kind: 'row', values }));
      }
      if (!response.destroyed) response.end();
    } catch (error) {
      if (response.destroyed) return;
      const message = error instanceof Error ? error.message : String(error);
      await writeLine(response, stringifyProtocolJson({
        kind: 'error', message, ...(error instanceof TrinoSqlError ? { errorName: error.errorName } : {}),
      }));
      response.end();
    } finally {
      if (task.exchangeId !== undefined) {
        await exchanges.complete(task.exchangeId).catch((error: unknown) => {
          process.stderr.write(`Failed to clean exchange ${task.exchangeId}: ${error instanceof Error ? error.message : String(error)}\n`);
        });
      }
    }
    return;
  }
  if (request.method !== 'POST' || url.pathname !== '/v1/task') {
    writeJson(response, 404, { error: 'Not found' });
    return;
  }

  let task: WorkerTask;
  try {
    task = parseWorkerTask(parseProtocolJson<unknown>(await readBody(request, maxRequestBytes)));
  } catch (error) {
    const statusCode = error instanceof RequestTooLargeError ? 413 : 400;
    writeJson(response, statusCode, { error: error instanceof Error ? error.message : String(error) });
    return;
  }

  const controller = new AbortController();
  response.on('close', () => {
    if (!response.writableEnded) controller.abort();
  });
  request.on('aborted', () => controller.abort());
  response.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-trino-worker-id': nodeId,
  });

  try {
    for await (const values of worker.execute(task, controller.signal)) {
      if (response.destroyed) return;
      await writeLine(response, stringifyProtocolJson({ kind: 'row', values }));
    }
    if (!response.destroyed) response.end();
  } catch (error) {
    if (response.destroyed) return;
    const message = error instanceof Error ? error.message : String(error);
    await writeLine(response, stringifyProtocolJson({
      kind: 'error', message, ...(error instanceof TrinoSqlError ? { errorName: error.errorName } : {}),
    }));
    response.end();
  }
}

function parseWorkerTask(value: unknown): WorkerTask {
  if (value === null || typeof value !== 'object') throw new Error('Task request must be a JSON object');
  const task = value as Partial<WorkerTask>;
  if (typeof task.taskId !== 'string' || task.taskId.length === 0) throw new Error('Task request requires taskId');
  if (!Array.isArray(task.projections)) throw new Error('Task request requires projections');
  if (task.exchangeSink !== undefined && !isExchangeSink(task.exchangeSink)) {
    throw new Error('Task request has malformed exchange output metadata');
  }
  if (task.source?.kind === 'single') return task as WorkerTask;
  if (task.source?.kind !== 'scan') throw new Error('Task request has an unknown source');
  const source = task.source;
  if (
    typeof source.catalog !== 'string'
    || typeof source.schema !== 'string'
    || typeof source.table !== 'string'
    || source.split === null
    || typeof source.split !== 'object'
    || !Array.isArray(source.columns)
    || !isConnectorSession(source.connectorSession)
  ) {
    throw new Error('Scan task is missing catalog, table, split, or column metadata');
  }
  return task as WorkerTask;
}

function parsePartitionedJoinTask(value: unknown): PartitionedJoinTask {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Join task request must be a JSON object');
  }
  const task = value as Partial<PartitionedJoinTask>;
  if (typeof task.taskId !== 'string' || task.taskId.length === 0
    || !['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS'].includes(task.joinType ?? '')
    || (task.exchangeId !== undefined && (typeof task.exchangeId !== 'string' || task.exchangeId.length === 0))
    || (task.exchangeId !== undefined && task.buildSide !== 'left' && task.buildSide !== 'right')
    || !Array.isArray(task.leftRows) || !Array.isArray(task.rightRows)
    || !Array.isArray(task.leftKeys) || !Array.isArray(task.rightKeys)
    || !Array.isArray(task.hashKeys)
    || (task.joinType === 'CROSS' ? task.hashKeys.length !== 0 : task.hashKeys.length === 0)) {
    throw new Error('Join task request is missing join type, rows, or key metadata');
  }
  if (![...task.leftKeys, ...task.rightKeys].every((key) => typeof key === 'string')
    || !task.hashKeys.every((key) => key !== null && typeof key === 'object'
      && typeof key.leftKey === 'string' && typeof key.rightKey === 'string')) {
    throw new Error('Join task request has malformed key metadata');
  }
  if (![...task.leftRows, ...task.rightRows].every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))) {
    throw new Error('Join task rows must be objects');
  }
  if (task.condition !== undefined && (task.condition === null || typeof task.condition !== 'object')) {
    throw new Error('Join task condition must be an expression object');
  }
  return task as PartitionedJoinTask;
}

async function readPartitionedJoinTask(
  request: IncomingMessage,
  maximumBytes: number,
): Promise<PartitionedJoinTask> {
  let metadata: Omit<PartitionedJoinTask, 'leftRows' | 'rightRows'> | undefined;
  const leftRows: PartitionedJoinTask['leftRows'][number][] = [];
  const rightRows: PartitionedJoinTask['rightRows'][number][] = [];
  let buffer = '';
  let totalBytes = 0;
  const decoder = new TextDecoder();
  const consume = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    const record = parseProtocolJson<{ readonly kind?: string; readonly task?: unknown; readonly row?: unknown }>(trimmed);
    if (record.kind === 'header') {
      if (metadata !== undefined || record.task === null || typeof record.task !== 'object' || Array.isArray(record.task)) {
        throw new Error('Join task stream has malformed metadata');
      }
      const checked = parsePartitionedJoinTask({
        ...(record.task as Record<string, unknown>),
        leftRows: [],
        rightRows: [],
      });
      const { leftRows: _leftRows, rightRows: _rightRows, ...taskMetadata } = checked;
      metadata = taskMetadata;
      return;
    }
    if (metadata === undefined || record.row === null || typeof record.row !== 'object' || Array.isArray(record.row)) {
      throw new Error('Join task stream has a row before valid metadata');
    }
    if (record.kind === 'left') leftRows.push(record.row as PartitionedJoinTask['leftRows'][number]);
    else if (record.kind === 'right') rightRows.push(record.row as PartitionedJoinTask['rightRows'][number]);
    else throw new Error('Join task stream contains an unknown record');
  };

  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += data.length;
    if (totalBytes > maximumBytes) throw new RequestTooLargeError(`Join task request exceeds ${maximumBytes} bytes`);
    buffer += decoder.decode(data, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      consume(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim().length > 0) consume(buffer);
  if (metadata === undefined) throw new Error('Join task stream is missing metadata');
  return { ...metadata, leftRows, rightRows };
}

function isConnectorSession(value: unknown): value is ConnectorSession {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const session = value as Partial<ConnectorSession>;
  if (typeof session.user !== 'string' || typeof session.catalog !== 'string'
    || typeof session.schema !== 'string' || session.properties === null
    || typeof session.properties !== 'object' || Array.isArray(session.properties)) {
    return false;
  }
  if (session.source !== undefined && typeof session.source !== 'string') return false;
  if (session.timeZone !== undefined && typeof session.timeZone !== 'string') return false;
  if (session.language !== undefined && typeof session.language !== 'string') return false;
  if (session.transactionId !== undefined && typeof session.transactionId !== 'string') return false;
  return Object.values(session.properties).every((property) => typeof property === 'string');
}

function isExchangeRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isExchangeSink(value: unknown): value is NonNullable<WorkerTask['exchangeSink']> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const sink = value as Partial<NonNullable<WorkerTask['exchangeSink']>>;
  const distribution = sink.distribution ?? 'hash';
  return typeof sink.exchangeId === 'string' && sink.exchangeId.length > 0
    && (sink.side === 'left' || sink.side === 'right')
    && Array.isArray(sink.outputKeys) && sink.outputKeys.every((key) => typeof key === 'string')
    && (distribution === 'hash' || distribution === 'broadcast' || distribution === 'roundRobin')
    && Array.isArray(sink.hashKeys)
    && (distribution === 'hash' ? sink.hashKeys.length > 0 : sink.hashKeys.length === 0)
    && sink.hashKeys.every((key) => typeof key === 'string')
    && Array.isArray(sink.targets) && sink.targets.length > 0
    && sink.targets.every((target) => target !== null && typeof target === 'object'
      && typeof target.workerId === 'string' && typeof target.endpoint === 'string');
}

class WorkerExchangeStore {
  readonly #exchanges = new Map<string, {
    readonly buildSide: 'left' | 'right';
    readonly buildRows: SpillableBuildRows;
    readonly probeQueue: AsyncRowQueue;
    buildClosing: boolean;
    buildFinished: boolean;
    probeFinished: boolean;
    joinStarted: boolean;
    closed: boolean;
  }>();
  readonly #memoryBudget: ByteBudget;
  readonly #spillBudget: ByteBudget;

  constructor(
    private readonly maximumInMemoryBytes: number,
    private readonly maximumSpillBytes: number,
    maximumTotalInMemoryBytes: number,
    maximumTotalSpillBytes: number,
    private readonly maximumConcurrentExchanges: number,
    private readonly spillDirectory?: string,
  ) {
    if (!Number.isSafeInteger(maximumInMemoryBytes) || maximumInMemoryBytes < 1) {
      throw new RangeError('maxExchangeBytes must be a positive safe integer');
    }
    if (!Number.isSafeInteger(maximumSpillBytes) || maximumSpillBytes < 0) {
      throw new RangeError('maxSpillBytes must be a nonnegative safe integer');
    }
    if (!Number.isSafeInteger(maximumConcurrentExchanges) || maximumConcurrentExchanges < 1) {
      throw new RangeError('maxConcurrentExchanges must be a positive safe integer');
    }
    this.#memoryBudget = new ByteBudget(maximumTotalInMemoryBytes, 'maxTotalExchangeBytes');
    this.#spillBudget = new ByteBudget(maximumTotalSpillBytes, 'maxTotalSpillBytes');
  }

  open(exchangeId: string, buildSide: 'left' | 'right'): void {
    if (exchangeId.length === 0 || this.#exchanges.has(exchangeId)) {
      throw new Error('Exchange already exists or has an empty id');
    }
    if (this.#exchanges.size >= this.maximumConcurrentExchanges) {
      throw new WorkerCapacityError(`Worker reached maxConcurrentExchanges (${this.maximumConcurrentExchanges})`);
    }
    this.#exchanges.set(exchangeId, {
      buildSide,
      buildRows: new SpillableBuildRows(
        exchangeId,
        this.maximumInMemoryBytes,
        this.maximumSpillBytes,
        this.#memoryBudget,
        this.#spillBudget,
        this.spillDirectory,
      ),
      probeQueue: new AsyncRowQueue(4 * 1024 * 1024),
      buildClosing: false,
      buildFinished: false,
      probeFinished: false,
      joinStarted: false,
      closed: false,
    });
  }

  async append(exchangeId: string, side: 'left' | 'right', rows: readonly Row[]): Promise<void> {
    const exchange = this.#exchanges.get(exchangeId);
    if (exchange === undefined) throw new Error(`Exchange ${exchangeId} does not exist`);
    if (exchange.closed) throw new Error(`Exchange ${exchangeId} is closed`);
    if (side === exchange.buildSide) {
      if (exchange.buildClosing || exchange.buildFinished) {
        throw new Error(`Build input for exchange ${exchangeId} is already finished`);
      }
      await exchange.buildRows.append(rows);
      return;
    }
    if (exchange.probeFinished) throw new Error(`Probe input for exchange ${exchangeId} is already finished`);
    for (const row of rows) {
      await exchange.probeQueue.push(row, Buffer.byteLength(stringifyProtocolJson(row)));
    }
  }

  async finish(exchangeId: string, side: 'left' | 'right'): Promise<void> {
    const exchange = this.#exchanges.get(exchangeId);
    if (exchange === undefined) throw new Error(`Exchange ${exchangeId} does not exist`);
    if (exchange.closed) throw new Error(`Exchange ${exchangeId} is closed`);
    if (side === exchange.buildSide) {
      exchange.buildClosing = true;
      await exchange.buildRows.finish();
      exchange.buildFinished = true;
      return;
    }
    if (exchange.probeFinished) return;
    exchange.probeFinished = true;
    exchange.probeQueue.close();
  }

  beginJoin(exchangeId: string, buildSide: 'left' | 'right'): PartitionedJoinExchangeInput {
    const exchange = this.#exchanges.get(exchangeId);
    if (exchange === undefined) throw new Error(`Exchange ${exchangeId} does not exist`);
    if (exchange.closed || exchange.buildSide !== buildSide || !exchange.buildFinished || exchange.joinStarted) {
      throw new Error(`Exchange ${exchangeId} is not ready for this join task`);
    }
    exchange.joinStarted = true;
    return {
      buildSide,
      buildRows: exchange.buildRows,
      probeRows: exchange.probeQueue,
    };
  }

  complete(exchangeId: string): Promise<void> {
    return this.closeExchange(exchangeId, `Exchange ${exchangeId} completed`);
  }

  clear(exchangeId: string): Promise<void> {
    return this.closeExchange(exchangeId, `Exchange ${exchangeId} was cleared`);
  }

  async close(): Promise<void> {
    const results = await Promise.allSettled([...this.#exchanges.keys()].map((exchangeId) => this.clear(exchangeId)));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }

  private async closeExchange(exchangeId: string, reason: string): Promise<void> {
    const exchange = this.#exchanges.get(exchangeId);
    if (exchange === undefined) return;
    exchange.closed = true;
    exchange.probeQueue.close(new Error(reason));
    this.#exchanges.delete(exchangeId);
    await exchange.buildRows.close();
  }
}

class ByteBudget {
  #reservedBytes = 0;

  constructor(readonly maximumBytes: number, readonly name: string) {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
      throw new RangeError(`${name} must be a nonnegative safe integer`);
    }
  }

  reserve(bytes: number): boolean {
    if (bytes < 0 || this.#reservedBytes + bytes > this.maximumBytes) return false;
    this.#reservedBytes += bytes;
    return true;
  }

  release(bytes: number): void {
    this.#reservedBytes -= bytes;
    if (this.#reservedBytes < 0) throw new Error(`${this.name} accounting underflow`);
  }
}

class WorkerTaskGate {
  #activeTasks = 0;

  constructor(private readonly maximumConcurrentTasks: number) {
    if (!Number.isSafeInteger(maximumConcurrentTasks) || maximumConcurrentTasks < 1) {
      throw new RangeError('maxConcurrentTasks must be a positive safe integer');
    }
  }

  tryAcquire(): (() => void) | undefined {
    if (this.#activeTasks >= this.maximumConcurrentTasks) return undefined;
    this.#activeTasks++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeTasks--;
    };
  }
}

class SpillableBuildRows implements PartitionedJoinBuildRows {
  readonly #memoryRows: Buffer[] = [];
  #memoryBytes = 0;
  #rowCount = 0;
  #spilledBytes = 0;
  #fileOffset = 0;
  #temporaryDirectory: string | undefined;
  #rowsFile: FileHandle | undefined;
  #offsetsFile: FileHandle | undefined;
  #writeTail: Promise<void> = Promise.resolve();
  #writeFailure: unknown;
  #hasWriteFailure = false;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  #activeReads = 0;
  readonly #readWaiters: Array<() => void> = [];

  constructor(
    private readonly exchangeId: string,
    private readonly maximumInMemoryBytes: number,
    private readonly maximumSpillBytes: number,
    private readonly memoryBudget: ByteBudget,
    private readonly spillBudget: ByteBudget,
    private readonly spillDirectory?: string,
  ) {}

  get length(): number {
    return this.#rowCount;
  }

  get spilledBytes(): number {
    return this.#spilledBytes;
  }

  append(rows: readonly Row[]): Promise<void> {
    if (this.#closed) return Promise.reject(new Error(`Exchange ${this.exchangeId} is closed`));
    const operation = this.#writeTail.then(async () => {
      if (this.#hasWriteFailure) throw this.#writeFailure;
      if (this.#closed) throw new Error(`Exchange ${this.exchangeId} is closed`);
      for (const row of rows) {
        if (this.#closed) throw new Error(`Exchange ${this.exchangeId} is closed`);
        await this.appendRow(row);
      }
    });
    this.#writeTail = operation.then(
      () => undefined,
      (error: unknown) => {
        this.#writeFailure = error;
        this.#hasWriteFailure = true;
      },
    );
    return operation;
  }

  async finish(): Promise<void> {
    await this.#writeTail;
    if (this.#hasWriteFailure) throw this.#writeFailure;
  }

  async get(index: number): Promise<Row | undefined> {
    if (this.#closed) throw new Error(`Exchange ${this.exchangeId} is closed`);
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.#rowCount) return undefined;
    this.#activeReads++;
    try {
      await this.#writeTail;
      if (this.#hasWriteFailure) throw this.#writeFailure;
      if (this.#rowsFile === undefined || this.#offsetsFile === undefined) {
        const encoded = this.#memoryRows[index];
        return encoded === undefined ? undefined : parseProtocolJson<Row>(encoded.toString('utf8'));
      }
      const offsetBytes = await readFileFully(this.#offsetsFile, 8, index * 8);
      const rowOffset = Number(offsetBytes.readBigUInt64BE());
      if (!Number.isSafeInteger(rowOffset)) throw new Error(`Exchange ${this.exchangeId} spill offset is too large`);
      const lengthBytes = await readFileFully(this.#rowsFile, 4, rowOffset);
      const rowLength = lengthBytes.readUInt32BE();
      const encoded = await readFileFully(this.#rowsFile, rowLength, rowOffset + 4);
      return parseProtocolJson<Row>(encoded.toString('utf8'));
    } finally {
      this.#activeReads--;
      if (this.#activeReads === 0) this.#readWaiters.splice(0).forEach((resolve) => resolve());
    }
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      await this.#writeTail;
      if (this.#activeReads > 0) {
        await new Promise<void>((resolve) => this.#readWaiters.push(resolve));
      }
      const rowsFile = this.#rowsFile;
      const offsetsFile = this.#offsetsFile;
      const temporaryDirectory = this.#temporaryDirectory;
      this.#rowsFile = undefined;
      this.#offsetsFile = undefined;
      this.#temporaryDirectory = undefined;
      const closedFiles = await Promise.allSettled([
        ...(rowsFile === undefined ? [] : [rowsFile.close()]),
        ...(offsetsFile === undefined ? [] : [offsetsFile.close()]),
      ]);
      try {
        if (temporaryDirectory !== undefined) {
          await rm(temporaryDirectory, { recursive: true, force: true });
        }
      } finally {
        this.#memoryRows.length = 0;
        this.memoryBudget.release(this.#memoryBytes);
        this.spillBudget.release(this.#spilledBytes);
        this.#memoryBytes = 0;
        this.#spilledBytes = 0;
      }
      const failed = closedFiles.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
    })();
    return this.#closePromise;
  }

  private async appendRow(row: Row): Promise<void> {
    const encoded = Buffer.from(stringifyProtocolJson(row), 'utf8');
    if (encoded.byteLength > 0xffff_ffff) {
      throw new RequestTooLargeError(`A build row for exchange ${this.exchangeId} exceeds the spill record limit`);
    }
    const recordBytes = encoded.byteLength + 4;
    if (this.#rowsFile === undefined
      && this.#memoryBytes + recordBytes <= this.maximumInMemoryBytes
      && this.memoryBudget.reserve(recordBytes)) {
      this.#memoryRows.push(encoded);
      this.#memoryBytes += recordBytes;
      this.#rowCount++;
      return;
    }
    if (this.#rowsFile === undefined || this.#offsetsFile === undefined) {
      await this.spillToDisk(encoded);
      return;
    }
    const spillBytes = recordBytes + 8;
    if (this.#spilledBytes + spillBytes > this.maximumSpillBytes) {
      throw new RequestTooLargeError(
        `Build input for exchange ${this.exchangeId} exceeds maxSpillBytes (${this.maximumSpillBytes})`,
      );
    }
    if (!this.spillBudget.reserve(spillBytes)) {
      throw new RequestTooLargeError(`Worker exceeds maxTotalSpillBytes (${this.spillBudget.maximumBytes})`);
    }
    try {
      this.#fileOffset = await writeSpillRecord(
        this.#rowsFile,
        this.#offsetsFile,
        encoded,
        this.#rowCount,
        this.#fileOffset,
      );
    } catch (error) {
      this.spillBudget.release(spillBytes);
      throw error;
    }
    this.#spilledBytes += spillBytes;
    this.#rowCount++;
  }

  private async spillToDisk(nextRow: Buffer): Promise<void> {
    const spillBytes = this.#memoryBytes + this.#rowCount * 8 + nextRow.byteLength + 12;
    if (spillBytes > this.maximumSpillBytes) {
      throw new RequestTooLargeError(
        `Build input for exchange ${this.exchangeId} exceeds maxSpillBytes (${this.maximumSpillBytes})`,
      );
    }
    const parentDirectory = this.spillDirectory ?? tmpdir();
    await mkdir(parentDirectory, { recursive: true, mode: 0o700 });
    const temporaryDirectory = await mkdtemp(join(parentDirectory, 'trino-spill-'));
    let rowsFile: FileHandle | undefined;
    let offsetsFile: FileHandle | undefined;
    let spillReserved = false;
    try {
      rowsFile = await open(join(temporaryDirectory, 'rows.bin'), 'wx', 0o600);
      offsetsFile = await open(join(temporaryDirectory, 'offsets.bin'), 'wx', 0o600);
      if (!this.spillBudget.reserve(spillBytes)) {
        throw new RequestTooLargeError(`Worker exceeds maxTotalSpillBytes (${this.spillBudget.maximumBytes})`);
      }
      spillReserved = true;
      let fileOffset = 0;
      for (let index = 0; index < this.#memoryRows.length; index++) {
        const memoryRow = this.#memoryRows[index];
        if (memoryRow === undefined) throw new Error('Build row spill buffer is incomplete');
        fileOffset = await writeSpillRecord(rowsFile, offsetsFile, memoryRow, index, fileOffset);
      }
      fileOffset = await writeSpillRecord(rowsFile, offsetsFile, nextRow, this.#rowCount, fileOffset);
      this.#rowsFile = rowsFile;
      this.#offsetsFile = offsetsFile;
      this.#temporaryDirectory = temporaryDirectory;
      this.#fileOffset = fileOffset;
      this.#spilledBytes = spillBytes;
      this.#rowCount++;
      this.#memoryRows.length = 0;
      this.memoryBudget.release(this.#memoryBytes);
      this.#memoryBytes = 0;
    } catch (error) {
      if (spillReserved) this.spillBudget.release(spillBytes);
      await Promise.allSettled([
        ...(rowsFile === undefined ? [] : [rowsFile.close()]),
        ...(offsetsFile === undefined ? [] : [offsetsFile.close()]),
      ]);
      await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
}

async function writeSpillRecord(
  rowsFile: FileHandle,
  offsetsFile: FileHandle,
  encoded: Buffer,
  rowIndex: number,
  rowOffset: number,
): Promise<number> {
  const offsetBytes = Buffer.allocUnsafe(8);
  offsetBytes.writeBigUInt64BE(BigInt(rowOffset));
  await writeFileFully(offsetsFile, offsetBytes, rowIndex * 8);
  const lengthBytes = Buffer.allocUnsafe(4);
  lengthBytes.writeUInt32BE(encoded.byteLength);
  await writeFileFully(rowsFile, lengthBytes, rowOffset);
  await writeFileFully(rowsFile, encoded, rowOffset + 4);
  return rowOffset + encoded.byteLength + 4;
}

async function writeFileFully(file: FileHandle, data: Buffer, position: number): Promise<void> {
  let bytesWritten = 0;
  while (bytesWritten < data.byteLength) {
    const result = await file.write(data, bytesWritten, data.byteLength - bytesWritten, position + bytesWritten);
    if (result.bytesWritten === 0) throw new Error('Unable to write complete spill record');
    bytesWritten += result.bytesWritten;
  }
}

async function readFileFully(file: FileHandle, length: number, position: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const result = await file.read(data, bytesRead, length - bytesRead, position + bytesRead);
    if (result.bytesRead === 0) throw new Error('Unexpected end of spill file');
    bytesRead += result.bytesRead;
  }
  return data;
}

interface ExchangeQueueEntry {
  readonly row: Row;
  readonly bytes: number;
}

class AsyncRowQueue implements AsyncIterable<Row> {
  readonly #rows: ExchangeQueueEntry[] = [];
  readonly #readers: Array<(entry?: ExchangeQueueEntry, error?: Error) => void> = [];
  readonly #spaceWaiters: Array<() => void> = [];
  #bufferedBytes = 0;
  #closed = false;
  #error: Error | undefined;

  constructor(private readonly maximumBufferedBytes: number) {}

  async push(row: Row, bytes: number): Promise<void> {
    while (!this.#closed && this.#bufferedBytes > 0 && this.#bufferedBytes + bytes > this.maximumBufferedBytes) {
      await new Promise<void>((resolve) => this.#spaceWaiters.push(resolve));
    }
    if (this.#closed) throw this.#error ?? new Error('Exchange probe input is closed');
    const reader = this.#readers.shift();
    if (reader !== undefined) {
      reader({ row, bytes });
      return;
    }
    this.#rows.push({ row, bytes });
    this.#bufferedBytes += bytes;
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<Row> {
    while (true) {
      const entry = await this.nextEntry();
      if (entry === undefined) return;
      yield entry.row;
    }
  }

  close(error?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#error = error;
    this.#spaceWaiters.splice(0).forEach((resolve) => resolve());
    for (const reader of this.#readers.splice(0)) {
      if (error === undefined) reader();
      else reader(undefined, error);
    }
  }

  private nextEntry(): Promise<ExchangeQueueEntry | undefined> {
    const entry = this.#rows.shift();
    if (entry !== undefined) {
      this.#bufferedBytes -= entry.bytes;
      this.#spaceWaiters.splice(0).forEach((resolve) => resolve());
      return Promise.resolve(entry);
    }
    if (this.#closed) {
      return this.#error === undefined ? Promise.resolve(undefined) : Promise.reject(this.#error);
    }
    return new Promise<ExchangeQueueEntry | undefined>((resolve, reject) => {
      this.#readers.push((next, error) => error === undefined ? resolve(next) : reject(error));
    });
  }
}

function catalogProperties(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Catalog properties must be an object of strings');
  }
  const properties = Object.create(null) as Record<string, string>;
  for (const [name, propertyValue] of Object.entries(value)) {
    if (typeof propertyValue !== 'string') throw new Error(`Catalog property ${name} must be a string`);
    properties[name] = propertyValue;
  }
  return properties;
}

async function readBody(request: IncomingMessage, maximumBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += data.length;
    if (size > maximumBytes) throw new RequestTooLargeError(`Task request exceeds ${maximumBytes} bytes`);
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function writeLine(response: ServerResponse, line: string): Promise<void> {
  if (response.write(`${line}\n`)) return;
  await new Promise<void>((resolve) => {
    const cleanup = () => {
      response.off('drain', onDrain);
      response.off('close', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    response.once('drain', onDrain);
    response.once('close', onClose);
  });
}

function writeJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(body));
}

class RequestTooLargeError extends Error {}
class WorkerCapacityError extends Error {}

function isWorkerTaskRequest(request: IncomingMessage): boolean {
  if (request.method !== 'POST') return false;
  try {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    return pathname === '/v1/task' || pathname === '/v1/join-task';
  } catch {
    return false;
  }
}
