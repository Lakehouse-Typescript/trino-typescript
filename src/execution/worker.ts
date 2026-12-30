import type { CatalogManager } from '../connectors/connector.js';
import type { Row, TrinoValue } from '../types.js';
import { evaluate } from '../sql/evaluator.js';
import { isSqlErrorName, TrinoSqlError } from '../sql/errors.js';
import { parseProtocolJson, stringifyProtocolJson } from '../protocol/json.js';
import { ProtocolLines } from '../protocol/lines.js';
import { addInput, createAccumulator, encodeAccumulator } from './aggregation.js';
import type {
  ExchangeSink,
  ExchangeTarget,
  ExecutionProgress,
  PartitionedJoinExchangeInput,
  PartitionedJoinTask,
  WorkerTask,
} from './task.js';
import { trinoGroupingKey } from '../sql/complex.js';
import { hashJoinKey, joinPartitionForKey } from './join-hash.js';
import { shouldYieldForEvents, yieldForEvents } from './checkpoint.js';

export interface Worker {
  readonly id: string;
  readonly exchangeEndpoint?: string;
  execute(task: WorkerTask, signal: AbortSignal): AsyncIterable<readonly TrinoValue[]>;
  executePartitionedJoin?(
    task: PartitionedJoinTask,
    signal: AbortSignal,
    exchangeInput?: PartitionedJoinExchangeInput,
    progress?: ExecutionProgress,
  ): AsyncIterable<readonly TrinoValue[]>;
  openExchange?(exchangeId: string, buildSide: 'left' | 'right'): Promise<void>;
  finishExchange?(exchangeId: string, side: 'left' | 'right'): Promise<void>;
  clearExchange?(exchangeId: string): Promise<void>;
  createCatalog?(name: string, connectorType: string, properties: Readonly<Record<string, string>>): Promise<void>;
  dropCatalog?(name: string): Promise<void>;
  beginTransaction?(transactionId: string, readOnly: boolean): Promise<void>;
  prepareTransaction?(transactionId: string): Promise<void>;
  commitTransaction?(transactionId: string): Promise<void>;
  rollbackTransaction?(transactionId: string): Promise<void>;
}

export class LocalWorker implements Worker {
  constructor(
    readonly id: string,
    private readonly catalogs: CatalogManager,
    private readonly workerAuthToken?: string,
  ) {}

  usesCatalogs(catalogs: CatalogManager): boolean {
    return this.catalogs === catalogs;
  }

  async createCatalog(name: string, connectorType: string, properties: Readonly<Record<string, string>>): Promise<void> {
    await this.catalogs.createCatalog(name, connectorType, properties);
  }

  async dropCatalog(name: string): Promise<void> {
    await this.catalogs.dropCatalog(name);
  }

  async beginTransaction(transactionId: string, readOnly: boolean): Promise<void> {
    await this.catalogs.beginTransaction(transactionId, readOnly);
  }

  async prepareTransaction(transactionId: string): Promise<void> {
    await this.catalogs.prepareTransaction(transactionId);
  }

  async commitTransaction(transactionId: string): Promise<void> {
    await this.catalogs.commitTransaction(transactionId);
  }

  async rollbackTransaction(transactionId: string): Promise<void> {
    await this.catalogs.rollbackTransaction(transactionId);
  }

  async *execute(task: WorkerTask, signal: AbortSignal): AsyncIterable<readonly TrinoValue[]> {
    if (task.exchangeSink !== undefined) {
      yield* routeScanToExchange(task, this.catalogs, signal, this.workerAuthToken);
      return;
    }
    if (task.partialAggregation !== undefined) {
      yield* partialAggregate(task, this.catalogs, signal);
      return;
    }
    let rowsProcessed = 0;
    for await (const row of await rowsForTask(task, this.catalogs, signal)) {
      if (signal.aborted) return;
      if (shouldYieldForEvents(++rowsProcessed) && !(await yieldForEvents(signal))) return;
      if (task.filter !== undefined && evaluate(task.filter, row, task.evaluationContext) !== true) continue;
      yield task.projections.map((projection) => evaluate(projection.expression, row, task.evaluationContext));
    }
  }

  executePartitionedJoin(
    task: PartitionedJoinTask,
    signal: AbortSignal,
    exchangeInput?: PartitionedJoinExchangeInput,
  ): AsyncIterable<readonly TrinoValue[]> {
    return executePartitionedJoin(task, signal, exchangeInput);
  }
}

async function* partialAggregate(
  task: WorkerTask,
  catalogs: CatalogManager,
  signal: AbortSignal,
): AsyncIterable<readonly TrinoValue[]> {
  const aggregation = task.partialAggregation;
  if (aggregation === undefined) return;
  const groups = new Map<string, { readonly keys: readonly TrinoValue[]; readonly accumulators: ReturnType<typeof createAccumulator>[] }>();
  let rowsProcessed = 0;
  for await (const row of await rowsForTask(task, catalogs, signal)) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++rowsProcessed) && !(await yieldForEvents(signal))) return;
    if (task.filter !== undefined && evaluate(task.filter, row, task.evaluationContext) !== true) continue;
    const keys = aggregation.groupBy.map((expression) => evaluate(expression, row, task.evaluationContext));
    const key = trinoGroupingKey(keys, rowsProcessed);
    let group = groups.get(key);
    if (group === undefined) {
      group = { keys, accumulators: aggregation.aggregates.map(createAccumulator) };
      groups.set(key, group);
    }
    aggregation.aggregates.forEach((spec, index) => {
      const accumulator = group?.accumulators[index];
      if (accumulator === undefined) throw new Error('Aggregate accumulator was not initialized');
      addInput(accumulator, spec, row, task.evaluationContext);
    });
  }
  if (aggregation.groupBy.length === 0 && groups.size === 0) {
    groups.set('[]', { keys: [], accumulators: aggregation.aggregates.map(createAccumulator) });
  }
  let groupsProcessed = 0;
  for (const group of groups.values()) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++groupsProcessed) && !(await yieldForEvents(signal))) return;
    yield [...group.keys, ...group.accumulators.flatMap(encodeAccumulator)];
  }
}

export class RemoteWorker implements Worker {
  readonly exchangeEndpoint: string;
  readonly #baseUrl: URL;
  readonly #taskUrl: URL;
  readonly #joinTaskUrl: URL;
  readonly #transactionUrl: URL;
  readonly #catalogUrl: URL;

  constructor(readonly id: string, endpoint: string, private readonly authToken?: string) {
    if (authToken !== undefined && authToken.length === 0) throw new Error('Worker authToken cannot be empty');
    this.#baseUrl = new URL(endpoint.endsWith('/') ? endpoint : `${endpoint}/`);
    this.exchangeEndpoint = this.#baseUrl.href;
    this.#taskUrl = new URL('v1/task', this.#baseUrl);
    this.#joinTaskUrl = new URL('v1/join-task', this.#baseUrl);
    this.#transactionUrl = new URL('v1/transaction', this.#baseUrl);
    this.#catalogUrl = new URL('v1/catalog', this.#baseUrl);
    if (this.#taskUrl.protocol !== 'http:' && this.#taskUrl.protocol !== 'https:') {
      throw new Error(`Worker URL must use HTTP or HTTPS: ${endpoint}`);
    }
  }

  async *execute(task: WorkerTask, signal: AbortSignal): AsyncIterable<readonly TrinoValue[]> {
    yield* this.executeRemoteTask(this.#taskUrl, task, signal);
  }

  async *executePartitionedJoin(
    task: PartitionedJoinTask,
    signal: AbortSignal,
    _exchangeInput?: PartitionedJoinExchangeInput,
    progress?: ExecutionProgress,
  ): AsyncIterable<readonly TrinoValue[]> {
    const body = partitionedJoinRequestBody(task);
    const request: RequestInit & { readonly duplex: 'half' } = {
      method: 'POST',
      headers: this.requestHeaders({ 'content-type': 'application/x-ndjson', accept: 'application/x-ndjson' }),
      body,
      signal,
      duplex: 'half',
    };
    const response = await fetch(this.#joinTaskUrl, request);
    const spilledBytesHeader = response.headers.get('x-trino-spilled-bytes');
    if (spilledBytesHeader !== null && progress !== undefined) {
      const spilledBytes = Number(spilledBytesHeader);
      if (!Number.isSafeInteger(spilledBytes) || spilledBytes < 0) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error(`Worker ${this.id} returned an invalid spilled byte count`);
      }
      progress.spilledBytes += spilledBytes;
    }
    yield* this.readTaskResponse(response, signal);
  }

  async openExchange(exchangeId: string, buildSide: 'left' | 'right'): Promise<void> {
    await this.exchangeControl(exchangeId, 'PUT', { buildSide });
  }

  async finishExchange(exchangeId: string, side: 'left' | 'right'): Promise<void> {
    const url = new URL(
      `v1/exchange/${encodeURIComponent(exchangeId)}/${side}/finish`,
      this.#baseUrl,
    );
    const response = await fetch(url, { method: 'POST', headers: this.requestHeaders() });
    if (!response.ok) {
      throw new Error(`Worker ${this.id} exchange finish failed: ${response.status} ${await response.text()}`);
    }
    await response.arrayBuffer();
  }

  async clearExchange(exchangeId: string): Promise<void> {
    await this.exchangeControl(exchangeId, 'DELETE');
  }

  private async *executeRemoteTask(
    url: URL,
    task: WorkerTask | PartitionedJoinTask,
    signal: AbortSignal,
  ): AsyncIterable<readonly TrinoValue[]> {
    const response = await fetch(url, {
      method: 'POST',
      headers: this.requestHeaders({ 'content-type': 'application/json', accept: 'application/x-ndjson' }),
      body: stringifyProtocolJson(task),
      signal,
    });
    yield* this.readTaskResponse(response, signal);
  }

  private async *readTaskResponse(response: Response, signal: AbortSignal): AsyncIterable<readonly TrinoValue[]> {
    if (!response.ok) {
      throw new Error(`Worker ${this.id} returned HTTP ${response.status}: ${await response.text()}`);
    }
    if (response.body === null) throw new Error(`Worker ${this.id} returned an empty task stream`);

    const reader = response.body.getReader();
    const lines = new ProtocolLines();
    const cancel = () => { void reader.cancel(signal.reason).catch(() => undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        signal.throwIfAborted();
        for (const line of lines.decode(chunk.value)) {
          signal.throwIfAborted();
          yield parseTaskRecord(line);
        }
        if (chunk.done) return;
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      cancel();
      reader.releaseLock();
    }
  }

  async beginTransaction(transactionId: string, readOnly: boolean): Promise<void> {
    await this.transaction({ operation: 'begin', transactionId, readOnly });
  }

  async prepareTransaction(transactionId: string): Promise<void> {
    await this.transaction({ operation: 'prepare', transactionId });
  }

  async commitTransaction(transactionId: string): Promise<void> {
    await this.transaction({ operation: 'commit', transactionId });
  }

  async rollbackTransaction(transactionId: string): Promise<void> {
    await this.transaction({ operation: 'rollback', transactionId });
  }

  async createCatalog(name: string, connectorType: string, properties: Readonly<Record<string, string>>): Promise<void> {
    await this.catalog({ operation: 'create', name, connectorType, properties });
  }

  async dropCatalog(name: string): Promise<void> {
    await this.catalog({ operation: 'drop', name });
  }

  private async catalog(body: {
    readonly operation: 'create' | 'drop';
    readonly name: string;
    readonly connectorType?: string;
    readonly properties?: Readonly<Record<string, string>>;
  }): Promise<void> {
    const response = await fetch(this.#catalogUrl, {
      method: 'POST',
      headers: this.requestHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({})) as { readonly error?: unknown };
      throw new Error(`Worker ${this.id} catalog ${body.operation} failed: ${String(result.error ?? response.status)}`);
    }
  }

  private async exchangeControl(
    exchangeId: string,
    method: 'PUT' | 'DELETE',
    body?: { readonly buildSide: 'left' | 'right' },
  ): Promise<void> {
    const url = new URL(`v1/exchange/${encodeURIComponent(exchangeId)}`, this.#baseUrl);
    const response = await fetch(url, {
      method,
      headers: this.requestHeaders(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(body === undefined ? {} : {
        body: stringifyProtocolJson(body),
      }),
    });
    if (!response.ok) {
      throw new Error(`Worker ${this.id} exchange ${method.toLowerCase()} failed: ${response.status} ${await response.text()}`);
    }
    await response.arrayBuffer();
  }

  private async transaction(body: {
    readonly operation: 'begin' | 'prepare' | 'commit' | 'rollback';
    readonly transactionId: string;
    readonly readOnly?: boolean;
  }): Promise<void> {
    const response = await fetch(this.#transactionUrl, {
      method: 'POST',
      headers: this.requestHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({})) as { readonly error?: unknown };
      throw new Error(`Worker ${this.id} transaction ${body.operation} failed: ${String(result.error ?? response.status)}`);
    }
  }

  private requestHeaders(headers: Record<string, string> = {}): Record<string, string> {
    return {
      ...headers,
      ...(this.authToken === undefined ? {} : { authorization: `Bearer ${this.authToken}` }),
    };
  }
}

async function* routeScanToExchange(
  task: WorkerTask,
  catalogs: CatalogManager,
  signal: AbortSignal,
  workerAuthToken?: string,
): AsyncIterable<readonly TrinoValue[]> {
  const sink = task.exchangeSink;
  if (sink === undefined) return;
  if (task.source.kind !== 'scan') throw new Error('Exchange output currently requires a table scan task');
  const distribution = sink.distribution ?? 'hash';
  if (sink.targets.length === 0 || (distribution === 'hash' && sink.hashKeys.length === 0)) {
    throw new Error('Exchange output requires targets and the hash keys required by its distribution');
  }

  const maximumBatchBytes = 512 * 1024;
  const batches = sink.targets.map(() => ({ rows: [] as Row[], bytes: 0 }));
  const flush = async (targetIndex: number): Promise<void> => {
    const batch = batches[targetIndex];
    const target = sink.targets[targetIndex];
    if (batch === undefined || target === undefined || batch.rows.length === 0) return;
    const rows = batch.rows;
    batch.rows = [];
    batch.bytes = 0;
    await pushExchangeRows(target, sink, rows, signal, workerAuthToken);
  };

  let rowIndex = 0;
  for await (const row of await rowsForTask(task, catalogs, signal)) {
    if (signal.aborted) return;
    if (task.filter !== undefined && evaluate(task.filter, row, task.evaluationContext) !== true) continue;
    const values = task.projections.map((projection) => evaluate(projection.expression, row, task.evaluationContext));
    const exchanged = Object.create(null) as Record<string, TrinoValue>;
    sink.outputKeys.forEach((key, index) => { exchanged[key] = values[index] ?? null; });
    const partitionKey = distribution === 'hash'
      ? hashJoinKey(sink.hashKeys.map((key) => exchanged[key] ?? null))
      : undefined;
    const targetIndexes = distribution === 'broadcast'
      ? sink.targets.map((_target, index) => index)
      : [distribution === 'roundRobin' || partitionKey === undefined
        ? rowIndex % sink.targets.length
        : joinPartitionForKey(partitionKey, sink.targets.length)];
    rowIndex++;
    const rowBytes = Buffer.byteLength(stringifyProtocolJson(exchanged)) + 1;
    for (const targetIndex of targetIndexes) {
      const batch = batches[targetIndex];
      if (batch === undefined) throw new Error('Exchange partition assignment failed');
      if (batch.rows.length > 0 && batch.bytes + rowBytes > maximumBatchBytes) await flush(targetIndex);
      batch.rows.push(exchanged);
      batch.bytes += rowBytes;
      if (batch.bytes >= maximumBatchBytes) await flush(targetIndex);
    }
  }

  for (let targetIndex = 0; targetIndex < sink.targets.length; targetIndex++) await flush(targetIndex);
}

async function pushExchangeRows(
  target: ExchangeTarget,
  sink: ExchangeSink,
  rows: readonly Row[],
  signal: AbortSignal,
  workerAuthToken?: string,
): Promise<void> {
  const base = target.endpoint.endsWith('/') ? target.endpoint : `${target.endpoint}/`;
  const url = new URL(
    `v1/exchange/${encodeURIComponent(sink.exchangeId)}/${sink.side}`,
    base,
  );
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(workerAuthToken === undefined ? {} : { authorization: `Bearer ${workerAuthToken}` }),
    },
    body: stringifyProtocolJson({ rows }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Exchange upload to worker ${target.workerId} failed: HTTP ${response.status}: ${await response.text()}`);
  }
  await response.arrayBuffer();
}

function partitionedJoinRequestBody(task: PartitionedJoinTask): ReadableStream<Uint8Array> {
  const { leftRows, rightRows, ...metadata } = task;
  function* records(): Generator<string> {
    yield `${stringifyProtocolJson({ kind: 'header', task: metadata })}\n`;
    for (const row of leftRows) yield `${stringifyProtocolJson({ kind: 'left', row })}\n`;
    for (const row of rightRows) yield `${stringifyProtocolJson({ kind: 'right', row })}\n`;
  }
  const iterator = records();
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
    cancel() {
      iterator.return(undefined);
    },
  });
}

async function* executePartitionedJoin(
  task: PartitionedJoinTask,
  signal: AbortSignal,
  exchangeInput?: PartitionedJoinExchangeInput,
): AsyncIterable<readonly TrinoValue[]> {
  if (exchangeInput !== undefined) {
    yield* executeStreamingPartitionedJoin(task, exchangeInput, signal);
    return;
  }
  if (task.joinType === 'CROSS') {
    let work = 0;
    for (const left of task.leftRows) {
      if (signal.aborted) return;
      for (const right of task.rightRows) {
        if (signal.aborted) return;
        if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
        yield joinRowValues(left, right, task.leftKeys, task.rightKeys);
      }
    }
    return;
  }
  const rightIndex = new Map<string, number[]>();
  let work = 0;
  for (let index = 0; index < task.rightRows.length; index++) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const row = task.rightRows[index]!;
    const key = hashJoinKey(task.hashKeys.map(({ rightKey }) => row[rightKey] ?? null));
    if (key === undefined) continue;
    const bucket = rightIndex.get(key) ?? [];
    bucket.push(index);
    rightIndex.set(key, bucket);
  }

  const matchedRight = task.joinType === 'RIGHT' || task.joinType === 'FULL' ? new Set<number>() : undefined;
  const emptyRight = nullRow(task.rightKeys);
  for (const left of task.leftRows) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const key = hashJoinKey(task.hashKeys.map(({ leftKey }) => left[leftKey] ?? null));
    const candidates = key === undefined ? [] : (rightIndex.get(key) ?? []);
    let matched = false;
    for (const index of candidates) {
      if (signal.aborted) return;
      if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
      const right = task.rightRows[index];
      if (right === undefined) continue;
      const combined = { ...left, ...right };
      if (task.condition !== undefined && evaluate(task.condition, combined, task.evaluationContext) !== true) continue;
      matched = true;
      matchedRight?.add(index);
      yield joinRowValues(left, right, task.leftKeys, task.rightKeys);
    }
    if (!matched && (task.joinType === 'LEFT' || task.joinType === 'FULL')) {
      yield joinRowValues(left, emptyRight, task.leftKeys, task.rightKeys);
    }
  }

  if (matchedRight !== undefined) {
    const emptyLeft = nullRow(task.leftKeys);
    for (let index = 0; index < task.rightRows.length; index++) {
      if (signal.aborted) return;
      if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
      if (!matchedRight.has(index)) {
        const right = task.rightRows[index]!;
        yield joinRowValues(emptyLeft, right, task.leftKeys, task.rightKeys);
      }
    }
  }
}

async function* executeStreamingPartitionedJoin(
  task: PartitionedJoinTask,
  exchangeInput: PartitionedJoinExchangeInput,
  signal: AbortSignal,
): AsyncIterable<readonly TrinoValue[]> {
  const { buildSide, buildRows, probeRows } = exchangeInput;
  let work = 0;
  if (task.joinType === 'CROSS') {
    const probeSide = buildSide === 'left' ? 'right' : 'left';
    for await (const probe of probeRows) {
      if (signal.aborted) return;
      for (let index = 0; index < buildRows.length; index++) {
        if (signal.aborted) return;
        if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
        const build = await buildRows.get(index);
        if (signal.aborted) return;
        if (build === undefined) continue;
        const left = buildSide === 'left' ? build : probe;
        const right = buildSide === 'right' ? build : probe;
        yield joinRowValues(left, right, task.leftKeys, task.rightKeys);
      }
    }
    return;
  }
  const buildIndex = new Map<string, number[]>();
  for (let index = 0; index < buildRows.length; index++) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const row = await buildRows.get(index);
    if (signal.aborted) return;
    if (row === undefined) continue;
    const key = hashJoinKey(task.hashKeys.map(({ leftKey, rightKey }) => row[buildSide === 'left' ? leftKey : rightKey] ?? null));
    if (key === undefined) continue;
    const bucket = buildIndex.get(key) ?? [];
    bucket.push(index);
    buildIndex.set(key, bucket);
  }

  const probeSide = buildSide === 'left' ? 'right' : 'left';
  const matchedBuild = new Set<number>();
  for await (const probe of probeRows) {
    if (signal.aborted) return;
    if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
    const key = hashJoinKey(task.hashKeys.map(({ leftKey, rightKey }) => probe[probeSide === 'left' ? leftKey : rightKey] ?? null));
    const candidates = key === undefined ? [] : (buildIndex.get(key) ?? []);
    let matched = false;
    for (const index of candidates) {
      if (signal.aborted) return;
      if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
      const build = await buildRows.get(index);
      if (signal.aborted) return;
      if (build === undefined) continue;
      const left = buildSide === 'left' ? build : probe;
      const right = buildSide === 'right' ? build : probe;
      if (task.condition !== undefined && evaluate(task.condition, { ...left, ...right }, task.evaluationContext) !== true) continue;
      matched = true;
      if (task.joinType === 'FULL') matchedBuild.add(index);
      yield joinRowValues(left, right, task.leftKeys, task.rightKeys);
    }
    const preserveProbe = probeSide === 'left'
      ? task.joinType === 'LEFT' || task.joinType === 'FULL'
      : task.joinType === 'RIGHT' || task.joinType === 'FULL';
    if (!matched && preserveProbe) {
      const left = probeSide === 'left' ? probe : nullRow(task.leftKeys);
      const right = probeSide === 'right' ? probe : nullRow(task.rightKeys);
      yield joinRowValues(left, right, task.leftKeys, task.rightKeys);
    }
  }

  if (task.joinType === 'FULL') {
    for (let index = 0; index < buildRows.length; index++) {
      if (signal.aborted) return;
      if (shouldYieldForEvents(++work) && !(await yieldForEvents(signal))) return;
      if (matchedBuild.has(index)) continue;
      const build = await buildRows.get(index);
      if (signal.aborted) return;
      if (build === undefined) continue;
      const left = buildSide === 'left' ? build : nullRow(task.leftKeys);
      const right = buildSide === 'right' ? build : nullRow(task.rightKeys);
      yield joinRowValues(left, right, task.leftKeys, task.rightKeys);
    }
  }
}

function joinRowValues(
  left: Row,
  right: Row,
  leftKeys: readonly string[],
  rightKeys: readonly string[],
): readonly TrinoValue[] {
  return [
    ...leftKeys.map((key) => left[key] ?? null),
    ...rightKeys.map((key) => right[key] ?? null),
  ];
}

function nullRow(keys: readonly string[]): Row {
  return Object.fromEntries(keys.map((key) => [key, null]));
}

async function rowsForTask(
  task: WorkerTask,
  catalogs: CatalogManager,
  signal: AbortSignal,
): Promise<AsyncIterable<Row> | readonly Row[]> {
  if (task.source.kind === 'single') {
    return [{}];
  }
  const connector = catalogs.getForSchema(task.source.catalog, task.source.schema, task.transactionId);
  const table = await connector.getTable(
    task.source.schema,
    task.source.table,
    task.source.connectorSession,
  );
  if (table === undefined) {
    throw new Error(`Table ${task.source.catalog}.${task.source.schema}.${task.source.table} does not exist on worker`);
  }
  return connector.readSplit(
    table,
    task.source.split,
    task.source.columns,
    signal,
    task.source.connectorSession,
  );
}

function parseTaskRecord(line: string): readonly TrinoValue[] {
  const record = parseProtocolJson<{
    readonly kind?: string;
    readonly values?: readonly TrinoValue[];
    readonly message?: string;
    readonly errorName?: unknown;
  }>(line);
  if (record.kind === 'error') {
    const message = record.message ?? 'Worker task failed';
    throw isSqlErrorName(record.errorName) ? new TrinoSqlError(record.errorName, message) : new Error(message);
  }
  if (record.kind !== 'row' || !Array.isArray(record.values)) throw new Error('Worker returned a malformed task record');
  return record.values;
}
