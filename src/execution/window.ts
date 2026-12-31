import type { Expression, SortItem, WindowFrame, WindowFrameBound, WindowFunctionExpression, WindowSpecification } from '../sql/ast.js';
import { mapAggregateCallChildren } from '../sql/ast.js';
import {
  compareSortValues,
  compareValues,
  evaluate,
  evaluateGrouped,
  expressionKey,
  expressionType,
} from '../sql/evaluator.js';
import type { DecimalTypeParameters, QueryEvaluationContext, Row, TrinoValue } from '../types.js';
import { addInput, createAccumulator, decimalAggregateInput, finalizeAccumulator } from './aggregation.js';
import type { SelectPlan } from './plan.js';
import type { AggregateSpec } from './task.js';
import { trinoGroupingValueKey } from '../sql/complex.js';
import { isAggregateFunction } from '../sql/aggregates.js';
import { shouldYieldForEvents, yieldForEvents } from './checkpoint.js';
import { commonIntegerType, decimalTypeParameters, isDecimalValue, isIntegerType, isIntervalValue } from '../types.js';
import { TrinoSqlError } from '../sql/errors.js';

async function checkpoint(index: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (shouldYieldForEvents(index)) { return yieldForEvents(signal); }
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
  // Ordinary rows have no grouping state. Only the window results vary per row.
  const emptyValues: ReadonlyMap<string, TrinoValue> = new Map();
  const groupingSet: readonly Expression[] = [];
  let index = 0;
  for await (const row of sourceRows) {
    if (!(await checkpoint(index++, signal))) return rows;
    if (plan.filter !== undefined && evaluate(plan.filter, row, evaluationContext) !== true) continue;
    rows.push({
      rows: [row],
      aggregateValues: emptyValues,
      groupedValues: emptyValues,
      groupingSet,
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
  for (const [sourceIndex, input] of inputs.entries()) {
    if (!(await checkpoint(sourceIndex, signal))) { return; }
    const key = specification.partitionBy.length === 0 ? '' : JSON.stringify(specification.partitionBy.map(
      (part) => trinoGroupingValueKey(evaluateAtStage(plan, part, input), sourceIndex),
    ));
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
  const aggregate = indexedAggregateSpec(expression, specification.frame);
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
    const peers = await peerGroups(entries, specification, signal);
    if (signal.aborted) return;
    const peerRows = peers.length === 0 ? 0 : entries.length;
    const peerAtPosition: PeerGroup[] = new Array(peerRows);
    const peerIndexAtPosition: number[] = new Array(peerRows);
    let work = 0;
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
    const rangeFrame = createRangeFrameCursor(plan, specification, entries, peerAtPosition);
    const rangesAt: FrameLookup = (position) => frameRanges(
      plan, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position, rangeFrame?.(position),
    );
    const aggregateAt = aggregate === undefined ? undefined : await indexWindowAggregate(plan, aggregate, entries, rangesAt, signal);
    const navigationIndex = navigation ? await indexNavigationValues(plan, expression, entries, signal) : undefined;
    for (let position = 0; position < entries.length; position++) {
      if (signal.aborted || (shouldYieldForEvents(position) && !(await yieldForEvents(signal)))) {
        return;
      }
      const value = aggregateAt !== undefined ? aggregateAt(position) : await evaluateWindowAtPosition(
        plan, expression, entries, peerAtPosition, peerIndexAtPosition, position, signal, navigationIndex, rangesAt,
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

type FrameLookup = (position: number) => readonly RangeBounds[];

interface IndexedAggregateSpec {
  readonly name: 'count' | 'count_if' | 'sum' | 'avg';
  readonly argument: Expression | undefined;
  readonly decimal: DecimalTypeParameters | undefined;
  readonly frame: WindowFrame;
}

function indexedAggregateSpec(expression: WindowFunctionExpression, frame: WindowFrame | undefined): IndexedAggregateSpec | undefined {
  if (frame === undefined || expression.distinct || expression.aggregateOrderBy !== undefined || expression.aggregateFilter !== undefined) {
    return undefined;
  }
  const name = expression.name.toLowerCase();
  const argument = expression.arguments[0];
  if (name !== 'count' && (argument === undefined || argument.kind === 'star')) {
    return undefined;
  }
  if (name === 'count' || name === 'count_if') {
    return { name, argument, frame, decimal: undefined };
  }
  if (name !== 'sum' && name !== 'avg') {
    return undefined;
  }
  // Subtract only exact totals. Floating-point prefixes could lose a small frame entirely.
  const decimal = decimalTypeParameters(expression.resolvedResultType ?? 'unknown');
  if (decimal === undefined && !isIntegerType(expression.resolvedInputType ?? 'unknown')) {
    return undefined;
  }
  return { name, argument, frame, decimal };
}

function maySkipInputs(argument: Expression, frame: WindowFrame): boolean {
  // An expression can fail even on rows excluded by every frame. TIME
  // arithmetic can also wrap past the current row and leave an empty frame.
  return argument.kind !== 'column' && argument.kind !== 'literal'
    && (frame.start.kind === 'FOLLOWING' || frame.end.kind === 'PRECEDING'
      || frame.exclude === 'CURRENT ROW' || frame.exclude === 'GROUP'
      || wrapsAtMidnight(frame.start) || wrapsAtMidnight(frame.end));
}

async function frameCoverage(size: number, rangesAt: FrameLookup, signal: AbortSignal) {
  // Compute the union without scanning frame contents. Save the ranges so that
  // per-row offsets are evaluated once, even when they are non-deterministic.
  const ranges = new Array<readonly RangeBounds[]>(size);
  const changes = new Int32Array(size + 1);
  for (let i = 0; i < size; i++) {
    if (!(await checkpoint(i, signal))) {
      return undefined;
    }
    const frame = rangesAt(i);
    ranges[i] = frame;
    for (const { start, end } of frame) {
      changes[start]!++;
      changes[end + 1]!--;
    }
  }
  return { ranges, changes };
}

function integerWindowInput(value: TrinoValue): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Expected a safe integer for window aggregation');
}

async function indexWindowAggregate(
  plan: SelectPlan,
  { name, argument, decimal, frame }: IndexedAggregateSpec,
  entries: readonly WindowEntry[],
  rangesAt: FrameLookup,
  signal: AbortSignal,
): Promise<((position: number) => TrinoValue) | undefined> {
  if (argument === undefined || argument.kind === 'star') {
    return position => BigInt(rangesAt(position).reduce((count, { start, end }) => count + end - start + 1, 0));
  }
  const needsSum = name === 'sum' || name === 'avg';
  const coverage = maySkipInputs(argument, frame) ? await frameCoverage(entries.length, rangesAt, signal) : undefined;
  // Slot i covers [0, i). Even with exclusions a frame needs at most three differences.
  const counts = new Uint32Array(entries.length + 1);
  const sums = needsSum ? new Array<bigint>(entries.length + 1) : undefined;
  let active = 0;
  let sum = 0n;
  if (sums !== undefined) {
    sums[0] = sum;
  }
  for (let i = 0; i < entries.length; i++) {
    if (signal.aborted || (shouldYieldForEvents(i) && !(await yieldForEvents(signal)))) {
      return undefined;
    }
    active += coverage?.changes[i] ?? 0;
    const value = coverage !== undefined && active === 0 ? null : evaluateAtStage(plan, argument, entries[i]!.input);
    if (name === 'count_if' && value !== null && typeof value !== 'boolean') {
      throw new Error('count_if requires BOOLEAN values');
    }
    const included = name === 'count_if' ? value === true : value !== null;
    counts[i + 1] = counts[i]! + Number(included);
    if (sums !== undefined) {
      if (value !== null) {
        sum += decimal === undefined ? integerWindowInput(value) : decimalAggregateInput(value, decimal, name);
      }
      sums[i + 1] = sum;
    }
  }

  return (position) => {
    let count = 0;
    let unscaled = 0n;
    for (const { start, end } of coverage?.ranges[position] ?? rangesAt(position)) {
      count += counts[end + 1]! - counts[start]!;
      if (sums !== undefined) {
        unscaled += sums[end + 1]! - sums[start]!;
      }
    }
    if (name !== 'sum' && name !== 'avg') {
      return BigInt(count);
    }
    if (count === 0) {
      return null;
    }
    if (decimal !== undefined) {
      return finalizeAccumulator({ kind: 'decimal', operation: name, ...decimal, unscaled, count: BigInt(count) });
    }
    return name === 'avg' ? Number(unscaled) / count : unscaled;
  };
}

async function evaluateWindowAtPosition(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  entries: readonly WindowEntry[],
  peerAtPosition: readonly PeerGroup[],
  peerIndexAtPosition: readonly number[],
  position: number,
  signal: AbortSignal,
  navigation: NavigationIndex | undefined,
  rangesAt: FrameLookup,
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

  const ranges = rangesAt(position);
  if (navigation === undefined) {
    return evaluateAggregateWindow(plan, expression, ranges, entries, signal);
  }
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
    start = frameBoundIndex(plan, frame.start, true, frame.unit, entries, peers, peerAtPosition, peerIndexAtPosition, position);
    end = frameBoundIndex(plan, frame.end, false, frame.unit, entries, peers, peerAtPosition, peerIndexAtPosition, position);
  }
  start = Math.max(0, start);
  end = Math.min(entries.length - 1, end);
  if (start > end) return [];

  // Exclusion splits a frame into at most three contiguous ranges.
  const exclude = frame?.exclude;
  if (exclude === undefined || exclude === 'NO OTHERS') return [{ start, end }];
  const first = exclude === 'CURRENT ROW' ? position : peerAtPosition[position]!.start;
  const last = exclude === 'CURRENT ROW' ? position : peerAtPosition[position]!.end;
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

function wrapsAtMidnight(bound: WindowFrameBound): boolean {
  return (bound.kind === 'PRECEDING' || bound.kind === 'FOLLOWING')
    && bound.resolvedRangeOperandTypes?.[0].startsWith('time(') === true;
}

// For a start bound, seek the first key >= the target in sort order.
// For an end bound, compare is reversed and we need the last matching key.
function bisectRangeBound(
  low: number,
  high: number,
  step: -1 | 1,
  compare: (index: number) => number,
): number {
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const matches = compare(mid) >= 0;
    if (step === 1 ? matches : !matches) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return step === 1 ? low - 1 : low;
}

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
  const firstKey = keyAt(0) === null ? peerAtPosition[0]!.end + 1 : 0;
  const afterLastKey = keyAt(last) === null ? peerAtPosition[last]!.start : entries.length;
  // NaN ordering depends on NULLS FIRST/LAST and can differ from compareValues.
  const ordered = firstKey < afterLastKey && !Number.isNaN(keyAt(firstKey)) && !Number.isNaN(keyAt(afterLastKey - 1));
  // A TIME offset can wrap to the other side of midnight. In that case even
  // a PRECEDING start or a FOLLOWING end can lie beyond every non-null key.
  const startCanLeave = frame.start.kind === 'FOLLOWING' || wrapsAtMidnight(frame.start);
  const endCanLeave = frame.end.kind === 'PRECEDING' || wrapsAtMidnight(frame.end);
  const seek = (
    hint: number,
    target: TrinoValue,
    step: -1 | 1,
    canLeave: boolean,
  ): number => {
    const reverse = step === -1 ? descending : !descending;
    const limit = step === -1 ? firstKey : afterLastKey - 1;
    const compare = (index: number): number => {
      const key = keyAt(index);
      if (key === null || target === null) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'A never null argument is null');
      }
      const result = compareValues(key, target);
      return reverse ? -result : result;
    };
    // Consecutive frames usually move by one key. Variable offsets can jump
    // across the partition on every row, so bound the walk before bisecting.
    const canBisect = ordered && !Number.isNaN(target);
    let position = Math.max(firstKey, Math.min(hint, afterLastKey - 1));
    let comparison = compare(position);
    for (let moves = 0; ; moves++) {
      if (canBisect && moves === 4) {
        return bisectRangeBound(firstKey, afterLastKey, step, compare);
      }
      if (comparison < 0) {
        position -= step;
        if (canLeave && (position < firstKey || position >= afterLastKey)) {
          return position;
        }
        comparison = compare(position);
      } else {
        if (position === limit || compare(position + step) < 0) {
          return position;
        }
        position += step;
      }
    }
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
    let start = peer.start;
    let end = peer.end;
    if (frame.start.kind === 'UNBOUNDED PRECEDING') {
      start = 0;
    } else if (startTarget !== null) {
      start = seek(recent.start, startTarget, -1, startCanLeave);
    }
    if (frame.end.kind === 'UNBOUNDED FOLLOWING') {
      end = last;
    } else if (endTarget !== null) {
      end = seek(recent.end, endTarget, 1, endCanLeave);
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
  { frame, orderBy }: WindowSpecification,
  signal: AbortSignal,
): Promise<PeerGroup[]> {
  // ROWS uses physical positions unless an exclusion refers to the current peer group.
  if (frame?.unit === 'ROWS' && frame.exclude !== 'GROUP' && frame.exclude !== 'TIES') {
    return [];
  }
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
