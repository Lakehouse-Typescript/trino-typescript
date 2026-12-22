import type { SelectPlan } from './plan.js';
import type { ExecutionProgress, ExchangeSink, PartitionedJoinTask, WorkerTask } from './task.js';
import type { TrinoValue } from '../types.js';
import type { Worker } from './worker.js';

interface RunningTask {
  readonly iterator: AsyncIterator<readonly TrinoValue[]>;
  readonly result: Promise<{ readonly taskIndex: number; readonly row: IteratorResult<readonly TrinoValue[]> }>;
}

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
    return this.runTasks(createTasks(plan, queryId, progress.evaluationContext, exchangeSink), queryId, signal, progress, workers);
  }

  executePartitionedJoin(
    tasks: readonly PartitionedJoinTask[],
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): AsyncIterable<readonly TrinoValue[]> {
    return this.runJoinTasks(tasks, signal, progress, workers);
  }

  private async *runTasks(
    tasks: Iterable<WorkerTask>,
    queryId: string,
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): AsyncIterable<readonly TrinoValue[]> {
    if (workers.length === 0) throw new Error('At least one worker is required');
    const taskIterator = tasks[Symbol.iterator]();
    const active = new Map<number, RunningTask>();
    let taskIndex = 0;
    let workerIndex = 0;

    const scheduleNext = (): boolean => {
      const next = taskIterator.next();
      if (next.done) return false;
      const index = taskIndex++;
      const worker = workers[workerIndex % workers.length];
      workerIndex++;
      if (worker === undefined) throw new Error('Worker assignment failed');
      progress.workerIds.add(worker.id);
      progress.runningSplits++;
      const iterator = worker.execute(next.value, signal)[Symbol.asyncIterator]();
      active.set(index, { iterator, result: nextResult(index, iterator) });
      return true;
    };

    const scheduleAvailable = () => {
      while (!signal.aborted && active.size < this.maxConcurrentTasks && scheduleNext()) {
        continue;
      }
    };

    scheduleAvailable();
    try {
      while (active.size > 0 && !signal.aborted) {
        const finished = await Promise.race([...active.values()].map((task) => task.result));
        const running = active.get(finished.taskIndex);
        active.delete(finished.taskIndex);
        if (running === undefined) continue;
        if (finished.row.done) {
          progress.runningSplits--;
          progress.completedSplits++;
          scheduleAvailable();
          continue;
        }
        active.set(finished.taskIndex, {
          iterator: running.iterator,
          result: nextResult(finished.taskIndex, running.iterator),
        });
        scheduleAvailable();
        yield finished.row.value;
      }
    } finally {
      for (const task of active.values()) {
        progress.runningSplits = Math.max(0, progress.runningSplits - 1);
        const closing = task.iterator.return?.();
        if (closing !== undefined) void Promise.resolve(closing).catch(() => undefined);
      }
      active.clear();
    }
  }

  private async *runJoinTasks(
    tasks: readonly PartitionedJoinTask[],
    signal: AbortSignal,
    progress: ExecutionProgress,
    workers: readonly Worker[],
  ): AsyncIterable<readonly TrinoValue[]> {
    if (workers.length === 0) throw new Error('At least one worker is required');
    const active = new Map<number, RunningTask>();
    let taskIndex = 0;
    let workerIndex = 0;

    const scheduleNext = (): boolean => {
      const task = tasks[taskIndex];
      if (task === undefined) return false;
      const worker = workers[workerIndex % workers.length];
      workerIndex++;
      if (worker === undefined || worker.executePartitionedJoin === undefined) {
        throw new Error('Worker does not support partitioned hash joins');
      }
      const index = taskIndex++;
      progress.workerIds.add(worker.id);
      const iterator = worker.executePartitionedJoin(task, signal, undefined, progress)[Symbol.asyncIterator]();
      active.set(index, { iterator, result: nextResult(index, iterator) });
      return true;
    };

    const scheduleAvailable = () => {
      while (!signal.aborted && active.size < this.maxConcurrentTasks && scheduleNext()) continue;
    };

    scheduleAvailable();
    try {
      while (active.size > 0 && !signal.aborted) {
        const finished = await Promise.race([...active.values()].map((task) => task.result));
        const running = active.get(finished.taskIndex);
        active.delete(finished.taskIndex);
        if (running === undefined) continue;
        if (finished.row.done) {
          scheduleAvailable();
          continue;
        }
        active.set(finished.taskIndex, {
          iterator: running.iterator,
          result: nextResult(finished.taskIndex, running.iterator),
        });
        scheduleAvailable();
        yield finished.row.value;
      }
    } finally {
      for (const task of active.values()) {
        const closing = task.iterator.return?.();
        if (closing !== undefined) void Promise.resolve(closing).catch(() => undefined);
      }
      active.clear();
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

function nextResult(
  taskIndex: number,
  iterator: AsyncIterator<readonly TrinoValue[]>,
): RunningTask['result'] {
  return iterator.next().then((row) => ({ taskIndex, row }));
}

