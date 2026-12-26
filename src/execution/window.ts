import type { Expression, SortItem, WindowFrameBound, WindowFunctionExpression, WindowSpecification } from '../sql/ast.js';
import { mapAggregateCallChildren } from '../sql/ast.js';
import {
  compareSortValues,
  compareValues,
  evaluate,
  evaluateGrouped,
  expressionKey,
  expressionType,
} from '../sql/evaluator.js';
import type { Column, QueryEvaluationContext, Row, TrinoType, TrinoValue } from '../types.js';
import { addInput, createAccumulator, finalizeAccumulator } from './aggregation.js';
import type { SelectPlan } from './plan.js';
import type { AggregateSpec } from './task.js';
import { trinoGroupingValueKey } from '../sql/complex.js';
import { isAggregateFunction } from '../sql/aggregates.js';
import { EXECUTION_CHECKPOINT_INTERVAL, yieldForEvents } from './checkpoint.js';
import { commonIntegerType, isDecimalValue, isIntegerType, isIntervalValue } from '../types.js';
import { TrinoSqlError } from '../sql/errors.js';

async function checkpoint(index: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (index > 0 && index % EXECUTION_CHECKPOINT_INTERVAL === 0) return yieldForEvents(signal);
  return true;
}

interface WindowInputRow {
  readonly rows: readonly Row[];
  readonly aggregateValues: ReadonlyMap<string, TrinoValue>;
  readonly groupedValues: ReadonlyMap<string, TrinoValue>;
  readonly groupingSet: readonly Expression[];
  readonly windowValues: Map<string, TrinoValue>;
  readonly evaluationContext?: QueryEvaluationContext;
}

interface WindowEntry {
  readonly input: WindowInputRow;
  readonly sourceIndex: number;
  readonly orderValues: readonly TrinoValue[];
}

interface PeerGroup {
  readonly start: number;
  readonly end: number;
}

export async function* evaluateWindowedRows(
  plan: SelectPlan,
  sourceRows: AsyncIterable<Row>,
  signal: AbortSignal,
  emptyRepresentative?: Row,
  evaluationContext?: QueryEvaluationContext,
): AsyncIterable<readonly TrinoValue[]> {
  const inputs = plan.aggregate
    ? await aggregateWindowInput(plan, sourceRows, signal, emptyRepresentative, evaluationContext)
    : await ordinaryWindowInput(plan, sourceRows, signal, evaluationContext);

  for (const expression of plan.windowExpressions) {
    if (signal.aborted) return;
    await evaluateWindowFunction(plan, expression, inputs, signal);
  }

  // Resolve directly projected window keys once, even when also used for sorting.
  const projectors = [...plan.projections, ...plan.sortItems].map(({ expression }) => {
    if (expression.kind === 'call' && expression.over !== undefined) {
      const key = expressionKey(expression);
      return (input: WindowInputRow) => windowValue(input.windowValues, key, expression.name);
    }
    return (input: WindowInputRow) => evaluateAtStage(plan, replaceWindowCalls(expression, input.windowValues), input);
  });
  for (const [index, input] of inputs.entries()) {
    if (!(await checkpoint(index, signal))) return;
    yield projectors.map((project) => project(input));
  }
}

async function ordinaryWindowInput(
  plan: SelectPlan,
  sourceRows: AsyncIterable<Row>,
  signal: AbortSignal,
  evaluationContext?: QueryEvaluationContext,
): Promise<WindowInputRow[]> {
  const rows: WindowInputRow[] = [];
  let index = 0;
  for await (const row of sourceRows) {
    if (!(await checkpoint(index++, signal))) return rows;
    if (plan.filter !== undefined && evaluate(plan.filter, row, evaluationContext) !== true) continue;
    rows.push({
      rows: [row],
      aggregateValues: new Map(),
      groupedValues: new Map(),
      groupingSet: [],
      windowValues: new Map(),
      ...(evaluationContext === undefined ? {} : { evaluationContext }),
    });
  }
  return rows;
}

async function aggregateWindowInput(
  plan: SelectPlan,
  sourceRows: AsyncIterable<Row>,
  signal: AbortSignal,
  emptyRepresentative?: Row,
  evaluationContext?: QueryEvaluationContext,
): Promise<WindowInputRow[]> {
  const groups = new Map<string, {
    readonly keys: readonly TrinoValue[];
    readonly groupingSet: readonly Expression[];
    readonly representative: Row;
    readonly accumulators: ReturnType<typeof createAccumulator>[];
  }>();
  const groupingSets = plan.groupingSets ?? [plan.groupBy];
  let work = 0;
  for await (const row of sourceRows) {
    if (!(await checkpoint(work++, signal))) return [];
    if (plan.filter !== undefined && evaluate(plan.filter, row, evaluationContext) !== true) continue;
    for (const [setIndex, groupingSet] of groupingSets.entries()) {
      if (!(await checkpoint(work++, signal))) return [];
      const included = new Set(groupingSet.map(expressionKey));
      const keys = plan.groupBy.map((expression) =>
        included.has(expressionKey(expression)) ? evaluate(expression, row, evaluationContext) : null);
      const setValues = groupingSet.map((expression) => evaluate(expression, row, evaluationContext));
      const key = JSON.stringify([setIndex, setValues.map((value) => trinoGroupingValueKey(value, work))]);
      let group = groups.get(key);
      if (group === undefined) {
        group = { keys, groupingSet, representative: row, accumulators: plan.aggregateSpecs.map(createAccumulator) };
        groups.set(key, group);
      }
      plan.aggregateSpecs.forEach((spec, index) => addInput(group!.accumulators[index]!, spec, row, evaluationContext));
    }
  }
  if (groups.size === 0) {
    for (const [setIndex, groupingSet] of groupingSets.entries()) {
      if (groupingSet.length !== 0) continue;
      groups.set(JSON.stringify([setIndex, []]), {
        keys: plan.groupBy.map(() => null),
        groupingSet,
        representative: emptyRepresentative ?? {},
        accumulators: plan.aggregateSpecs.map(createAccumulator),
      });
    }
  }

  const inputs: WindowInputRow[] = [];
  for (const [index, group] of [...groups.values()].entries()) {
    if (!(await checkpoint(index, signal))) return inputs;
    const groupedValues = new Map(group.keys.map((value, index) => [expressionKey(plan.groupBy[index]!), value]));
    const aggregateValues = new Map(plan.aggregateSpecs.map((spec, index) => [
      expressionKey(spec.expression),
      finalizeAccumulator(group.accumulators[index]!),
    ]));
    const rows = [group.representative];
    const having = plan.having === undefined ? undefined : replaceGroupingCalls(plan.having, group.groupingSet);
    if (having !== undefined && evaluateGrouped(having, rows, aggregateValues, groupedValues, evaluationContext) !== true) continue;
    inputs.push({
      rows,
      aggregateValues,
      groupedValues,
      groupingSet: group.groupingSet,
      windowValues: new Map(),
      ...(evaluationContext === undefined ? {} : { evaluationContext }),
    });
  }
  return inputs;
}

async function evaluateWindowFunction(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  inputs: readonly WindowInputRow[],
  signal: AbortSignal,
): Promise<void> {
  if (expression.over.kind !== 'specification') throw new Error('Window specification was not resolved');
  const specification = expression.over.specification;
  const partitions = new Map<string, WindowEntry[]>();
  let work = 0;
  for (const [sourceIndex, input] of inputs.entries()) {
    if (!(await checkpoint(work++, signal))) return;
    const partitionValues = specification.partitionBy.map((part) => evaluateAtStage(plan, part, input));
    const key = JSON.stringify(partitionValues.map((value) => trinoGroupingValueKey(value, sourceIndex)));
    const entries = partitions.get(key) ?? [];
    entries.push({
      input,
      sourceIndex,
      orderValues: specification.orderBy.map((item) => evaluateAtStage(plan, item.expression, input)),
    });
    partitions.set(key, entries);
  }

  const name = expression.name.toLowerCase();
  const valueKey = expressionKey(expression);
  const navigation = ['first_value', 'last_value', 'nth_value'].includes(name);
  for (const entries of partitions.values()) {
    if (signal.aborted) return;
    entries.sort((left, right) => {
      const order = compareWindowOrder(left.orderValues, right.orderValues, specification.orderBy);
      return order === 0 ? left.sourceIndex - right.sourceIndex : order;
    });
    if (name === 'lead' || name === 'lag') {
      const index = await indexNavigationValues(plan, expression, entries, signal);
      if (signal.aborted) return;
      await evaluateLeadLag(plan, expression, entries, index, name, valueKey, signal);
      continue;
    }
    const peers = await peerGroups(entries, specification.orderBy, signal);
    if (signal.aborted) return;
    const peerAtPosition: PeerGroup[] = new Array(entries.length);
    const peerIndexAtPosition: number[] = new Array(entries.length);
    work = 0;
    for (const [peerIndex, peer] of peers.entries()) {
      for (let index = peer.start; index <= peer.end; index++) {
        if (!(await checkpoint(work++, signal))) return;
        peerAtPosition[index] = peer;
        peerIndexAtPosition[index] = peerIndex;
      }
    }
    if (await evaluateCumulativeWindow(plan, expression, specification, entries, peers, signal)) {
      if (signal.aborted) return;
      continue;
    }
    if (await evaluateSlidingRowsAggregate(
      plan,
      expression,
      specification,
      entries,
      peers,
      peerAtPosition,
      peerIndexAtPosition,
      signal,
    )) {
      if (signal.aborted) return;
      continue;
    }
    const navigationIndex = navigation ? await indexNavigationValues(plan, expression, entries, signal) : undefined;
    if (signal.aborted) return;
    const rangeFrame = createRangeFrameCursor(plan, specification, entries, peerAtPosition);
    for (let position = 0; position < entries.length; position++) {
      if (!(await checkpoint(position, signal))) return;
      const bounds = rangeFrame?.(position);
      const value = await evaluateWindowAtPosition(
        plan, expression, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position, signal, navigationIndex, bounds,
      );
      entries[position]!.input.windowValues.set(valueKey, value);
    }
  }
}

interface NavigationIndex {
  readonly values: readonly TrinoValue[];
  // Number of retained values strictly before a physical row boundary.
  readonly before: (position: number) => number;
}

function navigationArgument(expression: WindowFunctionExpression, index: 0 | 2): Expression {
  const argument = expression.arguments[index]!;
  const source = expression.resolvedArgumentTypes?.[index];
  const target = expression.resolvedResultType;
  if (source === undefined || target === undefined || source === target) return argument;
  return { kind: 'call', name: 'cast', arguments: [argument], castType: target, resolvedCastSourceType: source };
}

async function indexNavigationValues(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  entries: readonly WindowEntry[],
  signal: AbortSignal,
): Promise<NavigationIndex> {
  const argument = navigationArgument(expression, 0);
  const values: TrinoValue[] = [];
  const prefix = expression.nullTreatment === 'IGNORE' ? new Uint32Array(entries.length + 1) : undefined;
  for (let position = 0; position < entries.length; position++) {
    if (!(await checkpoint(position, signal))) break;
    const value = evaluateAtStage(plan, argument, entries[position]!.input);
    if (prefix === undefined || value !== null) values.push(value);
    if (prefix !== undefined) prefix[position + 1] = values.length;
  }
  return { values, before: (position) => prefix === undefined ? position : prefix[position]! };
}

async function evaluateLeadLag(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  entries: readonly WindowEntry[],
  { values, before }: NavigationIndex,
  name: 'lead' | 'lag',
  valueKey: string,
  signal: AbortSignal,
): Promise<void> {
  const offsetArgument = expression.arguments[1];
  const fallback = expression.arguments[2] === undefined ? undefined : navigationArgument(expression, 2);
  for (let position = 0; position < entries.length; position++) {
    if (!(await checkpoint(position, signal))) return;
    const input = entries[position]!.input;
    const offset = offsetArgument === undefined ? 1 : windowInteger(evaluateAtStage(plan, offsetArgument, input), name);
    let value: TrinoValue;
    if (offset === 0) {
      // The current row exists even when IGNORE NULLS omitted it from the index.
      const current = before(position);
      value = current === before(position + 1) ? null : values[current]!;
    } else {
      const target = name === 'lead' ? before(position + 1) + offset - 1 : before(position) - offset;
      value = target >= 0 && target < values.length ? values[target]!
        : fallback === undefined ? null : evaluateAtStage(plan, fallback, input);
    }
    input.windowValues.set(valueKey, value);
  }
}

async function evaluateCumulativeWindow(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peers: readonly PeerGroup[],
  signal: AbortSignal,
): Promise<boolean> {
  const name = expression.name.toLowerCase();
  if (!isAggregateFunction(name) || expression.aggregateOrderBy !== undefined) return false;

  const frame = specification.frame;
  const fullPartition = frame === undefined && specification.orderBy.length === 0
    || frame !== undefined
    && frame.start.kind === 'UNBOUNDED PRECEDING'
    && frame.end.kind === 'UNBOUNDED FOLLOWING'
    && frame.exclude === undefined;
  const cumulativeFrame = frame === undefined
    ? specification.orderBy.length > 0
    : frame.start.kind === 'UNBOUNDED PRECEDING'
      && frame.end.kind === 'CURRENT ROW'
      && frame.exclude === undefined;
  if (!fullPartition && !cumulativeFrame) return false;

  const { over: _over, ...aggregateCall } = expression;
  const spec: AggregateSpec = {
    expression: aggregateCall,
    resultType: expression.resolvedResultType ?? expressionType(expression, plan.inputColumns),
  };
  const accumulator = createAccumulator(spec);
  const addEntry = (index: number): void => {
    const input = entries[index]!.input;
    if (aggregateCall.aggregateFilter !== undefined
      && evaluateAtStage(plan, aggregateCall.aggregateFilter, input) !== true) return;
    const literalize = (child: Expression): Expression => child.kind === 'star'
      || child.kind === 'call' && child.lambdaParameters !== undefined
      ? child
      : { kind: 'literal', value: evaluateAtStage(plan, child, input) };
    const rowCall = mapAggregateCallChildren(aggregateCall, literalize);
    addInput(accumulator, { ...spec, expression: rowCall }, {}, input.evaluationContext);
  };
  const valueKey = expressionKey(expression);
  const publish = async (start: number, end: number): Promise<boolean> => {
    const value = finalizeAccumulator(accumulator);
    for (let index = start; index <= end; index++) {
      if (!(await checkpoint(index - start, signal))) return false;
      entries[index]!.input.windowValues.set(valueKey, value);
    }
    return true;
  };

  if (fullPartition) {
    for (let index = 0; index < entries.length; index++) {
      if (!(await checkpoint(index, signal))) return true;
      addEntry(index);
    }
    await publish(0, entries.length - 1);
    return true;
  }

  if (frame?.unit === 'ROWS') {
    for (let index = 0; index < entries.length; index++) {
      if (!(await checkpoint(index, signal))) return true;
      addEntry(index);
      if (!(await publish(index, index))) return true;
    }
    return true;
  }

  for (const peer of peers) {
    for (let index = peer.start; index <= peer.end; index++) {
      if (!(await checkpoint(index - peer.start, signal))) return true;
      addEntry(index);
    }
    if (!(await publish(peer.start, peer.end))) return true;
  }
  return true;
}

async function evaluateSlidingRowsAggregate(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peers: readonly PeerGroup[],
  peerAtPosition: readonly PeerGroup[],
  peerIndexAtPosition: readonly number[],
  signal: AbortSignal,
): Promise<boolean> {
  const frame = specification.frame;
  const name = expression.name.toLowerCase();
  if (frame?.unit !== 'ROWS'
    || (frame.exclude !== undefined && frame.exclude !== 'NO OTHERS')
    || !['count', 'count_if', 'sum', 'avg'].includes(name)
    || expression.distinct === true
    || expression.aggregateOrderBy !== undefined
    || !isLiteralFrameBound(frame.start)
    || !isLiteralFrameBound(frame.end)) {
    return false;
  }

  const argument = expression.arguments[0];
  const argumentType = argument === undefined || argument.kind === 'star'
    ? 'unknown'
    : windowExpressionType(plan, argument);
  if ((name === 'sum' || name === 'avg')
    && (argument === undefined || argument.kind === 'star' || !isIntegerType(argumentType))) {
    return false;
  }
  if (name === 'count_if' && (argument === undefined || argument.kind === 'star')) {
    throw new Error('count_if requires one argument');
  }

  const valueKey = expressionKey(expression);
  const countPrefix = new Array<number>(entries.length + 1);
  const sumPrefix = name === 'sum' || name === 'avg' ? new Array<bigint>(entries.length + 1) : undefined;
  countPrefix[0] = 0;
  if (sumPrefix !== undefined) sumPrefix[0] = 0n;
  for (let index = 0; index < entries.length; index++) {
    if (!(await checkpoint(index, signal))) return true;
    const input = entries[index]!.input;
    const included = expression.aggregateFilter === undefined
      || evaluateAtStage(plan, expression.aggregateFilter, input) === true;
    let count = countPrefix[index]!;
    let sum = sumPrefix?.[index] ?? 0n;
    if (included) {
      if (name === 'count') {
        if (argument === undefined || argument.kind === 'star' || evaluateAtStage(plan, argument, input) !== null) count++;
      } else if (name === 'count_if') {
        const value = evaluateAtStage(plan, argument!, input);
        if (value !== null && typeof value !== 'boolean') throw new Error('count_if requires BOOLEAN values');
        if (value === true) count++;
      } else {
        const value = evaluateAtStage(plan, argument!, input);
        if (value !== null) {
          if (typeof value !== 'bigint') throw new Error(`${name} requires integer values for the sliding window fast path`);
          sum += value;
          count++;
        }
      }
    }
    countPrefix[index + 1] = count;
    if (sumPrefix !== undefined) sumPrefix[index + 1] = sum;
  }

  for (let position = 0; position < entries.length; position++) {
    if (!(await checkpoint(position, signal))) return true;
    const start = frameBoundIndex(
      plan, frame.start, true, 'ROWS', specification, entries, peers, peerAtPosition, peerIndexAtPosition, position,
    );
    const end = frameBoundIndex(
      plan, frame.end, false, 'ROWS', specification, entries, peers, peerAtPosition, peerIndexAtPosition, position,
    );
    const first = Math.max(0, start);
    const last = Math.min(entries.length - 1, end);
    const count = first > last ? 0 : countPrefix[last + 1]! - countPrefix[first]!;
    let value: TrinoValue;
    if (name === 'count' || name === 'count_if') value = BigInt(count);
    else if (count === 0) value = null;
    else {
      const total = sumPrefix![last + 1]! - sumPrefix![first]!;
      value = name === 'avg' ? Number(total) / count : total;
    }
    entries[position]!.input.windowValues.set(valueKey, value);
  }
  return true;
}

function isLiteralFrameBound(bound: WindowFrameBound): boolean {
  return bound.kind !== 'PRECEDING' && bound.kind !== 'FOLLOWING' || bound.offset.kind === 'literal';
}

function windowExpressionType(plan: SelectPlan, expression: Expression): TrinoType {
  return expressionType(expression, [...plan.inputColumns, ...boundWindowInputColumns(plan.source)]);
}

function boundWindowInputColumns(source: SelectPlan['source']): Column[] {
  if (source.kind === 'scan' || source.kind === 'subquery'
    || source.kind === 'tableFunction' || source.kind === 'matchRecognize') {
    return source.keys.flatMap((name, index) => {
      const column = source.columns[index];
      return column === undefined ? [] : [{ ...column, name }];
    });
  }
  if (source.kind === 'join') {
    return [
      ...boundWindowInputColumns(source.left),
      ...boundWindowInputColumns(source.right),
      ...(source.usingColumns ?? []).map((column) => ({ name: column.key, type: column.type, nullable: true })),
    ];
  }
  return [];
}

async function evaluateWindowAtPosition(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peers: readonly PeerGroup[],
  peerAtPosition: readonly PeerGroup[],
  peerIndexAtPosition: readonly number[],
  position: number,
  signal: AbortSignal,
  navigation: NavigationIndex | undefined,
  rangeBounds?: RangeBounds,
): Promise<TrinoValue> {
  const name = expression.name.toLowerCase();
  const peer = peerAtPosition[position]!;
  if (name === 'row_number') return BigInt(position + 1);
  if (name === 'rank') return BigInt(peer.start + 1);
  if (name === 'dense_rank') return BigInt(peerIndexAtPosition[position]! + 1);
  if (name === 'percent_rank') {
    return entries.length <= 1 ? 0 : (peer.start / (entries.length - 1));
  }
  if (name === 'cume_dist') return (peer.end + 1) / entries.length;
  if (name === 'ntile') {
    const value = evaluateAtStage(plan, expression.arguments[0]!, entries[position]!.input);
    if (value === null) return null;
    const buckets = windowInteger(value, name);
    const quotient = Math.floor(entries.length / buckets);
    const remainder = entries.length % buckets;
    if (quotient === 0) return BigInt(position + 1);
    const largerBucketWidth = quotient + 1;
    if (position < largerBucketWidth * remainder) return BigInt(Math.floor(position / largerBucketWidth) + 1);
    return BigInt(remainder + Math.floor((position - largerBucketWidth * remainder) / quotient) + 1);
  }

  const ranges = frameRanges(
    plan, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position, rangeBounds,
  );
  if (navigation === undefined) return evaluateAggregateWindow(plan, expression, ranges, entries, signal);
  if (ranges.length === 0) return null;
  let nth = 1;
  if (name === 'nth_value') {
    const offset = evaluateAtStage(plan, expression.arguments[1]!, entries[position]!.input);
    if (offset === null) return null;
    nth = windowInteger(offset, name);
  }
  const { before, values } = navigation;
  const last = name === 'last_value';
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[last ? ranges.length - 1 - i : i]!;
    const start = before(range.start);
    const end = before(range.end + 1);
    if (nth <= end - start) return values[last ? end - 1 : start + nth - 1]!;
    nth -= end - start;
  }
  return null;
}

async function evaluateAggregateWindow(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  ranges: readonly RangeBounds[],
  entries: readonly WindowEntry[],
  signal: AbortSignal,
): Promise<TrinoValue> {
  const { over: _over, aggregateFilter, ...aggregateCall } = expression;
  const spec: AggregateSpec = {
    expression: aggregateCall,
    resultType: expression.resolvedResultType ?? expressionType(expression, plan.inputColumns),
  };
  const accumulator = createAccumulator(spec);
  let scanned = 0;
  for (const { start, end } of ranges) {
    for (let index = start; index <= end; index++) {
      if (!(await checkpoint(scanned++, signal))) return null;
      const input = entries[index]!.input;
      if (aggregateFilter !== undefined && evaluateAtStage(plan, aggregateFilter, input) !== true) continue;
      const rowCall = mapAggregateCallChildren(aggregateCall, (child) => child.kind === 'star'
        || child.kind === 'call' && child.lambdaParameters !== undefined
        ? child
        : { kind: 'literal', value: evaluateAtStage(plan, child, input) });
      addInput(accumulator, { ...spec, expression: rowCall }, {}, input.evaluationContext);
    }
  }
  return finalizeAccumulator(accumulator);
}

function frameRanges(
  plan: SelectPlan,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peers: readonly PeerGroup[],
  peerAtPosition: readonly PeerGroup[],
  peerIndexAtPosition: readonly number[],
  position: number,
  rangeBounds?: RangeBounds,
): readonly RangeBounds[] {
  const frame = specification.frame;
  let start: number;
  let end: number;
  if (rangeBounds !== undefined) {
    ({ start, end } = rangeBounds);
  } else if (frame === undefined) {
    start = 0;
    end = specification.orderBy.length === 0
      ? entries.length - 1
      : peerAtPosition[position]!.end;
  } else {
    start = frameBoundIndex(plan, frame.start, true, frame.unit, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position);
    end = frameBoundIndex(plan, frame.end, false, frame.unit, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position);
  }
  start = Math.max(0, start);
  end = Math.min(entries.length - 1, end);
  if (start > end) return [];

  // Exclusion splits a frame into at most three contiguous ranges.
  const exclude = frame?.exclude;
  if (exclude === undefined || exclude === 'NO OTHERS') return [{ start, end }];
  const peer = peerAtPosition[position]!;
  const first = exclude === 'CURRENT ROW' ? position : peer.start;
  const last = exclude === 'CURRENT ROW' ? position : peer.end;
  if (last < start || first > end) return [{ start, end }];
  const ranges: RangeBounds[] = [];
  if (start < first) ranges.push({ start, end: first - 1 });
  if (exclude === 'TIES' && start <= position && position <= end) ranges.push({ start: position, end: position });
  if (end > last) ranges.push({ start: last + 1, end });
  return ranges;
}

function frameBoundIndex(
  plan: SelectPlan,
  bound: WindowFrameBound,
  isStart: boolean,
  unit: 'ROWS' | 'RANGE' | 'GROUPS',
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peers: readonly PeerGroup[],
  peerAtPosition: readonly PeerGroup[],
  peerIndexAtPosition: readonly number[],
  position: number,
): number {
  if (bound.kind === 'UNBOUNDED PRECEDING') return 0;
  if (bound.kind === 'UNBOUNDED FOLLOWING') return entries.length - 1;
  if (bound.kind === 'CURRENT ROW') {
    if (unit === 'RANGE' || unit === 'GROUPS') {
      const peer = peerAtPosition[position]!;
      return isStart ? peer.start : peer.end;
    }
    return position;
  }
  const direction = bound.kind === 'PRECEDING' ? -1 : 1;
  const offsetValue = evaluateAtStage(plan, bound.offset, entries[position]!.input);
  if (unit === 'ROWS') return position + direction * nonNegativeInteger(offsetValue, 'ROWS frame');
  if (unit === 'GROUPS') {
    const offset = nonNegativeInteger(offsetValue, 'GROUPS frame');
    const currentGroup = peerIndexAtPosition[position]!;
    const targetGroup = currentGroup + direction * offset;
    if (isStart) return peers[targetGroup]?.start ?? (targetGroup < 0 ? 0 : entries.length);
    return peers[targetGroup]?.end ?? (targetGroup < 0 ? -1 : entries.length - 1);
  }
  throw new Error('RANGE offsets require a range frame cursor');
}

interface RangeBounds {
  readonly start: number;
  readonly end: number;
}

type OffsetBound = Extract<WindowFrameBound, { readonly kind: 'PRECEDING' | 'FOLLOWING' }>;

function createRangeFrameCursor(
  plan: SelectPlan,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peerAtPosition: readonly PeerGroup[],
): ((position: number) => RangeBounds) | undefined {
  const frame = specification.frame;
  if (frame?.unit !== 'RANGE' || entries.length === 0
    || ![frame.start, frame.end].some((bound) => bound.kind === 'PRECEDING' || bound.kind === 'FOLLOWING')) {
    return undefined;
  }
  const descending = specification.orderBy[0]!.direction === 'DESC';
  const last = entries.length - 1;
  // Reuse the previous bounds when seeking the next frame.
  let recent: RangeBounds = { start: 0, end: frame.end.kind === 'UNBOUNDED FOLLOWING' ? last : peerAtPosition[0]!.end };
  const keyAt = (position: number): TrinoValue => {
    const entry = entries[position];
    if (entry === undefined) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Range frame position is outside the partition');
    return entry.orderValues[0] ?? null;
  };
  const seek = (
    position: number,
    target: TrinoValue,
    step: -1 | 1,
    reverse: boolean,
    limit: number,
    stop: (position: number) => boolean,
  ): number => {
    const compare = (index: number): number => {
      const key = keyAt(index);
      if (key === null || target === null) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'A never null argument is null');
      }
      const result = compareValues(key, target);
      return reverse ? -result : result;
    };
    let comparison = compare(position);
    while (comparison < 0) {
      position -= step;
      if (stop(position)) return position;
      comparison = compare(position);
    }
    while (position !== limit && keyAt(position + step) !== null) {
      if (compare(position + step) < 0) break;
      position += step;
    }
    return position;
  };

  return (position) => {
    const current = keyAt(position);
    const peer = peerAtPosition[position]!;
    const target = (bound: WindowFrameBound): TrinoValue => {
      if (bound.kind !== 'PRECEDING' && bound.kind !== 'FOLLOWING') return null;
      const offset = evaluateAtStage(plan, bound.offset, entries[position]!.input);
      validateRangeOffset(offset);
      return current === null ? null : rangeTarget(bound, current, offset, descending);
    };
    const startTarget = target(frame.start);
    const endTarget = target(frame.end);
    let start: number;
    let end: number;
    if (current === null) {
      start = frame.start.kind === 'UNBOUNDED PRECEDING' ? 0 : peer.start;
      end = frame.end.kind === 'UNBOUNDED FOLLOWING' ? last : peer.end;
    } else {
      switch (frame.start.kind) {
        case 'UNBOUNDED PRECEDING': start = 0; break;
        case 'CURRENT ROW': start = peer.start; break;
        case 'PRECEDING':
          start = keyAt(recent.start) === null ? position
            : seek(recent.start, startTarget, -1, descending, 0, () => false);
          break;
        case 'FOLLOWING': {
          let index = recent.start;
          if (index === 0 && keyAt(0) === null) index = position;
          while (keyAt(index) === null) index--;
          start = seek(index, startTarget, -1, descending, 0, (next) => next > last || keyAt(next) === null);
          break;
        }
        default: throw new TrinoSqlError('INVALID_WINDOW_FRAME', 'Invalid RANGE frame start');
      }
      switch (frame.end.kind) {
        case 'UNBOUNDED FOLLOWING': end = last; break;
        case 'CURRENT ROW': end = peer.end; break;
        case 'PRECEDING': {
          let index = recent.end;
          while (keyAt(index) === null) index++;
          end = seek(index, endTarget, 1, !descending, last, (next) => next < 0 || keyAt(next) === null);
          break;
        }
        case 'FOLLOWING': {
          const index = keyAt(recent.end) === null ? position : recent.end;
          end = seek(index, endTarget, 1, !descending, last, () => false);
          break;
        }
        default: throw new TrinoSqlError('INVALID_WINDOW_FRAME', 'Invalid RANGE frame end');
      }
    }
    if (start > end || start > last || end < 0) {
      recent = { start: Math.min(last, start), end: Math.max(0, end) };
      return { start: 0, end: -1 };
    }
    recent = { start, end };
    return recent;
  };
}

function rangeTarget(bound: OffsetBound, current: TrinoValue, offsetValue: TrinoValue, descending: boolean): TrinoValue {
  const offsetSign = (bound.kind === 'PRECEDING' ? -1 : 1) * (descending ? -1 : 1);
  const operandTypes = bound.resolvedRangeOperandTypes;
  const integerType = operandTypes === undefined ? undefined : commonIntegerType(operandTypes);
  return evaluate({
    kind: 'binary',
    operator: offsetSign < 0 ? '-' : '+',
    left: { kind: 'literal', value: current },
    right: { kind: 'literal', value: offsetValue },
    ...(operandTypes === undefined ? {} : { resolvedOperandTypes: operandTypes }),
    ...(integerType === undefined ? {} : { resolvedIntegerType: integerType }),
  }, {});
}

async function peerGroups(
  entries: readonly WindowEntry[],
  orderBy: readonly SortItem[],
  signal: AbortSignal,
): Promise<PeerGroup[]> {
  if (entries.length === 0) return [];
  const groups: PeerGroup[] = [];
  let start = 0;
  for (let index = 1; index <= entries.length; index++) {
    if (!(await checkpoint(index, signal))) return groups;
    if (index === entries.length
      || compareWindowOrder(entries[index - 1]!.orderValues, entries[index]!.orderValues, orderBy) !== 0) {
      groups.push({ start, end: index - 1 });
      start = index;
    }
  }
  return groups;
}

function compareWindowOrder(
  left: readonly TrinoValue[],
  right: readonly TrinoValue[],
  orderBy: readonly SortItem[],
): number {
  for (let index = 0; index < orderBy.length; index++) {
    const item = orderBy[index]!;
    const order = compareSortValues(left[index] ?? null, right[index] ?? null, item);
    if (order !== 0) return order;
  }
  return 0;
}

function evaluateAtStage(plan: SelectPlan, expression: Expression, input: WindowInputRow): TrinoValue {
  return plan.aggregate
    ? evaluateGrouped(replaceGroupingCalls(expression, input.groupingSet), input.rows, input.aggregateValues, input.groupedValues, input.evaluationContext)
    : evaluate(expression, input.rows[0] ?? {}, input.evaluationContext);
}

function replaceGroupingCalls(expression: Expression, groupingSet: readonly Expression[]): Expression {
  if (expression.kind === 'call' && expression.name.toLowerCase() === 'grouping') {
    const included = new Set(groupingSet.map(expressionKey));
    const mask = expression.arguments.reduce((value, argument) =>
      (value << 1n) | (included.has(expressionKey(argument)) ? 0n : 1n), 0n);
    return { kind: 'literal', value: mask };
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return {
        ...expression,
        left: replaceGroupingCalls(expression.left, groupingSet),
        right: replaceGroupingCalls(expression.right, groupingSet),
      };
    case 'between':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        lower: replaceGroupingCalls(expression.lower, groupingSet),
        upper: replaceGroupingCalls(expression.upper, groupingSet),
      };
    case 'in':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        values: expression.values.map((value) => replaceGroupingCalls(value, groupingSet)),
      };
    case 'inSubquery':
      return { ...expression, value: replaceGroupingCalls(expression.value, groupingSet) };
    case 'quantifiedComparison':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        ...(expression.source.kind === 'values' ? {
          source: { kind: 'values', values: expression.source.values.map((value) => replaceGroupingCalls(value, groupingSet)) },
        } : {}),
      };
    case 'like':
      return {
        ...expression,
        value: replaceGroupingCalls(expression.value, groupingSet),
        pattern: replaceGroupingCalls(expression.pattern, groupingSet),
        ...(expression.escape === undefined ? {} : { escape: replaceGroupingCalls(expression.escape, groupingSet) }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : { operand: replaceGroupingCalls(expression.operand, groupingSet) }),
        branches: expression.branches.map((branch) => ({
          condition: replaceGroupingCalls(branch.condition, groupingSet),
          result: replaceGroupingCalls(branch.result, groupingSet),
        })),
        ...(expression.elseExpression === undefined ? {} : { elseExpression: replaceGroupingCalls(expression.elseExpression, groupingSet) }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: replaceGroupingCalls(expression.expression, groupingSet) };
    case 'call':
      return {
        ...mapAggregateCallChildren(expression, (argument) => replaceGroupingCalls(argument, groupingSet)),
        ...(expression.over?.kind !== 'specification' ? {} : {
          over: {
            kind: 'specification',
            specification: mapWindowSpecificationExpressions(
              expression.over.specification,
              (child) => replaceGroupingCalls(child, groupingSet),
            ),
          },
        }),
      };
    default:
      return expression;
  }
}

function mapWindowSpecificationExpressions(
  specification: WindowSpecification,
  map: (expression: Expression) => Expression,
): WindowSpecification {
  return {
    ...specification,
    partitionBy: specification.partitionBy.map(map),
    orderBy: specification.orderBy.map((item) => ({ ...item, expression: map(item.expression) })),
    ...(specification.frame === undefined ? {} : {
      frame: {
        ...specification.frame,
        start: mapWindowFrameBound(specification.frame.start, map),
        end: mapWindowFrameBound(specification.frame.end, map),
      },
    }),
  };
}

function mapWindowFrameBound(
  bound: WindowFrameBound,
  map: (expression: Expression) => Expression,
): WindowFrameBound {
  return bound.kind === 'PRECEDING' || bound.kind === 'FOLLOWING'
    ? { ...bound, offset: map(bound.offset) }
    : bound;
}

function windowValue(values: ReadonlyMap<string, TrinoValue>, key: string, name: string): TrinoValue {
  const value = values.get(key);
  if (value === undefined) throw new Error(`Window result for ${name} is not available`);
  return value;
}

function replaceWindowCalls(expression: Expression, windowValues: ReadonlyMap<string, TrinoValue>): Expression {
  if (expression.kind === 'call' && expression.over !== undefined) {
    return { kind: 'literal', value: windowValue(windowValues, expressionKey(expression), expression.name) };
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return {
        ...expression,
        left: replaceWindowCalls(expression.left, windowValues),
        right: replaceWindowCalls(expression.right, windowValues),
      };
    case 'between':
      return {
        ...expression,
        value: replaceWindowCalls(expression.value, windowValues),
        lower: replaceWindowCalls(expression.lower, windowValues),
        upper: replaceWindowCalls(expression.upper, windowValues),
      };
    case 'in':
      return {
        ...expression,
        value: replaceWindowCalls(expression.value, windowValues),
        values: expression.values.map((value) => replaceWindowCalls(value, windowValues)),
      };
    case 'inSubquery':
      return { ...expression, value: replaceWindowCalls(expression.value, windowValues) };
    case 'quantifiedComparison':
      return {
        ...expression,
        value: replaceWindowCalls(expression.value, windowValues),
        ...(expression.source.kind === 'values' ? {
          source: { kind: 'values', values: expression.source.values.map((value) => replaceWindowCalls(value, windowValues)) },
        } : {}),
      };
    case 'like':
      return {
        ...expression,
        value: replaceWindowCalls(expression.value, windowValues),
        pattern: replaceWindowCalls(expression.pattern, windowValues),
        ...(expression.escape === undefined ? {} : { escape: replaceWindowCalls(expression.escape, windowValues) }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : { operand: replaceWindowCalls(expression.operand, windowValues) }),
        branches: expression.branches.map((branch) => ({
          condition: replaceWindowCalls(branch.condition, windowValues),
          result: replaceWindowCalls(branch.result, windowValues),
        })),
        ...(expression.elseExpression === undefined ? {} : { elseExpression: replaceWindowCalls(expression.elseExpression, windowValues) }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: replaceWindowCalls(expression.expression, windowValues) };
    case 'call':
      return mapAggregateCallChildren(expression, (argument) => replaceWindowCalls(argument, windowValues));
    default:
      return expression;
  }
}

function windowInteger(value: TrinoValue, name: 'lead' | 'lag' | 'ntile' | 'nth_value'): number {
  if (value === null) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Offset must not be null');
  const minimum = name === 'lead' || name === 'lag' ? 0 : 1;
  if (!isWindowInteger(value) || value < minimum) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT',
      name === 'ntile' ? 'Buckets must be greater than 0' : `Offset must be at least ${minimum}`);
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Number(value));
}

function isWindowInteger(value: TrinoValue): value is bigint | number {
  return typeof value === 'bigint' || typeof value === 'number' && Number.isInteger(value);
}

function nonNegativeInteger(value: TrinoValue, description: string): number {
  if (!isWindowInteger(value) || value < 0) {
    throw new TrinoSqlError('INVALID_WINDOW_FRAME', `${description} offset value must not be negative or null`);
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Number(value));
}

function validateRangeOffset(value: TrinoValue): void {
  const valid = typeof value === 'number' ? !Number.isNaN(value) && value >= 0
    : typeof value === 'bigint' ? value >= 0n
      : isDecimalValue(value) ? value.unscaled >= 0n
        : isIntervalValue(value) && value.value >= 0n;
  if (!valid) throw new TrinoSqlError('INVALID_WINDOW_FRAME', 'Window frame offset value must not be negative or null');
}
