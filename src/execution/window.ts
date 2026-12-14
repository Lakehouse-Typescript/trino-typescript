import type { Expression, SortItem, WindowFrameBound, WindowFunctionExpression, WindowSpecification } from '../sql/ast.js';
import { mapAggregateCallChildren } from '../sql/ast.js';
import {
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
import { trinoValueKey } from '../sql/complex.js';
import { bitwiseAggregateValues, isBitwiseAggregate } from '../sql/bitwise.js';
import { EXECUTION_CHECKPOINT_INTERVAL, yieldForEvents } from './checkpoint.js';
import { isIntegerType } from '../types.js';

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

  for (const [index, input] of inputs.entries()) {
    if (!(await checkpoint(index, signal))) return;
    const project = (expression: Expression): TrinoValue => {
      const resolved = replaceGroupingCalls(replaceWindowCalls(expression, input.windowValues), input.groupingSet);
      return plan.aggregate
        ? evaluateGrouped(resolved, input.rows, input.aggregateValues, input.groupedValues, input.evaluationContext)
        : evaluate(resolved, input.rows[0] ?? {}, input.evaluationContext);
    };
    yield [
      ...plan.projections.map((projection) => project(projection.expression)),
      ...plan.sortItems.map((item) => project(item.expression)),
    ];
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
      const key = JSON.stringify([setIndex, setValues.map(valueKey)]);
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
    const key = JSON.stringify(partitionValues.map(valueKey));
    const entries = partitions.get(key) ?? [];
    entries.push({
      input,
      sourceIndex,
      orderValues: specification.orderBy.map((item) => evaluateAtStage(plan, item.expression, input)),
    });
    partitions.set(key, entries);
  }

  for (const entries of partitions.values()) {
    if (signal.aborted) return;
    entries.sort((left, right) => {
      const order = compareWindowOrder(left.orderValues, right.orderValues, specification.orderBy);
      return order === 0 ? left.sourceIndex - right.sourceIndex : order;
    });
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
    if (await evaluateCumulativeNavigationWindow(
      plan, expression, specification, entries, peerAtPosition, signal,
    )) {
      if (signal.aborted) return;
      continue;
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
    for (let position = 0; position < entries.length; position++) {
      if (!(await checkpoint(position, signal))) return;
      const value = await evaluateWindowAtPosition(
        plan, expression, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position, signal,
      );
      entries[position]!.input.windowValues.set(expressionKey(expression), value);
    }
  }
}

async function evaluateCumulativeNavigationWindow(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peerAtPosition: readonly PeerGroup[],
  signal: AbortSignal,
): Promise<boolean> {
  const name = expression.name.toLowerCase();
  if (!['first_value', 'last_value', 'nth_value'].includes(name)) return false;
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
  if ((!fullPartition && !cumulativeFrame) || frame?.exclude !== undefined) return false;

  const argument = expression.arguments[0];
  if (argument === undefined) throw new Error(`${name} requires an argument`);
  const values: TrinoValue[] = new Array(entries.length);
  for (let index = 0; index < entries.length; index++) {
    if (!(await checkpoint(index, signal))) return true;
    values[index] = evaluateAtStage(plan, argument, entries[index]!.input);
  }
  const nonNullPositions: number[] = [];
  if (expression.nullTreatment === 'IGNORE') {
    for (let index = 0; index < values.length; index++) {
      if (!(await checkpoint(index, signal))) return true;
      if (values[index] !== null) nonNullPositions.push(index);
    }
  }

  for (let position = 0; position < entries.length; position++) {
    if (!(await checkpoint(position, signal))) return true;
    const end = fullPartition
      ? entries.length - 1
      : frame?.unit === 'ROWS'
        ? position
        : peerAtPosition[position]!.end;
    let target: number;
    if (expression.nullTreatment === 'IGNORE') {
      const available = upperBound(nonNullPositions, end);
      if (name === 'first_value') target = available > 0 ? nonNullPositions[0]! : -1;
      else if (name === 'last_value') target = available > 0 ? nonNullPositions[available - 1]! : -1;
      else {
        const offset = evaluateAtStage(plan, expression.arguments[1]!, entries[position]!.input);
        if (offset === null) {
          entries[position]!.input.windowValues.set(expressionKey(expression), null);
          continue;
        }
        const nth = positiveInteger(offset, 'nth_value');
        target = nth <= available ? nonNullPositions[nth - 1]! : -1;
      }
    } else if (name === 'first_value') target = 0;
    else if (name === 'last_value') target = end;
    else {
      const offset = evaluateAtStage(plan, expression.arguments[1]!, entries[position]!.input);
      if (offset === null) {
        entries[position]!.input.windowValues.set(expressionKey(expression), null);
        continue;
      }
      target = positiveInteger(offset, 'nth_value') - 1;
    }
    const value = target < 0 || target > end ? null : values[target] ?? null;
    entries[position]!.input.windowValues.set(expressionKey(expression), value);
  }
  return true;
}

function upperBound(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle]! <= target) low = middle + 1;
    else high = middle;
  }
  return low;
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
  if (!['count', 'count_if', 'sum', 'avg', 'min', 'max', 'arbitrary', 'any_value',
    'bool_and', 'bool_or', 'every', 'bitwise_and_agg', 'bitwise_or_agg', 'bitwise_xor_agg'].includes(name)
    || expression.aggregateOrderBy !== undefined) return false;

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
    resultType: expressionType(expression, plan.inputColumns),
  };
  const accumulator = createAccumulator(spec);
  const addEntry = (index: number): void => {
    const input = entries[index]!.input;
    const literalize = (child: Expression): Expression => child.kind === 'star'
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
    if (start > end) throw new Error('A window frame start cannot follow its end');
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
    entries[position]!.input.windowValues.set(expressionKey(expression), value);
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
    const buckets = positiveInteger(evaluateAtStage(plan, expression.arguments[0]!, entries[position]!.input), 'ntile');
    const quotient = Math.floor(entries.length / buckets);
    const remainder = entries.length % buckets;
    if (quotient === 0) return BigInt(position + 1);
    const largerBucketWidth = quotient + 1;
    if (position < largerBucketWidth * remainder) return BigInt(Math.floor(position / largerBucketWidth) + 1);
    return BigInt(remainder + Math.floor((position - largerBucketWidth * remainder) / quotient) + 1);
  }
  if (name === 'lead' || name === 'lag') {
    return evaluateLeadLag(plan, expression, entries, position, name === 'lead' ? 1 : -1, signal);
  }

  const frame = await frameRows(plan, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position, signal);
  if (signal.aborted) return null;
  const argument = expression.arguments[0];
  if (name === 'first_value' || name === 'last_value' || name === 'nth_value') {
    const values = frame
      .map((index) => evaluateAtStage(plan, argument!, entries[index]!.input))
      .filter((value) => expression.nullTreatment !== 'IGNORE' || value !== null);
    const nthOffset = name === 'nth_value'
      ? evaluateAtStage(plan, expression.arguments[1]!, entries[position]!.input)
      : undefined;
    if (nthOffset === null) return null;
    const offset = name === 'first_value'
      ? 1
      : name === 'last_value'
        ? values.length
        : positiveInteger(nthOffset!, 'nth_value');
    return values[offset - 1] ?? null;
  }
  return evaluateAggregateWindow(plan, expression, frame, entries, signal);
}

async function evaluateLeadLag(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  entries: readonly WindowEntry[],
  position: number,
  direction: 1 | -1,
  signal: AbortSignal,
): Promise<TrinoValue> {
  const argument = expression.arguments[0]!;
  const offset = expression.arguments[1] === undefined
    ? 1
    : nonNegativeInteger(evaluateAtStage(plan, expression.arguments[1], entries[position]!.input), expression.name);
  const ignoreNulls = expression.nullTreatment === 'IGNORE';
  let target = position + direction * offset;
  if (!ignoreNulls) {
    if (target < 0 || target >= entries.length) return defaultWindowValue(plan, expression, entries[position]!.input);
    return evaluateAtStage(plan, argument, entries[target]!.input);
  }
  let remaining = offset;
  if (remaining === 0) {
    let scanned = 0;
    while (target >= 0 && target < entries.length) {
      if (!(await checkpoint(scanned++, signal))) return null;
      const value = evaluateAtStage(plan, argument, entries[target]!.input);
      if (value !== null) return value;
      target += direction;
    }
    return defaultWindowValue(plan, expression, entries[position]!.input);
  }
  let scanned = 0;
  while (target >= 0 && target < entries.length) {
    if (!(await checkpoint(scanned++, signal))) return null;
    const value = evaluateAtStage(plan, argument, entries[target]!.input);
    if (value !== null && --remaining === 0) return value;
    target += direction;
  }
  return defaultWindowValue(plan, expression, entries[position]!.input);
}

function defaultWindowValue(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  input: WindowInputRow,
): TrinoValue {
  const fallback = expression.arguments[2];
  return fallback === undefined ? null : evaluateAtStage(plan, fallback, input);
}

async function evaluateAggregateWindow(
  plan: SelectPlan,
  expression: WindowFunctionExpression,
  frame: readonly number[],
  entries: readonly WindowEntry[],
  signal: AbortSignal,
): Promise<TrinoValue> {
  const name = expression.name.toLowerCase();
  const argument = expression.arguments[0];
  const selected: number[] = [];
  for (let offset = 0; offset < frame.length; offset++) {
    if (!(await checkpoint(offset, signal))) return null;
    const index = frame[offset]!;
    if (expression.aggregateFilter === undefined
      || evaluateAtStage(plan, expression.aggregateFilter, entries[index]!.input) === true) selected.push(index);
  }
  if (name === 'count') {
    if (argument === undefined || argument.kind === 'star') return BigInt(selected.length);
    if (expression.distinct === true) {
      const values = new Set<string>();
      for (const [offset, index] of selected.entries()) {
        if (!(await checkpoint(offset, signal))) return null;
        const value = evaluateAtStage(plan, argument, entries[index]!.input);
        if (value !== null) values.add(trinoValueKey(value));
      }
      return BigInt(values.size);
    }
    let count = 0;
    for (const [offset, index] of selected.entries()) {
      if (!(await checkpoint(offset, signal))) return null;
      if (evaluateAtStage(plan, argument, entries[index]!.input) !== null) count++;
    }
    return BigInt(count);
  }
  if (name === 'count_if') {
    if (argument === undefined) throw new Error('count_if requires one argument');
    if (expression.distinct === true) {
      for (const [offset, index] of selected.entries()) {
        if (!(await checkpoint(offset, signal))) return null;
        if (evaluateAtStage(plan, argument, entries[index]!.input) === true) return 1n;
      }
      return 0n;
    }
    let count = 0;
    for (const [offset, index] of selected.entries()) {
      if (!(await checkpoint(offset, signal))) return null;
      const value = evaluateAtStage(plan, argument, entries[index]!.input);
      if (value !== null && typeof value !== 'boolean') throw new Error('count_if requires BOOLEAN values');
      if (value === true) count++;
    }
    return BigInt(count);
  }
  if (argument === undefined) throw new Error(`${name} requires an argument`);
  if (name === 'array_agg') {
    const seen = new Set<string>();
    const entriesWithOrder: { readonly value: TrinoValue; readonly orderValues: readonly TrinoValue[] }[] = [];
    for (const [offset, index] of selected.entries()) {
      if (!(await checkpoint(offset, signal))) return null;
      const value = evaluateAtStage(plan, argument, entries[index]!.input);
      if (expression.distinct === true) {
        const key = trinoValueKey(value);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      entriesWithOrder.push({
        value,
        orderValues: (expression.aggregateOrderBy ?? []).map((item) =>
          evaluateAtStage(plan, item.expression, entries[index]!.input)),
      });
    }
    if (entriesWithOrder.length === 0) return null;
    if (expression.aggregateOrderBy !== undefined) {
      entriesWithOrder.sort((left, right) =>
        compareWindowOrder(left.orderValues, right.orderValues, expression.aggregateOrderBy ?? []));
    }
    const resultType = expressionType(expression, plan.inputColumns);
    if (!resultType.startsWith('array(')) throw new Error('array_agg result type must be ARRAY');
    return { kind: 'array', type: resultType as `array(${string})`, values: entriesWithOrder.map((entry) => entry.value) };
  }
  const evaluatedValues: TrinoValue[] = [];
  for (const [offset, index] of selected.entries()) {
    if (!(await checkpoint(offset, signal))) return null;
    evaluatedValues.push(evaluateAtStage(plan, argument, entries[index]!.input));
  }
  let distinctValues = evaluatedValues;
  if (expression.distinct === true) {
    const uniqueValues = new Map<string, TrinoValue>();
    for (const [offset, value] of evaluatedValues.entries()) {
      if (!(await checkpoint(offset, signal))) return null;
      uniqueValues.set(trinoValueKey(value), value);
    }
    distinctValues = [...uniqueValues.values()];
  }
  const values: TrinoValue[] = [];
  for (const [offset, value] of distinctValues.entries()) {
    if (!(await checkpoint(offset, signal))) return null;
    if (value !== null) values.push(value);
  }
  if (isBitwiseAggregate(name)) return bitwiseAggregateValues(name, values);
  if (name === 'bool_and' || name === 'bool_or' || name === 'every') {
    let result = name !== 'bool_or';
    for (const [offset, value] of values.entries()) {
      if (!(await checkpoint(offset, signal))) return null;
      if (typeof value !== 'boolean') throw new Error(`${name} requires BOOLEAN values`);
      result = name === 'bool_or' ? result || value : result && value;
    }
    if (values.length === 0) return null;
    return result;
  }
  if (name === 'arbitrary' || name === 'any_value') return values[0] ?? null;
  if (values.length === 0) return null;
  if (name === 'sum' || name === 'avg') {
    let total: number | bigint | null = null;
    for (const [offset, value] of values.entries()) {
      if (!(await checkpoint(offset, signal))) return null;
      if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error(`${name} requires numeric values`);
      total = total === null ? value : addNumeric(total, value);
    }
    return name === 'avg' ? Number(total) / values.length : total;
  }
  let result: TrinoValue = values[0]!;
  for (const [offset, value] of values.slice(1).entries()) {
    if (!(await checkpoint(offset, signal))) return null;
    const order = compareValues(value, result);
    if ((name === 'min' && order < 0) || (name === 'max' && order > 0)) result = value;
  }
  return result;
}

async function frameRows(
  plan: SelectPlan,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peers: readonly PeerGroup[],
  peerAtPosition: readonly PeerGroup[],
  peerIndexAtPosition: readonly number[],
  position: number,
  signal: AbortSignal,
): Promise<readonly number[]> {
  const frame = specification.frame;
  let start: number;
  let end: number;
  if (frame === undefined) {
    start = 0;
    end = specification.orderBy.length === 0
      ? entries.length - 1
      : peerAtPosition[position]!.end;
  } else {
    start = frameBoundIndex(plan, frame.start, true, frame.unit, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position);
    end = frameBoundIndex(plan, frame.end, false, frame.unit, specification, entries, peers, peerAtPosition, peerIndexAtPosition, position);
  }
  if (start > end) throw new Error('A window frame start cannot follow its end');
  const peer = peerAtPosition[position]!;
  const result: number[] = [];
  let scanned = 0;
  for (let index = Math.max(0, start); index <= Math.min(entries.length - 1, end); index++) {
    if (!(await checkpoint(scanned++, signal))) return result;
    if (frame?.exclude === 'CURRENT ROW' && index === position) continue;
    if (frame?.exclude === 'GROUP' && index >= peer.start && index <= peer.end) continue;
    if (frame?.exclude === 'TIES' && index !== position && index >= peer.start && index <= peer.end) continue;
    result.push(index);
  }
  return result;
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
  nonNegativeNumber(offsetValue, 'RANGE frame');
  return rangeBoundIndex(bound.kind, offsetValue, isStart, specification, entries, peerAtPosition, position);
}

function rangeBoundIndex(
  boundKind: 'PRECEDING' | 'FOLLOWING',
  offsetValue: TrinoValue,
  isStart: boolean,
  specification: WindowSpecification,
  entries: readonly WindowEntry[],
  peerAtPosition: readonly PeerGroup[],
  position: number,
): number {
  const item = specification.orderBy[0];
  if (item === undefined || specification.orderBy.length !== 1) {
    throw new Error('RANGE frame offsets require exactly one ORDER BY expression');
  }
  const current = entries[position]!.orderValues[0] ?? null;
  if (current === null) {
    const peer = peerAtPosition[position]!;
    return isStart ? peer.start : peer.end;
  }
  if ((typeof current !== 'number' && typeof current !== 'bigint')
    || (typeof offsetValue !== 'number' && typeof offsetValue !== 'bigint')) {
    throw new Error('RANGE frame offsets require numeric ORDER BY values and offsets');
  }
  const preceding = boundKind === 'PRECEDING';
  const directionSign = item.direction === 'DESC' ? -1 : 1;
  const offsetSign = (preceding ? -1 : 1) * directionSign;
  const target = addNumeric(current, multiplyNumeric(offsetValue, offsetSign));
  if (isStart) {
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (compareSortValue(entries[middle]!.orderValues[0] ?? null, target, item) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (compareSortValue(entries[middle]!.orderValues[0] ?? null, target, item) <= 0) low = middle + 1;
    else high = middle;
  }
  return low - 1;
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
    const order = compareSortValue(left[index] ?? null, right[index] ?? null, item);
    if (order !== 0) return order;
  }
  return 0;
}

function compareSortValue(left: TrinoValue, right: TrinoValue, item: SortItem): number {
  if (left === null || right === null) {
    if (left === null && right === null) return 0;
    return left === null ? (item.nulls === 'FIRST' ? -1 : 1) : (item.nulls === 'FIRST' ? 1 : -1);
  }
  const order = compareValues(left, right);
  return item.direction === 'DESC' ? -order : order;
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

function replaceWindowCalls(expression: Expression, windowValues: ReadonlyMap<string, TrinoValue>): Expression {
  if (expression.kind === 'call' && expression.over !== undefined) {
    const value = windowValues.get(expressionKey(expression));
    if (value === undefined && !windowValues.has(expressionKey(expression))) {
      throw new Error(`Window result for ${expression.name} is not available`);
    }
    return { kind: 'literal', value: value ?? null };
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

function positiveInteger(value: TrinoValue, functionName: string): number {
  const integer = nonNegativeInteger(value, functionName);
  if (integer === 0) throw new Error(`${functionName} requires a positive integer`);
  return integer;
}

function nonNegativeInteger(value: TrinoValue, description: string): number {
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error(`${description} requires an integer offset`);
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${description} requires a non-negative integer offset`);
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) {
    throw new Error(`${description} requires a non-negative integer offset`);
  }
  if (number > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  return number;
}

function nonNegativeNumber(value: TrinoValue, description: string): number | bigint {
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error(`${description} requires a numeric offset`);
  if (value < 0 || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new Error(`${description} requires a finite non-negative offset`);
  }
  return value;
}

function addNumeric(left: number | bigint, right: number | bigint): number | bigint {
  if (typeof left === 'bigint' && typeof right === 'bigint') return left + right;
  if (typeof left === 'bigint' && typeof right === 'number' && Number.isSafeInteger(right)) {
    return left + BigInt(right);
  }
  if (typeof right === 'bigint' && typeof left === 'number' && Number.isSafeInteger(left)) {
    return BigInt(left) + right;
  }
  return Number(left) + Number(right);
}

function multiplyNumeric(value: number | bigint, factor: number): number | bigint {
  if (typeof value === 'bigint') return value * BigInt(factor);
  return value * factor;
}

function valueKey(value: TrinoValue): readonly [string, string] {
  return ['value', trinoValueKey(value)];
}
