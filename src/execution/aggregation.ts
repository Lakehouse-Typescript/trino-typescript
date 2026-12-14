import type { ArrayTrinoType, ArrayValue, DecimalValue, NumberValue, QueryEvaluationContext, Row, RowValue, TrinoType, TrinoValue } from '../types.js';
import { isArrayValue, isDecimalValue, isNumberValue, isRowValue } from '../types.js';
import { compareValues, evaluate } from '../sql/evaluator.js';
import type { AggregateSpec } from './task.js';
import type { SortItem } from '../sql/ast.js';
import { decimalArithmetic, decimalAverage, decimalFromBigInt, decimalRescale, decimalToString } from '../sql/decimal.js';
import { numberArithmetic, numberFromString } from '../sql/number.js';
import { arrayType, rowType, trinoValueKey } from '../sql/complex.js';
import { bitwiseAggregateMode, combineBitwiseAggregate } from '../sql/bitwise.js';

interface ArrayAggregateEntry {
  readonly value: TrinoValue;
  readonly orderValues: readonly TrinoValue[];
}

export type AggregateAccumulator =
  | { readonly kind: 'count'; value: bigint }
  | { readonly kind: 'sum'; value: TrinoValue | null }
  | { readonly kind: 'avg'; sum: TrinoValue | null; count: bigint }
  | { readonly kind: 'value'; value: TrinoValue | null }
  | { readonly kind: 'boolean'; readonly mode: 'AND' | 'OR'; value: boolean | null }
  | { readonly kind: 'bitwise'; readonly mode: 'AND' | 'OR' | 'XOR'; value: bigint | null }
  | { readonly kind: 'array'; readonly type: ArrayTrinoType; readonly orderBy: readonly SortItem[]; values: ArrayAggregateEntry[] }
  | { readonly kind: 'distinct'; readonly inner: AggregateAccumulator; readonly orderBy: readonly SortItem[]; values: Map<string, ArrayAggregateEntry> };

export function createAccumulator(spec: AggregateSpec): AggregateAccumulator {
  if (spec.expression.distinct === true) {
    const { distinct: _distinct, ...expression } = spec.expression;
    return {
      kind: 'distinct',
      inner: createAccumulator({ ...spec, expression }),
      orderBy: spec.expression.aggregateOrderBy ?? [],
      values: new Map(),
    };
  }
  switch (spec.expression.name.toLowerCase()) {
    case 'count':
    case 'count_if':
      return { kind: 'count', value: 0n };
    case 'sum':
      return { kind: 'sum', value: null };
    case 'avg':
      return { kind: 'avg', sum: null, count: 0n };
    case 'min':
    case 'max':
    case 'arbitrary':
    case 'any_value':
      return { kind: 'value', value: null };
    case 'bool_and':
    case 'every':
      return { kind: 'boolean', mode: 'AND', value: null };
    case 'bool_or':
      return { kind: 'boolean', mode: 'OR', value: null };
    case 'bitwise_and_agg':
    case 'bitwise_or_agg':
    case 'bitwise_xor_agg':
      return { kind: 'bitwise', mode: bitwiseAggregateMode(spec.expression.name.toLowerCase()), value: null };
    case 'array_agg':
      if (!spec.resultType.startsWith('array(')) throw new Error('array_agg result type must be ARRAY');
      return {
        kind: 'array',
        type: spec.resultType as ArrayTrinoType,
        orderBy: spec.expression.aggregateOrderBy ?? [],
        values: [],
      };
    default:
      throw new Error(`Aggregate ${spec.expression.name} is not supported`);
  }
}

export function addInput(
  accumulator: AggregateAccumulator,
  spec: AggregateSpec,
  row: Row,
  context?: QueryEvaluationContext,
): void {
  const name = spec.expression.name.toLowerCase();
  if (spec.expression.aggregateFilter !== undefined && evaluate(spec.expression.aggregateFilter, row, context) !== true) return;
  const argument = spec.expression.arguments[0];
  if (accumulator.kind === 'distinct') {
    if (argument === undefined || argument.kind === 'star') {
      throw new Error(`${name} DISTINCT requires one non-* argument`);
    }
    const value = evaluate(argument, row, context);
    const orderValues = (spec.expression.aggregateOrderBy ?? []).map((item) => evaluate(item.expression, row, context));
    const key = trinoValueKey(value);
    if (!accumulator.values.has(key)) {
      const entry = { value, orderValues };
      accumulator.values.set(key, entry);
      addAggregateValue(accumulator.inner, spec, value, orderValues);
    }
    return;
  }
  const value = argument === undefined || argument.kind === 'star' ? undefined : evaluate(argument, row, context);
  const orderValues = name === 'array_agg'
    ? (spec.expression.aggregateOrderBy ?? []).map((item) => evaluate(item.expression, row, context))
    : [];
  addAggregateValue(accumulator, spec, value, orderValues);
}

function addAggregateValue(
  accumulator: AggregateAccumulator,
  spec: AggregateSpec,
  value: TrinoValue | undefined,
  orderValues: readonly TrinoValue[],
): void {
  const name = spec.expression.name.toLowerCase();
  const argument = spec.expression.arguments[0];
  if (name === 'count') {
    if (argument === undefined || argument.kind === 'star' || value !== null) {
      if (accumulator.kind !== 'count') throw new Error('Invalid count accumulator');
      accumulator.value++;
    }
    return;
  }
  if (name === 'count_if') {
    if (value === undefined) throw new Error('count_if requires one argument');
    if (value !== null && typeof value !== 'boolean') throw new Error('count_if requires BOOLEAN values');
    if (value === true) {
      if (accumulator.kind !== 'count') throw new Error('Invalid count_if accumulator');
      accumulator.value++;
    }
    return;
  }
  if (argument === undefined || value === undefined) throw new Error(`${name} requires one argument`);
  if (name === 'bool_and' || name === 'bool_or' || name === 'every') {
    if (value === null) return;
    if (typeof value !== 'boolean') throw new Error(`${name} requires BOOLEAN values`);
    if (accumulator.kind !== 'boolean') throw new Error(`Invalid ${name} accumulator`);
    accumulator.value = accumulator.value === null
      ? value
      : accumulator.mode === 'AND' ? accumulator.value && value : accumulator.value || value;
    return;
  }
  if (name === 'array_agg') {
    if (accumulator.kind !== 'array') throw new Error('Invalid array_agg accumulator');
    accumulator.values.push({ value, orderValues });
    return;
  }
  if (name === 'bitwise_and_agg' || name === 'bitwise_or_agg' || name === 'bitwise_xor_agg') {
    if (value === null) return;
    if (accumulator.kind !== 'bitwise') throw new Error(`Invalid ${name} accumulator`);
    accumulator.value = combineBitwiseAggregate(accumulator.mode, accumulator.value, value);
    return;
  }
  if (value === null) return;
  if (name === 'sum' || name === 'avg') {
    if (!isNumeric(value)) throw new Error(`${name} requires numeric values`);
    if (name === 'sum') {
      if (accumulator.kind !== 'sum') throw new Error('Invalid sum accumulator');
      accumulator.value = addNumber(accumulator.value, value);
    } else {
      if (accumulator.kind !== 'avg') throw new Error('Invalid average accumulator');
      accumulator.sum = addNumber(accumulator.sum, value);
      accumulator.count++;
    }
    return;
  }
  if (accumulator.kind !== 'value') throw new Error(`Invalid ${name} accumulator`);
  if (name === 'arbitrary' || name === 'any_value') {
    if (accumulator.value === null) accumulator.value = value;
    return;
  }
  if (accumulator.value === null) accumulator.value = value;
  else {
    const order = compareValues(value, accumulator.value);
    if ((name === 'min' && order < 0) || (name === 'max' && order > 0)) accumulator.value = value;
  }
}

export function encodeAccumulator(accumulator: AggregateAccumulator): readonly TrinoValue[] {
  switch (accumulator.kind) {
    case 'count':
      return [accumulator.value];
    case 'sum':
      return [accumulator.value];
    case 'avg':
      return [accumulator.sum, accumulator.count];
    case 'value':
      return [accumulator.value];
    case 'boolean':
      return [accumulator.value];
    case 'bitwise':
      return [accumulator.value];
    case 'array':
      return [encodeArrayAggregateEntries(accumulator.values, accumulator.orderBy)];
    case 'distinct':
      return [encodeArrayAggregateEntries([...accumulator.values.values()], accumulator.orderBy)];
  }
}

function encodeArrayAggregateEntries(
  entries: readonly ArrayAggregateEntry[],
  orderBy: readonly SortItem[],
): ArrayValue {
  const entryType = rowType([
    { type: 'unknown' },
    ...orderBy.map(() => ({ type: 'unknown' as TrinoType })),
  ]);
  const values: RowValue[] = entries.map((entry) => ({
    kind: 'row',
    type: entryType,
    values: [entry.value, ...entry.orderValues],
  }));
  return { kind: 'array', type: arrayType(entryType), values };
}

export function mergeAccumulator(
  accumulator: AggregateAccumulator,
  spec: AggregateSpec,
  values: readonly TrinoValue[],
  offset: number,
): number {
  switch (accumulator.kind) {
    case 'count': {
      const value = values[offset] ?? 0n;
      accumulator.value += toBigInt(value);
      return 1;
    }
    case 'sum': {
      const value = values[offset] ?? null;
      if (value !== null) {
        if (!isNumeric(value)) throw new Error('Worker returned a non-numeric sum state');
        accumulator.value = addNumber(accumulator.value, value);
      }
      return 1;
    }
    case 'avg': {
      const sum = values[offset] ?? null;
      const count = values[offset + 1] ?? 0n;
      if (sum !== null) {
        if (!isNumeric(sum)) throw new Error('Worker returned a non-numeric average state');
        accumulator.sum = addNumber(accumulator.sum, sum);
      }
      accumulator.count += toBigInt(count);
      return 2;
    }
    case 'value': {
      const value = values[offset] ?? null;
      if (value !== null) {
        if (accumulator.value === null) accumulator.value = value;
        else if (spec.expression.name.toLowerCase() !== 'arbitrary'
          && spec.expression.name.toLowerCase() !== 'any_value') {
          const order = compareValues(value, accumulator.value);
          const name = spec.expression.name.toLowerCase();
          if ((name === 'min' && order < 0) || (name === 'max' && order > 0)) accumulator.value = value;
        }
      }
      return 1;
    }
    case 'boolean': {
      const value = values[offset] ?? null;
      if (value !== null && typeof value !== 'boolean') throw new Error('Worker returned a non-boolean aggregate state');
      if (value !== null) {
        accumulator.value = accumulator.value === null
          ? value
          : accumulator.mode === 'AND' ? accumulator.value && value : accumulator.value || value;
      }
      return 1;
    }
    case 'bitwise': {
      const value = values[offset] ?? null;
      if (value !== null) accumulator.value = combineBitwiseAggregate(accumulator.mode, accumulator.value, value);
      return 1;
    }
    case 'distinct': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!isArrayValue(state)) throw new Error('Worker returned an invalid distinct aggregate state');
      for (const item of state.values) {
        if (!isRowValue(item) || item.values.length !== accumulator.orderBy.length + 1) {
          throw new Error('Worker returned an invalid distinct aggregate entry');
        }
        const entry = { value: item.values[0] ?? null, orderValues: item.values.slice(1) };
        const key = trinoValueKey(entry.value);
        if (!accumulator.values.has(key)) {
          accumulator.values.set(key, entry);
          addAggregateValue(accumulator.inner, spec, entry.value, entry.orderValues);
        }
      }
      return 1;
    }
    case 'array': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!isArrayValue(state)) throw new Error('Worker returned an invalid array_agg state');
      for (const item of state.values) {
        if (!isRowValue(item) || item.values.length !== accumulator.orderBy.length + 1) {
          throw new Error('Worker returned an invalid ordered array_agg entry');
        }
        accumulator.values.push({ value: item.values[0] ?? null, orderValues: item.values.slice(1) });
      }
      return 1;
    }
  }
}

export function finalizeAccumulator(accumulator: AggregateAccumulator): TrinoValue {
  switch (accumulator.kind) {
    case 'count':
      return accumulator.value;
    case 'sum':
      return accumulator.value;
    case 'avg':
      if (accumulator.count === 0n || accumulator.sum === null) return null;
      if (isDecimalValue(accumulator.sum)) {
        return decimalAverage(accumulator.sum, accumulator.count);
      }
      if (isNumberValue(accumulator.sum)) {
        return numberArithmetic('/', accumulator.sum, numberFromString(accumulator.count.toString()));
      }
      return Number(accumulator.sum) / Number(accumulator.count);
    case 'value':
      return accumulator.value;
    case 'boolean':
      return accumulator.value;
    case 'bitwise':
      return accumulator.value;
    case 'distinct':
      return finalizeAccumulator(accumulator.inner);
    case 'array': {
      if (accumulator.values.length === 0) return null;
      const values = [...accumulator.values];
      if (accumulator.orderBy.length > 0) {
        values.sort((left, right) => compareAggregateOrder(left.orderValues, right.orderValues, accumulator.orderBy));
      }
      return { kind: 'array', type: accumulator.type, values: values.map((entry) => entry.value) } satisfies ArrayValue;
    }
  }
}

function compareAggregateOrder(left: readonly TrinoValue[], right: readonly TrinoValue[], orderBy: readonly SortItem[]): number {
  for (let index = 0; index < orderBy.length; index++) {
    const item = orderBy[index]!;
    const leftValue = left[index] ?? null;
    const rightValue = right[index] ?? null;
    let order: number;
    if (leftValue === null || rightValue === null) {
      if (leftValue === null && rightValue === null) order = 0;
      else order = leftValue === null
        ? (item.nulls === 'FIRST' ? -1 : 1)
        : (item.nulls === 'FIRST' ? 1 : -1);
    } else {
      order = compareValues(leftValue, rightValue);
      if (item.direction === 'DESC') order = -order;
    }
    if (order !== 0) return order;
  }
  return 0;
}

function addNumber(current: TrinoValue | null, value: TrinoValue): TrinoValue {
  if (isNumberValue(value) || isNumberValue(current)) {
    if (current === null) return asNumberValue(value);
    return numberArithmetic('+', asNumberValue(current), asNumberValue(value));
  }
  if (isDecimalValue(value)) {
    if (current === null) return decimalRescale(value, 38, value.scale, 'exact');
    const decimalCurrent = isDecimalValue(current) ? current : typeof current === 'bigint' ? decimalFromBigInt(current) : undefined;
    if (decimalCurrent === undefined) return Number(current) + Number(value.unscaled) / 10 ** value.scale;
    return decimalRescale(decimalArithmetic('+', decimalCurrent, value), 38, value.scale, 'exact');
  }
  if (isDecimalValue(current)) {
    if (typeof value === 'bigint') {
      return decimalRescale(decimalArithmetic('+', current, decimalFromBigInt(value)), 38, current.scale, 'exact');
    }
    return Number(current.unscaled) / 10 ** current.scale + Number(value);
  }
  if (current === null) return value;
  if (typeof current !== 'number' && typeof current !== 'bigint') throw new Error('Aggregate received a non-numeric value');
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Aggregate received a non-numeric value');
  if (typeof current === 'bigint' && typeof value === 'bigint') return current + value;
  return Number(current) + Number(value);
}

function isNumeric(value: TrinoValue): value is number | bigint | DecimalValue | NumberValue {
  return typeof value === 'number' || typeof value === 'bigint' || isDecimalValue(value) || isNumberValue(value);
}

function asNumberValue(value: TrinoValue): NumberValue {
  if (isNumberValue(value)) return value;
  if (isDecimalValue(value)) return numberFromString(decimalToString(value));
  if (typeof value === 'bigint' || typeof value === 'number') return numberFromString(String(value));
  throw new Error('Aggregate received a non-numeric value');
}

function toBigInt(value: TrinoValue): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Worker returned an invalid count state');
}
