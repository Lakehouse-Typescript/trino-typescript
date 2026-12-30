import { randomUUID } from 'node:crypto';
import type { QueryEngine } from './execution/engine.js';
import type { QueryState, SessionContext, TrinoType, TrinoValue } from './types.js';
import { isColorValue, isKdbTreeValue, isBingTileValue, isCharValue, isDecimalValue, isGeometryValue, isIntervalValue, isJsonValue, isNumberValue, isTemporalValue, isVariantValue } from './types.js';
import { geometryClientText } from './sql/geometry-io.js';
import { colorText } from './sql/color-functions.js';
import type { QueryColumn } from './types.js';
import type { ExecutionProgress } from './execution/task.js';
import { decimalToString } from './sql/decimal.js';
import { numberToString } from './sql/number.js';
import { isArrayValue, isIntegerType, isMapValue, isRowValue } from './types.js';
import { intervalToString } from './sql/interval.js';
import { jsonFormat } from './sql/json.js';
import { variantJson } from './sql/variant-casts.js';
import { decodeVariant } from './sql/variant-codec.js';
import type { JsonNode } from './types.js';
import { formatTemporalValue } from './sql/temporal.js';
import { parseComplexType } from './sql/complex.js';
import { formatFloatingPoint, formatFloatingPointKey } from './sql/floating-point.js';
import { TrinoSqlError } from './sql/errors.js';
import { clientTypeName } from './protocol/type-signature.js';
import { QueryCapacityError } from './error-definitions.js';


export type QueryResultValue = string | number | bigint | boolean | null | readonly QueryResultValue[] | QueryResultObject;

export interface QueryResultObject {
  readonly [key: string]: QueryResultValue;
}

export interface QueryOptions {
  /** Keep SQL integers as bigint, including values inside arrays, rows and maps. */
  readonly integers?: 'auto' | 'bigint';
  /** Cancel preparation and active page reads when the consumer disconnects. */
  readonly signal?: AbortSignal;
}

export interface QueryStream {
  readonly queryId: string;
  readonly columns: readonly QueryColumn[];
  readonly rows: AsyncIterableIterator<readonly (QueryResultValue | Uint8Array)[]>;
  /** Release a result even when the caller only needed its columns. */
  readonly close: () => void;
}

export interface QueryPage {
  readonly queryId: string;
  readonly pageNumber: number;
  readonly columns: readonly QueryColumn[];
  readonly data: readonly (readonly QueryResultValue[])[];
  readonly state: QueryState;
  readonly updateType?: string;
  readonly updateCount?: number;
  readonly addedPrepare?: string;
  readonly deallocatedPrepare?: string;
  readonly setCatalog?: string;
  readonly setSchema?: string;
  readonly setSession?: string;
  readonly setAuthorizationUser?: string;
  readonly resetAuthorizationUser?: boolean;
  readonly clearSession?: string;
  readonly setPath?: string;
  readonly setRole?: string;
  readonly startedTransactionId?: string;
  readonly clearTransactionId?: boolean;
  readonly nextPage?: number;
  readonly error?: QueryError;
  readonly stats: QueryStats;
}

export interface QueryStats {
  readonly state: QueryState;
  readonly queued: boolean;
  readonly scheduled: boolean;
  readonly nodes: number;
  readonly totalSplits: number;
  readonly completedSplits: number;
  readonly runningSplits: number;
  readonly cpuTimeMillis: number;
  readonly wallTimeMillis: number;
  readonly queuedTimeMillis: number;
  readonly elapsedTimeMillis: number;
  readonly processedRows: number;
  readonly processedBytes: number;
  readonly peakMemoryBytes: number;
  readonly spilledBytes: number;
}

export interface QueryError {
  readonly message: string;
  readonly errorName: string;
  readonly errorType: 'USER_ERROR' | 'INTERNAL_ERROR';
  readonly errorCode: number;
  readonly errorLocation: null;
  readonly failureInfo: {
    readonly type: string;
    readonly message: string;
    readonly suppressed: readonly unknown[];
    readonly stack: readonly string[];
  };
}

const MAX_CACHED_PAGES_PER_QUERY = 4;

export { QueryCapacityError } from './error-definitions.js';

interface QueryExecution {
  readonly id: string;
  readonly controller: AbortController;
  readonly createdAt: number;
  readonly variantMode: 'json' | 'variant' | 'binary';
  readonly preserveIntegers: boolean;
  readonly pages: Map<number, QueryPage>;
  readonly inFlight: Map<number, Promise<QueryPage>>;
  state: QueryState;
  columns: readonly QueryColumn[];
  iterator?: AsyncIterator<readonly TrinoValue[]>;
  error?: QueryError;
  nextPage: number | undefined;
  processedRows: number;
  processedBytes: number;
  finishedAt?: number;
  progress?: ExecutionProgress;
  updateType?: string;
  updateCount?: number;
  addedPrepare?: string;
  deallocatedPrepare?: string;
  setCatalog?: string;
  setSchema?: string;
  setSession?: string;
  setAuthorizationUser?: string;
  resetAuthorizationUser?: boolean;
  clearSession?: string;
  setPath?: string;
  setRole?: string;
  startedTransactionId?: string;
  clearTransactionId?: boolean;
  leaseOpen: boolean;
  detachSignal?: () => void;
  clientTimeout?: ReturnType<typeof setTimeout>;
}

export class QueryManager {
  readonly #queries = new Map<string, QueryExecution>();

  constructor(
    private readonly engine: QueryEngine,
    readonly pageSize = 1_000,
    readonly clientTimeoutMillis = 300_000,
    readonly maxRetainedQueries = 256,
    readonly queryRetentionMillis = 900_000,
  ) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new RangeError('pageSize must be a positive safe integer');
    if (!Number.isSafeInteger(clientTimeoutMillis) || clientTimeoutMillis < 1) {
      throw new RangeError('clientTimeoutMillis must be a positive safe integer');
    }
    if (!Number.isSafeInteger(maxRetainedQueries) || maxRetainedQueries < 1) {
      throw new RangeError('maxRetainedQueries must be a positive safe integer');
    }
    if (!Number.isSafeInteger(queryRetentionMillis) || queryRetentionMillis < 1) {
      throw new RangeError('queryRetentionMillis must be a positive safe integer');
    }
  }

  /** Fetch pages on demand and cancel unfinished work when the caller stops reading. */
  async *pages(sql: string, session: SessionContext, options: QueryOptions = {}): AsyncGenerator<QueryPage> {
    let page = await this.submit(sql, session, options);
    try {
      while (true) {
        yield page;
        if (page.nextPage === undefined) { return; }
        page = await this.fetchPage(page.queryId, page.nextPage);
      }
    } finally {
      if (page.nextPage !== undefined) { this.cancel(page.queryId); }
    }
  }

  /** Read one result as positional rows, keeping the schema even for an empty result. */
  async stream(sql: string, session: SessionContext, options: QueryOptions = {}): Promise<QueryStream> {
    const first = await this.submit(sql, session, options);
    checkStreamPage(first, options.signal);
    const { queryId, columns } = first;
    const binary = columns.flatMap(({ type }, i) => type === 'varbinary' ? [i] : []);
    let closed = false;
    const close = () => {
      if (closed) { return; }
      closed = true;
      this.cancel(queryId);
    };
    const read = async function* (manager: QueryManager, page: QueryPage) {
      try {
        while (!closed) {
          for (const row of page.data) {
            if (closed) { return; }
            options.signal?.throwIfAborted();
            yield streamRow(row, binary);
          }
          if (closed || page.nextPage === undefined) { return; }
          page = await manager.fetchPage(queryId, page.nextPage);
          if (!closed) { checkStreamPage(page, options.signal); }
        }
      } finally {
        close();
      }
    }(this, first);
    return {
      queryId, columns, close,
      rows: {
        [Symbol.asyncIterator]() { return this; },
        next: () => read.next(),
        // A generator's finally block only runs after the first next().
        return: () => {
          close();
          return read.return(undefined);
        },
      },
    };
  }

  async submit(sql: string, session: SessionContext, options: QueryOptions = {}): Promise<QueryPage> {
    options.signal?.throwIfAborted();
    this.pruneQueries(Date.now());
    if (this.#queries.size >= this.maxRetainedQueries) throw new QueryCapacityError(this.maxRetainedQueries);
    const id = randomUUID();
    const query: QueryExecution = {
      id,
      controller: new AbortController(),
      createdAt: Date.now(),
      preserveIntegers: options.integers === 'bigint',
      variantMode: session.clientCapabilities?.includes('VARIANT_BINARY') ? 'binary'
        : session.clientCapabilities?.includes('VARIANT') ? 'variant' : 'json',
      pages: new Map(),
      inFlight: new Map(),
      state: 'QUEUED',
      columns: [],
      nextPage: undefined,
      processedRows: 0,
      processedBytes: 0,
      leaseOpen: true,
    };
    this.engine.queryStarted();
    this.#queries.set(id, query);
    this.watchSignal(query, options.signal);
    try {
      const prepared = await this.engine.prepare(sql, session, query.controller.signal, id, query.createdAt);
      query.iterator = prepared.rows[Symbol.asyncIterator]();
      if (query.controller.signal.aborted) {
        query.state = 'CANCELED';
        query.finishedAt = Date.now();
        this.releaseQueryLease(query);
        void this.closeRows(query);
        return this.createPage(query, 0);
      }
      query.columns = prepared.columns;
      query.progress = prepared.progress;
      if (prepared.updateType !== undefined) query.updateType = prepared.updateType;
      if (prepared.updateCount !== undefined) query.updateCount = prepared.updateCount;
      if (prepared.addedPrepare !== undefined) query.addedPrepare = prepared.addedPrepare;
      if (prepared.deallocatedPrepare !== undefined) query.deallocatedPrepare = prepared.deallocatedPrepare;
      if (prepared.setCatalog !== undefined) query.setCatalog = prepared.setCatalog;
      if (prepared.setSchema !== undefined) query.setSchema = prepared.setSchema;
      if (prepared.setSession !== undefined) query.setSession = prepared.setSession;
      if (prepared.setAuthorizationUser !== undefined) query.setAuthorizationUser = prepared.setAuthorizationUser;
      if (prepared.resetAuthorizationUser !== undefined) query.resetAuthorizationUser = prepared.resetAuthorizationUser;
      if (prepared.clearSession !== undefined) query.clearSession = prepared.clearSession;
      if (prepared.setPath !== undefined) query.setPath = prepared.setPath;
      if (prepared.setRole !== undefined) query.setRole = prepared.setRole;
      if (prepared.startedTransactionId !== undefined) query.startedTransactionId = prepared.startedTransactionId;
      if (prepared.clearTransactionId !== undefined) query.clearTransactionId = prepared.clearTransactionId;
      query.state = 'RUNNING';
      query.nextPage = 0;
    } catch (error) {
      query.state = query.controller.signal.aborted ? 'CANCELED' : 'FAILED';
      if (query.state === 'FAILED') query.error = toQueryError(error);
      query.finishedAt = Date.now();
      this.releaseQueryLease(query);
      void this.closeRows(query);
      return this.createPage(query, 0);
    }
    return this.fetchPage(id, 0);
  }

  async fetchPage(id: string, pageNumber: number): Promise<QueryPage> {
    const query = this.#queries.get(id);
    if (query === undefined) throw new Error(`Query ${id} does not exist`);
    this.clearClientTimeout(query);
    const cached = query.pages.get(pageNumber);
    if (cached !== undefined) {
      this.scheduleClientTimeout(query);
      return cached;
    }
    const inFlight = query.inFlight.get(pageNumber);
    if (inFlight !== undefined) {
      try {
        return await inFlight;
      } finally {
        this.scheduleClientTimeout(query);
      }
    }
    if (query.nextPage === undefined || pageNumber !== query.nextPage) {
      this.scheduleClientTimeout(query);
      throw new Error(`Query ${id} has no page ${pageNumber}`);
    }
    const promise = this.createPage(query, pageNumber);
    query.inFlight.set(pageNumber, promise);
    try {
      return await promise;
    } finally {
      query.inFlight.delete(pageNumber);
      this.scheduleClientTimeout(query);
    }
  }

  cancel(id: string): boolean {
    const query = this.#queries.get(id);
    if (query === undefined || isTerminal(query.state)) return false;
    this.clearClientTimeout(query);
    query.controller.abort();
    query.state = 'CANCELED';
    query.finishedAt = Date.now();
    this.releaseQueryLease(query);
    void this.closeRows(query);
    return true;
  }

  getState(id: string): QueryState | undefined {
    return this.#queries.get(id)?.state;
  }

  private async createPage(query: QueryExecution, pageNumber: number): Promise<QueryPage> {
    const rows: (readonly QueryResultValue[])[] = [];
    if (query.state === 'RUNNING' && query.iterator !== undefined) {
      try {
        while (rows.length < this.pageSize) {
          const result = await query.iterator.next();
          if (query.controller.signal.aborted) break;
          if (result.done) {
            query.state = 'FINISHED';
            query.finishedAt = Date.now();
            this.releaseQueryLease(query);
            delete query.iterator;
            break;
          }
          rows.push(result.value.map((value, index) =>
            protocolValue(value, query.columns[index]?.type, query.variantMode, query.preserveIntegers)));
          query.processedRows++;
          query.processedBytes += Buffer.byteLength(JSON.stringify(result.value, bigintJsonReplacer));
        }
      } catch (error) {
        query.state = query.controller.signal.aborted ? 'CANCELED' : 'FAILED';
        if (query.state === 'FAILED') query.error = toQueryError(error);
        else delete query.error;
        query.finishedAt = Date.now();
        this.releaseQueryLease(query);
        void this.closeRows(query);
      }
    }
    const nextPage = query.state === 'RUNNING' ? pageNumber + 1 : undefined;
    const page = this.page(query, pageNumber, rows, nextPage);
    query.pages.set(pageNumber, page);
    // New pages are consecutive. Retries return the cached page without advancing.
    if (pageNumber >= MAX_CACHED_PAGES_PER_QUERY) {
      query.pages.delete(pageNumber - MAX_CACHED_PAGES_PER_QUERY);
    }
    query.nextPage = nextPage;
    return page;
  }

  private pruneQueries(now: number): void {
    let oldest: QueryExecution | undefined;
    for (const query of this.#queries.values()) {
      if (!isTerminal(query.state) || query.finishedAt === undefined) continue;
      if (now - query.finishedAt >= this.queryRetentionMillis) this.#queries.delete(query.id);
      else if (oldest?.finishedAt === undefined || query.finishedAt < oldest.finishedAt) oldest = query;
    }
    // One submission needs one free slot. Active queries keep their leases.
    if (oldest && this.#queries.size >= this.maxRetainedQueries) this.#queries.delete(oldest.id);
  }

  private page(
    query: QueryExecution,
    pageNumber: number,
    data: readonly (readonly QueryResultValue[])[],
    nextPage: number | undefined,
  ): QueryPage {
    return {
      queryId: query.id,
      pageNumber,
      columns: query.columns.map((column) => ({ ...column, type: clientTypeName(column.type, query.variantMode !== 'json') })),
      data,
      state: query.state,
      ...(query.updateType === undefined ? {} : { updateType: query.updateType }),
      ...(query.updateCount === undefined ? {} : { updateCount: query.updateCount }),
      ...(query.addedPrepare === undefined ? {} : { addedPrepare: query.addedPrepare }),
      ...(query.deallocatedPrepare === undefined ? {} : { deallocatedPrepare: query.deallocatedPrepare }),
      ...(query.setCatalog === undefined ? {} : { setCatalog: query.setCatalog }),
      ...(query.setSchema === undefined ? {} : { setSchema: query.setSchema }),
      ...(query.setSession === undefined ? {} : { setSession: query.setSession }),
      ...(query.setAuthorizationUser === undefined ? {} : { setAuthorizationUser: query.setAuthorizationUser }),
      ...(query.resetAuthorizationUser === undefined ? {} : { resetAuthorizationUser: query.resetAuthorizationUser }),
      ...(query.clearSession === undefined ? {} : { clearSession: query.clearSession }),
      ...(query.setPath === undefined ? {} : { setPath: query.setPath }),
      ...(query.setRole === undefined ? {} : { setRole: query.setRole }),
      ...(query.startedTransactionId === undefined ? {} : { startedTransactionId: query.startedTransactionId }),
      ...(query.clearTransactionId === undefined ? {} : { clearTransactionId: query.clearTransactionId }),
      ...(nextPage === undefined ? {} : { nextPage }),
      ...(query.error === undefined ? {} : { error: query.error }),
      stats: this.stats(query),
    };
  }

  private stats(query: QueryExecution): QueryStats {
    const now = query.finishedAt ?? Date.now();
    const elapsed = Math.max(0, now - query.createdAt);
    const progress = query.progress;
    return {
      state: query.state,
      queued: query.state === 'QUEUED',
      scheduled: query.state === 'RUNNING' || query.state === 'FINISHED',
      nodes: progress?.workerIds.size ?? 0,
      totalSplits: progress?.totalSplits ?? 0,
      completedSplits: progress?.completedSplits ?? 0,
      runningSplits: progress?.runningSplits ?? 0,
      cpuTimeMillis: elapsed,
      wallTimeMillis: elapsed,
      queuedTimeMillis: 0,
      elapsedTimeMillis: elapsed,
      processedRows: query.processedRows,
      processedBytes: query.processedBytes,
      peakMemoryBytes: 0,
      spilledBytes: progress?.spilledBytes ?? 0,
    };
  }

  private watchSignal(query: QueryExecution, signal?: AbortSignal): void {
    if (signal === undefined) { return; }
    const abort = () => this.cancel(query.id);
    signal.addEventListener('abort', abort, { once: true });
    query.detachSignal = () => signal.removeEventListener('abort', abort);
  }

  private releaseQueryLease(query: QueryExecution): void {
    this.clearClientTimeout(query);
    if (!query.leaseOpen) return;
    query.leaseOpen = false;
    query.detachSignal?.();
    delete query.detachSignal;
    this.engine.queryFinished();
  }

  private async closeRows(query: QueryExecution): Promise<void> {
    const iterator = query.iterator;
    delete query.iterator;
    try {
      await iterator?.return?.();
    } catch {
      // Preserve the original query error or cancellation.
    }
  }

  private scheduleClientTimeout(query: QueryExecution): void {
    if (query.state !== 'RUNNING' || query.inFlight.size > 0) return;
    this.clearClientTimeout(query);
    query.clientTimeout = setTimeout(() => {
      delete query.clientTimeout;
      if (query.state !== 'RUNNING') return;
      query.controller.abort();
      query.state = 'FAILED';
      query.error = clientTimeoutError(this.clientTimeoutMillis);
      query.finishedAt = Date.now();
      this.releaseQueryLease(query);
      void this.closeRows(query);
    }, this.clientTimeoutMillis);
    query.clientTimeout.unref?.();
  }

  private clearClientTimeout(query: QueryExecution): void {
    if (query.clientTimeout === undefined) return;
    clearTimeout(query.clientTimeout);
    delete query.clientTimeout;
  }
}

function streamRow(row: readonly QueryResultValue[], binary: readonly number[]): readonly (QueryResultValue | Uint8Array)[] {
  if (binary.length === 0) { return row; }
  const values: (QueryResultValue | Uint8Array)[] = [...row];
  for (const index of binary) {
    const value = row[index];
    if (typeof value === 'string') { values[index] = Buffer.from(value, 'base64'); }
  }
  return values;
}

function checkStreamPage(page: QueryPage, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (page.error) { throw new Error(page.error.message, { cause: page.error }); }
  if (page.state === 'CANCELED') { throw new Error('Query canceled'); }
}

function protocolValue(
  value: TrinoValue,
  type?: TrinoType,
  variantMode: 'json' | 'variant' | 'binary' = 'json',
  preserveIntegers = false,
): QueryResultValue {
  if (isArrayValue(value)) {
    const descriptor = parseComplexType(value.type);
    return value.values.map((item) => protocolValue(item, descriptor?.kind === 'array' ? descriptor.elementType : undefined, variantMode, preserveIntegers));
  }
  if (isRowValue(value)) {
    const descriptor = parseComplexType(value.type);
    return value.values.map((item, index) => protocolValue(item, descriptor?.kind === 'row' ? descriptor.fields[index]?.type : undefined, variantMode, preserveIntegers));
  }
  if (isMapValue(value)) {
    const descriptor = parseComplexType(value.type);
    const entries = Object.create(null) as Record<string, QueryResultValue>;
    for (const [key, item] of value.entries) {
      const keyType = descriptor?.kind === 'map' ? descriptor.keyType : undefined;
      const keyText = protocolMapKey(key, keyType);
      if (Object.hasOwn(entries, keyText)) throw new Error(`MAP keys have the same client protocol representation: ${keyText}`);
      entries[keyText] = protocolValue(item, descriptor?.kind === 'map' ? descriptor.valueType : undefined, variantMode, preserveIntegers);
    }
    return entries;
  }
  if (isVariantValue(value)) {
    if (variantMode === 'binary') {
      decodeVariant(value);
      return { metadata: value.metadata, value: value.value };
    }
    const json = variantJson(value);
    return variantMode === 'variant' ? protocolJsonNode(json.value) : jsonFormat(json);
  }
  if (isNumberValue(value)) return numberToString(value);
  if (isDecimalValue(value)) return decimalToString(value);
  if (isCharValue(value)) return value.value;
  if (isGeometryValue(value)) return geometryClientText(value);
  if (isColorValue(value)) return colorText(value.value);
  if (isKdbTreeValue(value)) return { root: protocolKdbNode(value.root) };
  if (isBingTileValue(value)) return { x: value.x, y: value.y, zoom: value.zoom };
  if (isIntervalValue(value)) return intervalToString(value);
  if (isJsonValue(value)) return jsonFormat(value);
  if (isTemporalValue(value)) return formatTemporalValue(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (preserveIntegers && typeof value === 'number' && type !== undefined && isIntegerType(type)) {
    if (!Number.isSafeInteger(value)) {
      throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Expected a safe integer for ' + type);
    }
    return BigInt(value);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (typeof value === 'number' && type === 'real') {
    return Number(formatFloatingPoint(value, true));
  }
  if (typeof value === 'bigint') {
    if (preserveIntegers) { return value; }
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  return value;
}

function protocolJsonNode(node: JsonNode): QueryResultValue {
  switch (node.kind) {
    case 'null': return null;
    case 'boolean': case 'string': return node.value;
    case 'number': {
      if (/^-?\d+$/.test(node.text)) {
        const integer = BigInt(node.text);
        const number = Number(integer);
        return Number.isSafeInteger(number) ? number : integer;
      }
      const number = Number(node.text);
      if (Number.isFinite(number) && node.text.replace(/[^0-9]/g, '').replace(/^0+|0+$/g, '').length <= 15) return number;
      const json = JSON as typeof JSON & { rawJSON(text: string): unknown };
      return json.rawJSON(node.text) as QueryResultValue;
    }
    case 'array': return node.values.map(protocolJsonNode);
    case 'object': return Object.fromEntries(node.entries.map(({ key, value }) => [key, protocolJsonNode(value)]));
  }
}

function protocolKdbNode(node: import('./types.js').KdbNode): QueryResultObject {
  const extent = { ...node.extent };
  return 'leafId' in node ? { extent, leafId: node.leafId }
    : { extent, left: protocolKdbNode(node.left), right: protocolKdbNode(node.right) };
}

function protocolMapKey(value: TrinoValue, type?: TrinoType): string {
  if (isColorValue(value)) return colorText(value.value);
  if (isBingTileValue(value)) return 'BingTile{x=' + value.x + ', y=' + value.y + ', zoom_level=' + value.zoom + '}';
  // Trino renders composite keys as Java lists in the client protocol.
  if (isArrayValue(value)) {
    const descriptor = parseComplexType(value.type);
    const elementType = descriptor?.kind === 'array' ? descriptor.elementType : undefined;
    return '[' + value.values.map((item) => protocolMapKey(item, elementType)).join(', ') + ']';
  }
  if (isRowValue(value)) {
    const descriptor = parseComplexType(value.type);
    return '[' + value.values.map((item, index) =>
      protocolMapKey(item, descriptor?.kind === 'row' ? descriptor.fields[index]?.type : undefined)).join(', ') + ']';
  }
  if (isMapValue(value)) {
    const descriptor = parseComplexType(value.type);
    const keyType = descriptor?.kind === 'map' ? descriptor.keyType : undefined;
    const valueType = descriptor?.kind === 'map' ? descriptor.valueType : undefined;
    return '{' + value.entries.map(([key, item]) => `${protocolMapKey(key, keyType)}=${protocolMapKey(item, valueType)}`).join(', ') + '}';
  }
  if (typeof value === 'number' && (type === 'real' || type === 'double')) {
    return formatFloatingPointKey(value, type === 'real');
  }
  const result = protocolValue(value, type);
  return result !== null && typeof result === 'object' ? JSON.stringify(result, bigintJsonReplacer) : String(result);
}

function bigintJsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function toQueryError(error: unknown): QueryError {
  const message = error instanceof Error ? error.message : String(error);
  const type = error instanceof Error ? error.name : 'Error';
  if (error instanceof TrinoSqlError) {
    return {
      message,
      errorName: error.errorName,
      errorType: error.errorName === 'GENERIC_INTERNAL_ERROR' || error.errorName === 'FUNCTION_IMPLEMENTATION_MISSING' ? 'INTERNAL_ERROR' : 'USER_ERROR',
      errorCode: error.errorCode,
      errorLocation: null,
      failureInfo: { type, message, suppressed: [], stack: [] },
    };
  }
  const isUserError = type === 'SqlParseError'
    || message.includes('does not exist')
    || message.includes('cannot be resolved')
    || message.includes('is ambiguous')
    || message.includes('is not registered')
    || message.includes('requires ')
    || message.includes('must be grouped')
    || message.includes('outside the SELECT list')
    || message.includes('queries must return')
    || message.includes('column types')
    || message.includes('ORDER BY')
    || message.toLowerCase().includes('subquery')
    || message.includes('WITH query')
    || message.toLowerCase().includes('set operation')
    || message.includes('aliases were provided')
    || message.includes('LIKE')
    || message.toLowerCase().includes('transaction')
    || message.toLowerCase().includes('catalog')
    || message.toLowerCase().includes('out of range')
    || message.includes('Unsupported operator');
  return {
    message,
    errorName: isUserError ? 'SYNTAX_ERROR' : 'GENERIC_INTERNAL_ERROR',
    errorType: isUserError ? 'USER_ERROR' : 'INTERNAL_ERROR',
    errorCode: isUserError ? 1 : 65536,
    errorLocation: null,
    failureInfo: { type, message, suppressed: [], stack: [] },
  };
}

function clientTimeoutError(timeoutMillis: number): QueryError {
  const message = `Query canceled after no client activity for ${timeoutMillis} ms`;
  return {
    message,
    errorName: 'USER_CANCELED',
    errorType: 'USER_ERROR',
    errorCode: 3,
    errorLocation: null,
    failureInfo: { type: 'TrinoException', message, suppressed: [], stack: [] },
  };
}

function isTerminal(state: QueryState): boolean {
  return state === 'FINISHED' || state === 'FAILED' || state === 'CANCELED';
}
