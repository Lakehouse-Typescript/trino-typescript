import type { SelectPlan } from './plan.js';
import type { ExecutionProgress, ExchangeSink, PartitionedJoinTask, WorkerTask } from './task.js';
import type { TrinoValue } from '../types.js';
import type { Worker } from './worker.js';

type Rows = AsyncIterable<readonly TrinoValue[]>;
type Cursor = AsyncIterator<readonly TrinoValue[]>;
type Completion = { cursor: Cursor; row: IteratorResult<readonly TrinoValue[]> } | { error: unknown };

export class SplitScheduler {
  constructor(
    private readonly workers: readonly Worker[],
    private readonly maxConcurrentTasks = Math.max(1, workers.length * 4),
  ) {
    if (workers.length === 0) throw new Error('At least one worker is required');
    if (!Number.isSafeInteger(maxConcurrentTasks) || maxConcurrentTasks < 1) {
      throw new RangeError('maxConcurrentTasks must be a positive safe integer');
    }
  }

  execute(
    plan: SelectPlan,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[] = this.workers,
    exchangeSink?: ExchangeSink,
  ): AsyncIterable<readonly TrinoValue[]> {
    return this.runTasks(
      createTasks(plan, queryId, progress.evaluationContext, exchangeSink), signal, progress, workers,
      (worker, task, scope) => worker.execute(task, scope), true,
    );
  }

  executePartitionedJoin(
    tasks: readonly PartitionedJoinTask[],
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): AsyncIterable<readonly TrinoValue[]> {
    return this.runTasks(tasks, signal, progress, workers, (worker, task, scope) => {
      if (!worker.executePartitionedJoin) throw new Error('Worker does not support partitioned hash joins');
      return worker.executePartitionedJoin(task, scope, undefined, progress);
    }, false);
  }

  private async *runTasks<T>(
    tasks: Iterable<T>,
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
    start: (worker: Worker, task: T, scope: AbortSignal) => Rows,
    countSplits: boolean,
  ): Rows {
    if (workers.length === 0) throw new Error('At least one worker is required');
    const source = tasks[Symbol.iterator]();
    const scope = new AbortController();
    const taskSignal = scope.signal;
    const active = new Set<Cursor>();
    const ready: Completion[] = [];
    let workerIndex = 0;
    let exhausted = false;
    let wake: (() => void) | undefined;
    const notify = () => wake?.();
    const abort = () => {
      scope.abort(signal.reason);
      notify();
    };

    // One outstanding read per cursor. Observe failures even while the consumer
    // is paused at yield, and cancel sibling requests before closing iterators.
    const read = async (cursor: Cursor) => {
      try {
        const row = await cursor.next();
        if (!taskSignal.aborted) ready.push({ cursor, row });
      } catch (error) {
        if (taskSignal.aborted) return;
        ready.push({ error });
        scope.abort();
      }
      notify();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      while (!signal.aborted) {
        while (!exhausted && !taskSignal.aborted && active.size < this.maxConcurrentTasks) {
          const next = source.next();
          if (next.done) {
            exhausted = true;
            break;
          }
          const worker = workers[workerIndex++ % workers.length];
          if (!worker) throw new Error('Worker assignment failed');
          const cursor = start(worker, next.value, taskSignal)[Symbol.asyncIterator]();
          active.add(cursor);
          progress.workerIds.add(worker.id);
          if (countSplits) progress.runningSplits++;
          void read(cursor);
        }
        if (!active.size || signal.aborted) break;
        const finished = ready.shift();
        if (!finished) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = undefined;
          continue;
        }
        if ('error' in finished) throw finished.error;
        if (finished.row.done) {
          active.delete(finished.cursor);
          if (countSplits) {
            progress.runningSplits--;
            progress.completedSplits++;
          }
        } else {
          if (!taskSignal.aborted) void read(finished.cursor);
          yield finished.row.value;
        }
      }
    } finally {
      signal.removeEventListener('abort', abort);
      if (active.size) scope.abort();
      if (countSplits) progress.runningSplits -= active.size;
      for (const cursor of active) {
        // A worker may still be blocked in next(), or throw during cleanup.
        void Promise.resolve().then(() => cursor.return?.()).catch(() => undefined);
      }
      if (!exhausted) source.return?.();
    }
  }
}

function* createTasks(
  plan: SelectPlan,
  queryId: string,
  evaluationContext?: ExecutionProgress['evaluationContext'],
  exchangeSink?: ExchangeSink,
): Generator<WorkerTask> {
  let index = 0;
  if (plan.source.kind === 'single') {
    yield {
      taskId: `${queryId}.${index}`,
      ...(plan.transactionId === undefined ? {} : { transactionId: plan.transactionId }),
      source: { kind: 'single' },
      projections: plan.workerProjections,
      ...(plan.aggregate ? { partialAggregation: { groupBy: plan.groupBy, aggregates: plan.aggregateSpecs } } : {}),
      ...(plan.filter === undefined ? {} : { filter: plan.filter }),
      ...(evaluationContext === undefined ? {} : { evaluationContext }),
      ...(exchangeSink === undefined ? {} : { exchangeSink }),
    };
    return;
  }
  if (plan.source.kind === 'join' || plan.source.kind === 'subquery' || plan.source.kind === 'sample'
    || plan.source.kind === 'unnest' || plan.source.kind === 'jsonTable'
    || plan.source.kind === 'tableFunction' || plan.source.kind === 'matchRecognize') {
    throw new Error('Coordinator relation sources must be executed one relation at a time');
  }
  const taskPrefix = `${queryId}.${plan.source.relationIndex}`;
  for (const split of plan.source.splits) {
    yield {
      taskId: `${taskPrefix}.${index++}`,
      ...(plan.transactionId === undefined ? {} : { transactionId: plan.transactionId }),
      source: {
        kind: 'scan',
        catalog: plan.source.catalog,
        schema: plan.source.schema,
        table: plan.source.table,
        split,
        columns: plan.source.columns,
        connectorSession: plan.source.connectorSession,
      },
      projections: plan.workerProjections,
      ...(plan.aggregate ? { partialAggregation: { groupBy: plan.groupBy, aggregates: plan.aggregateSpecs } } : {}),
      ...(plan.filter === undefined ? {} : { filter: plan.filter }),
      ...(evaluationContext === undefined ? {} : { evaluationContext }),
      ...(exchangeSink === undefined ? {} : { exchangeSink }),
    };
  }
}
