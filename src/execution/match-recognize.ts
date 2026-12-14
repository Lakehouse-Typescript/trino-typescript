import type { Expression, RowPattern } from '../sql/ast.js';
import { aggregateCallChildren, mapAggregateCallChildren } from '../sql/ast.js';
import { compareValues, evaluate, expressionType } from '../sql/evaluator.js';
import { trinoValueKey } from '../sql/complex.js';
import type { QueryEvaluationContext, Row, TrinoType, TrinoValue } from '../types.js';
import { addInput, createAccumulator, finalizeAccumulator } from './aggregation.js';
import type { AggregateSpec } from './task.js';
import type { MatchRecognizeSource } from './plan.js';

interface MatchState {
  readonly start: number;
  position: number;
  consumed: number[];
  assignments: Map<string, number[]>;
  classifiers: Map<number, string>;
  excluded: Set<number>;
}

interface MatchContext {
  readonly source: MatchRecognizeSource;
  readonly rows: readonly Row[];
  readonly evaluationContext: QueryEvaluationContext;
  readonly matchNumber: number;
  readonly definitions: ReadonlyMap<string, Expression>;
  readonly subsets: ReadonlyMap<string, readonly string[]>;
  readonly workBudget: { used: number; depth: number };
}

const MAX_MATCH_PATTERN_WORK = 1_000_000;
const MAX_MATCH_PATTERN_DEPTH = 2_048;

export function evaluateMatchRecognize(
  source: MatchRecognizeSource,
  inputRows: readonly Row[],
  evaluationContext: QueryEvaluationContext,
): readonly Row[] {
  const partitions = new Map<string, Row[]>();
  for (const row of inputRows) {
    const key = source.partitionBy.length === 0
      ? ''
      : JSON.stringify(source.partitionBy.map((expression) => trinoValueKey(evaluate(expression, row, evaluationContext))));
    const partition = partitions.get(key) ?? [];
    partition.push(row);
    partitions.set(key, partition);
  }

  const output: Row[] = [];
  for (const partition of partitions.values()) {
    const ordered = partition.map((row, index) => ({ row, index }));
    if (source.orderBy.length > 0) {
      ordered.sort((left, right) => {
        for (const item of source.orderBy) {
          const a = evaluate(item.expression, left.row, evaluationContext);
          const b = evaluate(item.expression, right.row, evaluationContext);
          let order: number;
          if (a === null || b === null) {
            order = a === null && b === null ? 0 : a === null
              ? (item.nulls === 'FIRST' ? -1 : 1)
              : (item.nulls === 'FIRST' ? 1 : -1);
          } else {
            order = compareValues(a, b);
            if (item.direction === 'DESC') order = -order;
          }
          if (order !== 0) return order;
        }
        return left.index - right.index;
      });
    }
    const rows = ordered.map(({ row }) => row);
    const definitions = new Map(source.definitions.map((definition) => [normalize(definition.variable), definition.condition] as const));
    const subsets = new Map(source.subsets.map((subset) => [normalize(subset.name), subset.variables.map(normalize)] as const));
    const workBudget = { used: 0, depth: 0 };
    let matchNumber = 0;
    const coveredRows = new Set<number>();
    let start = 0;
    while (start < rows.length) {
      const initial = createState(start);
      const context: MatchContext = {
        source, rows, evaluationContext, matchNumber: matchNumber + 1, definitions, subsets, workBudget,
      };
      const matcher = matchPattern(source.pattern, initial, context);
      const firstMatch = matcher.next();
      matcher.return(undefined);
      const match = firstMatch.done ? undefined : firstMatch.value;
      if (match === undefined) {
        if (source.rowsPerMatch === 'ALL' && source.emptyRows === 'WITH_UNMATCHED' && !coveredRows.has(start)) {
          output.push(buildUnmatchedRow(source, rows[start]!, evaluationContext));
        }
        if (start >= rows.length) break;
        start++;
        continue;
      }

      matchNumber++;
      const consumed = [...new Set(match.consumed)].sort((a, b) => a - b);
      const visible = consumed.filter((index) => !match.excluded.has(index));
      if (consumed.length === 0) {
        if (source.rowsPerMatch === 'ONE' || source.emptyRows !== 'OMIT') {
          output.push(...buildMatchRows(source, rows, match, visible, matchNumber, context, start));
        }
        if (start >= rows.length) break;
        start++;
        continue;
      }
      consumed.forEach((index) => coveredRows.add(index));
      output.push(...buildMatchRows(source, rows, match, visible, matchNumber, context, start));
      start = nextMatchStart(source, match, start, rows.length);
    }
  }
  return output;
}

function createState(start: number): MatchState {
  return { start, position: start, consumed: [], assignments: new Map(), classifiers: new Map(), excluded: new Set() };
}

function cloneState(state: MatchState, context: MatchContext): MatchState {
  consumeMatchWork(context,
    1 + state.consumed.length + state.assignments.size + state.classifiers.size + state.excluded.size);
  return {
    ...state,
    consumed: [...state.consumed],
    assignments: new Map([...state.assignments].map(([name, indices]) => [name, [...indices]])),
    classifiers: new Map(state.classifiers),
    excluded: new Set(state.excluded),
  };
}

function* matchPattern(pattern: RowPattern, state: MatchState, context: MatchContext): Generator<MatchState> {
  enterMatchDepth(context);
  try {
    consumeMatchWork(context);
    switch (pattern.kind) {
      case 'empty':
        yield state;
        return;
      case 'anchor':
        if (pattern.anchor === 'START' ? state.position === 0 : state.position === context.rows.length) yield state;
        return;
      case 'variable': {
        const row = context.rows[state.position];
        if (row === undefined) return;
        const next = cloneState(state, context);
        const variable = normalize(pattern.name);
        next.consumed.push(state.position);
        next.position++;
        next.classifiers.set(state.position, pattern.name);
        next.assignments.set(variable, [...(next.assignments.get(variable) ?? []), state.position]);
        const definition = context.definitions.get(variable);
        if (definition === undefined
          || evaluatePatternExpression(definition, next, context, state.position, pattern.name) === true) yield next;
        return;
      }
      case 'concat':
        yield* matchSequence(pattern.patterns, 0, state, context);
        return;
      case 'alternation':
        for (const alternative of pattern.alternatives) {
          yield* matchPattern(alternative, cloneState(state, context), context);
        }
        return;
      case 'permute':
        for (const ordering of permutations(pattern.patterns, context)) {
          yield* matchPattern({ kind: 'concat', patterns: ordering }, cloneState(state, context), context);
        }
        return;
      case 'exclude':
        for (const next of matchPattern(pattern.pattern, cloneState(state, context), context)) {
          const excluded = new Set(next.excluded);
          for (let index = state.consumed.length; index < next.consumed.length; index++) {
            excluded.add(next.consumed[index]!);
          }
          yield { ...next, excluded };
        }
        return;
      case 'repeat': {
        const repeat = pattern;
        const max = Math.min(pattern.max ?? context.rows.length - state.position + 1, context.rows.length - state.position + 1);
        function* expand(current: MatchState, count: number): Generator<MatchState> {
          enterMatchDepth(context);
          try {
            consumeMatchWork(context);
            if (repeat.greedy) {
              if (count < max) {
                for (const next of matchPattern(repeat.pattern, cloneState(current, context), context)) {
                  if (next.position > current.position) yield* expand(next, count + 1);
                }
              }
              if (count >= repeat.min) yield current;
            } else {
              if (count >= repeat.min) yield current;
              if (count < max) {
                for (const next of matchPattern(repeat.pattern, cloneState(current, context), context)) {
                  if (next.position > current.position) yield* expand(next, count + 1);
                }
              }
            }
          } finally {
            leaveMatchDepth(context);
          }
        }
        yield* expand(state, 0);
        return;
      }
    }
  } finally {
    leaveMatchDepth(context);
  }
}

function* matchSequence(
  patterns: readonly RowPattern[],
  index: number,
  state: MatchState,
  context: MatchContext,
): Generator<MatchState> {
  enterMatchDepth(context);
  try {
    consumeMatchWork(context);
    if (index >= patterns.length) {
      yield state;
      return;
    }
    const pattern = patterns[index]!;
    for (const next of matchPattern(pattern, state, context)) {
      yield* matchSequence(patterns, index + 1, next, context);
    }
  } finally {
    leaveMatchDepth(context);
  }
}

function* permutations<T>(items: readonly T[], context: MatchContext): Generator<T[]> {
  enterMatchDepth(context);
  try {
    consumeMatchWork(context);
    if (items.length <= 1) {
      yield [...items];
      return;
    }
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      const remaining = [...items.slice(0, index), ...items.slice(index + 1)];
      for (const tail of permutations(remaining, context)) yield [item, ...tail];
    }
  } finally {
    leaveMatchDepth(context);
  }
}

function consumeMatchWork(context: MatchContext, amount = 1): void {
  context.workBudget.used += amount;
  if (context.workBudget.used > MAX_MATCH_PATTERN_WORK) {
    throw new Error(`MATCH_RECOGNIZE pattern exceeded the work limit of ${MAX_MATCH_PATTERN_WORK}`);
  }
}

function enterMatchDepth(context: MatchContext): void {
  context.workBudget.depth++;
  if (context.workBudget.depth > MAX_MATCH_PATTERN_DEPTH) {
    context.workBudget.depth--;
    throw new Error(`MATCH_RECOGNIZE pattern exceeded the nesting limit of ${MAX_MATCH_PATTERN_DEPTH}`);
  }
}

function leaveMatchDepth(context: MatchContext): void {
  context.workBudget.depth--;
}

function evaluatePatternExpression(
  expression: Expression,
  state: MatchState,
  context: MatchContext,
  currentIndex?: number,
  currentVariable?: string,
  forceRow = false,
): TrinoValue {
  if (expression.kind === 'call') {
    const name = expression.name.toLowerCase();
    if (name === 'classifier') {
      const classifier = currentVariable ?? (currentIndex === undefined ? null : state.classifiers.get(currentIndex) ?? null);
      const classifierArgument = expression.arguments[0];
      const requested = classifierArgument?.kind === 'column'
        ? classifierArgument.parts.at(-1)
        : classifierArgument?.kind === 'literal' && typeof classifierArgument.value === 'string'
          ? classifierArgument.value
          : undefined;
      if (requested === undefined || classifier === null) return classifier;
      const subset = context.subsets.get(normalize(requested));
      const allowed = subset ?? [normalize(requested)];
      return allowed.includes(normalize(classifier)) ? classifier : null;
    }
    if (name === 'match_number') return BigInt(context.matchNumber);
    if (['first', 'last', 'prev', 'next'].includes(name)) {
      if (state.consumed.length === 0) return null;
      const argument = expression.arguments[0];
      if (argument === undefined) throw new Error(`${expression.name} requires an argument in MATCH_RECOGNIZE`);
      const variable = expressionPatternVariable(argument, context);
      const offset = expression.arguments[1] === undefined
        ? (name === 'first' || name === 'last' ? 0 : 1)
        : nonNegativeOffset(evaluatePatternExpression(expression.arguments[1]!, state, context, currentIndex, currentVariable));
      if (name === 'prev' || name === 'next') {
        const base = forceRow
          ? currentIndex
          : nestedLogicalNavigationIndex(argument, state, context, currentIndex, currentVariable)
          ?? (variable === undefined ? currentIndex : variableRows(variable, state, context).at(-1));
        if (base === undefined) return null;
        const index = base + (name === 'prev' ? -offset : offset);
        if (context.rows[index] === undefined) return null;
        const valueExpression = argument.kind === 'call'
          && ['first', 'last'].includes(argument.name.toLowerCase())
          ? argument.arguments[0] ?? argument
          : argument;
        return evaluatePatternExpression(valueExpression, state, context, index, state.classifiers.get(index), true);
      }
      const indices = variable === undefined
        ? state.consumed
        : variableRows(variable, state, context);
      const index = name === 'first' ? indices[offset] : indices[indices.length - 1 - offset];
      return index === undefined
        ? null
        : evaluatePatternExpression(argument, state, context, index, state.classifiers.get(index), true);
    }
    if (isAggregateName(name)) return evaluatePatternAggregate(expression, state, context, currentIndex);
  }
  const prepared = rewritePatternCalls(expression, (call) => ({
    kind: 'literal',
    value: evaluatePatternExpression(call, state, context, currentIndex, currentVariable),
  }));
  const withPatternColumns = mapPatternColumns(prepared, (column) => {
    if (state.consumed.length === 0) return { kind: 'literal', value: null };
    if (column.parts.length < 2) return column;
    const variable = normalize(column.parts.at(-2)!);
    const index = forceRow ? currentIndex : variableRows(variable, state, context).at(-1);
    const row = index === undefined ? nullInputRow(context.source) : context.rows[index] ?? nullInputRow(context.source);
    return { kind: 'literal', value: evaluate({ kind: 'column', parts: [column.parts.at(-1)!] }, row, context.evaluationContext) };
  });
  const row = currentIndex === undefined ? nullInputRow(context.source) : context.rows[currentIndex] ?? nullInputRow(context.source);
  return evaluate(withPatternColumns, row, context.evaluationContext);
}

function nestedLogicalNavigationIndex(
  expression: Expression,
  state: MatchState,
  context: MatchContext,
  currentIndex: number | undefined,
  currentVariable: string | undefined,
): number | undefined {
  if (expression.kind !== 'call') return undefined;
  const name = expression.name.toLowerCase();
  if (name !== 'first' && name !== 'last') return undefined;
  const argument = expression.arguments[0];
  if (argument === undefined) return undefined;
  const variable = expressionPatternVariable(argument, context);
  const indices = variable === undefined ? state.consumed : variableRows(variable, state, context);
  const offset = expression.arguments[1] === undefined
    ? 0
    : nonNegativeOffset(evaluatePatternExpression(expression.arguments[1]!, state, context, currentIndex, currentVariable));
  return name === 'first' ? indices[offset] : indices[indices.length - 1 - offset];
}

function expressionPatternVariable(expression: Expression, context: MatchContext): string | undefined {
  const variables = new Set<string>();
  visitExpression(expression, (column) => {
    if (column.parts.length > 1) variables.add(normalize(column.parts.at(-2)!));
  }, (variable) => variables.add(normalize(variable)));
  if (variables.size > 1) throw new Error('MATCH_RECOGNIZE navigation must reference one pattern variable or subset');
  return [...variables][0];
}

function mapPatternColumns(
  expression: Expression,
  mapColumn: (column: Extract<Expression, { readonly kind: 'column' }>) => Expression,
): Expression {
  if (expression.kind === 'call') return mapAggregateCallChildren(expression, (child) => mapPatternColumns(child, mapColumn));
  switch (expression.kind) {
    case 'column': return mapColumn(expression);
    case 'binary':
    case 'isDistinctFrom':
      return { ...expression, left: mapPatternColumns(expression.left, mapColumn), right: mapPatternColumns(expression.right, mapColumn) };
    case 'between':
      return { ...expression, value: mapPatternColumns(expression.value, mapColumn), lower: mapPatternColumns(expression.lower, mapColumn), upper: mapPatternColumns(expression.upper, mapColumn) };
    case 'in':
      return { ...expression, value: mapPatternColumns(expression.value, mapColumn), values: expression.values.map((value) => mapPatternColumns(value, mapColumn)) };
    case 'inSubquery':
      return { ...expression, value: mapPatternColumns(expression.value, mapColumn) };
    case 'quantifiedComparison':
      return { ...expression, value: mapPatternColumns(expression.value, mapColumn), ...(expression.source.kind === 'values' ? { source: { kind: 'values', values: expression.source.values.map((value) => mapPatternColumns(value, mapColumn)) } } : {}) };
    case 'like':
      return { ...expression, value: mapPatternColumns(expression.value, mapColumn), pattern: mapPatternColumns(expression.pattern, mapColumn), ...(expression.escape === undefined ? {} : { escape: mapPatternColumns(expression.escape, mapColumn) }) };
    case 'case':
      return { ...expression, ...(expression.operand === undefined ? {} : { operand: mapPatternColumns(expression.operand, mapColumn) }), branches: expression.branches.map((branch) => ({ condition: mapPatternColumns(branch.condition, mapColumn), result: mapPatternColumns(branch.result, mapColumn) })), ...(expression.elseExpression === undefined ? {} : { elseExpression: mapPatternColumns(expression.elseExpression, mapColumn) }) };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: mapPatternColumns(expression.expression, mapColumn) };
    default:
      return expression;
  }
}

function rewritePatternCalls(expression: Expression, replaceCall: (call: Extract<Expression, { readonly kind: 'call' }>) => Expression): Expression {
  if (expression.kind === 'call') {
    const name = expression.name.toLowerCase();
    if (name === 'classifier' || name === 'match_number' || ['first', 'last', 'prev', 'next'].includes(name) || isAggregateName(name)) {
      return replaceCall(expression);
    }
    return mapAggregateCallChildren(expression, (child) => rewritePatternCalls(child, replaceCall));
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return { ...expression, left: rewritePatternCalls(expression.left, replaceCall), right: rewritePatternCalls(expression.right, replaceCall) };
    case 'between':
      return { ...expression, value: rewritePatternCalls(expression.value, replaceCall), lower: rewritePatternCalls(expression.lower, replaceCall), upper: rewritePatternCalls(expression.upper, replaceCall) };
    case 'in':
      return { ...expression, value: rewritePatternCalls(expression.value, replaceCall), values: expression.values.map((value) => rewritePatternCalls(value, replaceCall)) };
    case 'inSubquery':
      return { ...expression, value: rewritePatternCalls(expression.value, replaceCall) };
    case 'quantifiedComparison':
      return { ...expression, value: rewritePatternCalls(expression.value, replaceCall), ...(expression.source.kind === 'values' ? { source: { kind: 'values', values: expression.source.values.map((value) => rewritePatternCalls(value, replaceCall)) } } : {}) };
    case 'like':
      return { ...expression, value: rewritePatternCalls(expression.value, replaceCall), pattern: rewritePatternCalls(expression.pattern, replaceCall), ...(expression.escape === undefined ? {} : { escape: rewritePatternCalls(expression.escape, replaceCall) }) };
    case 'case':
      return { ...expression, ...(expression.operand === undefined ? {} : { operand: rewritePatternCalls(expression.operand, replaceCall) }), branches: expression.branches.map((branch) => ({ condition: rewritePatternCalls(branch.condition, replaceCall), result: rewritePatternCalls(branch.result, replaceCall) })), ...(expression.elseExpression === undefined ? {} : { elseExpression: rewritePatternCalls(expression.elseExpression, replaceCall) }) };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: rewritePatternCalls(expression.expression, replaceCall) };
    default:
      return expression;
  }
}

function evaluatePatternAggregate(expression: Extract<Expression, { readonly kind: 'call' }>, state: MatchState, context: MatchContext, currentIndex?: number): TrinoValue {
  const variables = new Set<string>();
  for (const child of aggregateCallChildren(expression)) {
    visitExpression(child, (column) => {
      if (column.parts.length > 1) variables.add(normalize(column.parts.at(-2)!));
    }, (variable) => variables.add(normalize(variable)));
  }
  if (expression.arguments[0]?.kind === 'star' && expression.arguments[0].qualifier !== undefined) {
    variables.add(normalize(expression.arguments[0].qualifier));
  }
  if (variables.size > 1) throw new Error('An aggregate in MATCH_RECOGNIZE cannot reference multiple pattern variables');
  const variable = [...variables][0];
  const indices = (variable === undefined
    ? [...state.consumed]
    : variableRows(variable, state, context))
    .filter((index) => currentIndex === undefined || index <= currentIndex);
  const argumentType = expression.arguments[0] === undefined || expression.arguments[0].kind === 'star'
    ? 'unknown'
    : expressionType(expression.arguments[0], context.source.inputColumns);
  const resultType: TrinoType = expression.name.toLowerCase() === 'array_agg' ? `array(${argumentType})` as TrinoType : argumentType;
  const spec: AggregateSpec = { expression, resultType };
  const accumulator = createAccumulator(spec);
  for (const index of indices) {
    const rowExpression = mapAggregateCallChildren(expression, (child) => rewritePatternCalls(child, (call) => ({
      kind: 'literal',
      value: evaluatePatternExpression(call, state, context, index, state.classifiers.get(index), true),
    })));
    addInput(accumulator, { ...spec, expression: rowExpression }, context.rows[index]!, context.evaluationContext);
  }
  return finalizeAccumulator(accumulator);
}

function visitExpression(
  expression: Expression,
  onColumn: (column: Extract<Expression, { readonly kind: 'column' }>) => void,
  onPatternVariable: (variable: string) => void = () => {},
): void {
  if (expression.kind === 'column') {
    onColumn(expression);
    return;
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      visitExpression(expression.left, onColumn, onPatternVariable);
      visitExpression(expression.right, onColumn, onPatternVariable);
      break;
    case 'between':
      visitExpression(expression.value, onColumn, onPatternVariable);
      visitExpression(expression.lower, onColumn, onPatternVariable);
      visitExpression(expression.upper, onColumn, onPatternVariable);
      break;
    case 'in':
      visitExpression(expression.value, onColumn, onPatternVariable);
      expression.values.forEach((value) => visitExpression(value, onColumn, onPatternVariable));
      break;
    case 'inSubquery':
      visitExpression(expression.value, onColumn, onPatternVariable);
      break;
    case 'quantifiedComparison':
      visitExpression(expression.value, onColumn, onPatternVariable);
      if (expression.source.kind === 'values') expression.source.values.forEach((value) => visitExpression(value, onColumn, onPatternVariable));
      break;
    case 'like':
      visitExpression(expression.value, onColumn, onPatternVariable);
      visitExpression(expression.pattern, onColumn, onPatternVariable);
      if (expression.escape !== undefined) visitExpression(expression.escape, onColumn, onPatternVariable);
      break;
    case 'case':
      if (expression.operand !== undefined) visitExpression(expression.operand, onColumn, onPatternVariable);
      expression.branches.forEach((branch) => { visitExpression(branch.condition, onColumn, onPatternVariable); visitExpression(branch.result, onColumn, onPatternVariable); });
      if (expression.elseExpression !== undefined) visitExpression(expression.elseExpression, onColumn, onPatternVariable);
      break;
    case 'unary':
    case 'isNull':
      visitExpression(expression.expression, onColumn, onPatternVariable);
      break;
    case 'call':
      if (expression.name.toLowerCase() === 'classifier') {
        const argument = expression.arguments[0];
        if (argument?.kind === 'column') onPatternVariable(argument.parts.at(-1)!);
        else if (argument?.kind === 'literal' && typeof argument.value === 'string') onPatternVariable(argument.value);
      }
      aggregateCallChildren(expression).forEach((child) => visitExpression(child, onColumn, onPatternVariable));
      break;
    default:
      break;
  }
}

function expressionVariable(expression: Expression): string | undefined {
  if (expression.kind !== 'column' || expression.parts.length < 2) return undefined;
  return normalize(expression.parts.at(-2)!);
}

function variableRows(variable: string, state: MatchState, context: MatchContext): number[] {
  const members = context.subsets.get(normalize(variable)) ?? [normalize(variable)];
  return [...new Set(members.flatMap((member) => state.assignments.get(member) ?? []))].sort((a, b) => a - b);
}

function nonNegativeOffset(value: TrinoValue): number {
  const offset = typeof value === 'bigint' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('MATCH_RECOGNIZE navigation offset must be a non-negative integer');
  return offset;
}

function buildMatchRows(
  source: MatchRecognizeSource,
  rows: readonly Row[],
  match: MatchState,
  visibleIndices: readonly number[],
  matchNumber: number,
  context: MatchContext,
  fallbackIndex: number,
): Row[] {
  if (source.rowsPerMatch === 'ONE') {
    const currentIndex = match.consumed.at(-1) ?? (fallbackIndex < rows.length ? fallbackIndex : undefined);
    return [buildOutputRow(source, rows, match, currentIndex, matchNumber, context, currentIndex, false)];
  }
  if (visibleIndices.length === 0) {
    return [buildOutputRow(source, rows, match, fallbackIndex < rows.length ? fallbackIndex : undefined, matchNumber, context, undefined, false)];
  }
  return visibleIndices.map((index) => buildOutputRow(source, rows, match, index, matchNumber, context, index, false));
}

function buildUnmatchedRow(source: MatchRecognizeSource, row: Row, evaluationContext: QueryEvaluationContext): Row {
  const result: Record<string, TrinoValue> = {};
  source.output.forEach((column, index) => {
    result[source.keys[index]!] = column.kind === 'measure'
      ? null
      : column.kind === 'input'
        ? row[column.inputKey] ?? null
        : evaluate(column.expression, row, evaluationContext);
  });
  return result;
}

function buildOutputRow(
  source: MatchRecognizeSource,
  rows: readonly Row[],
  match: MatchState,
  currentIndex: number | undefined,
  matchNumber: number,
  context: MatchContext,
  measureIndex: number | undefined,
  unmatched: boolean,
): Row {
  const baseRow = currentIndex === undefined ? nullInputRow(source) : rows[currentIndex] ?? nullInputRow(source);
  const result: Record<string, TrinoValue> = {};
  const matchContext = { ...context, matchNumber };
  source.output.forEach((column, index) => {
    let value: TrinoValue;
    if (column.kind === 'expression') value = evaluate(column.expression, baseRow, context.evaluationContext);
    else if (column.kind === 'input') value = baseRow[column.inputKey] ?? null;
    else if (unmatched) value = null;
    else {
      const measure = source.measures[column.measureIndex]!;
      const evaluationIndex = measure.semantics === 'FINAL' ? match.consumed.at(-1) : measureIndex;
      const evaluationState = measure.semantics === 'RUNNING' && evaluationIndex !== undefined
        ? stateThrough(match, evaluationIndex)
        : match;
      value = evaluatePatternExpression(measure.expression, evaluationState, matchContext, evaluationIndex,
        evaluationIndex === undefined ? undefined : match.classifiers.get(evaluationIndex));
    }
    result[source.keys[index]!] = value;
  });
  return result;
}

function stateThrough(state: MatchState, through: number): MatchState {
  return {
    ...state,
    consumed: state.consumed.filter((index) => index <= through),
    assignments: new Map([...state.assignments].map(([name, indices]) => [name, indices.filter((index) => index <= through)])),
    classifiers: new Map([...state.classifiers].filter(([index]) => index <= through)),
    excluded: new Set([...state.excluded].filter((index) => index <= through)),
  };
}

function nextMatchStart(source: MatchRecognizeSource, match: MatchState, start: number, rowCount: number): number {
  if (source.skip.kind === 'NEXT_ROW') return Math.min(start + 1, rowCount);
  if (source.skip.kind === 'VARIABLE') {
    const subsets = new Map(source.subsets.map((subset) => [normalize(subset.name), subset.variables.map(normalize)] as const));
    const members = subsets.get(normalize(source.skip.variable)) ?? [normalize(source.skip.variable)];
    const indices = [...new Set(members.flatMap((member) => match.assignments.get(member) ?? []))].sort((a, b) => a - b);
    if (indices.length === 0 && !subsets.has(normalize(source.skip.variable))) {
      throw new Error(`Pattern variable ${source.skip.variable} is not present in the current match`);
    }
    const index = source.skip.position === 'FIRST' ? indices[0] : indices.at(-1);
    if (index !== undefined && index <= start) {
      throw new Error('AFTER MATCH SKIP cannot target the first row of the current match');
    }
    if (index !== undefined) return index;
    return Math.min(start + 1, rowCount);
  }
  const end = match.consumed.length === 0 ? start + 1 : Math.max(...match.consumed) + 1;
  return Math.min(Math.max(end, start + 1), rowCount);
}

function nullInputRow(source: MatchRecognizeSource): Row {
  return Object.fromEntries(source.inputKeys.map((key) => [key, null]));
}

function isAggregateName(name: string): boolean {
  return new Set([
    'count', 'count_if', 'sum', 'avg', 'min', 'max', 'bool_and', 'bool_or', 'every',
    'arbitrary', 'any_value', 'array_agg', 'bitwise_and_agg', 'bitwise_or_agg', 'bitwise_xor_agg',
  ]).has(name);
}

function normalize(name: string): string {
  return name.toLowerCase();
}
