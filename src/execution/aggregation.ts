import type { ArrayTrinoType, ArrayValue, DecimalTypeParameters, DecimalValue, NumberValue, QueryEvaluationContext, Row, RowValue, TrinoType, TrinoValue } from '../types.js';
import { decimalTypeParameters, inferType, isArrayValue, isCharValue, isCharacterType, isDecimalValue, isIntegerType, isNumberValue, isRowValue, quantileDigestValueType } from '../types.js';
import { compareSortValues, compareValues, evaluate, evaluateSqlLambda } from '../sql/evaluator.js';
import type { AggregateSpec } from './task.js';
import type { ListaggOptions, SortItem } from '../sql/ast.js';
import { createDecimalValue, decimalAverage, decimalFromBigInt, decimalRescale, decimalToString, MAX_DECIMAL_PRECISION } from '../sql/decimal.js';
import { numberArithmetic, numberFromString, numberToDouble } from '../sql/number.js';
import { arrayType, coerceNestedValue, rowType, trinoGroupingValueKey } from '../sql/complex.js';
import { bitwiseAggregateMode, combineBitwiseAggregate } from '../sql/bitwise.js';
import { HyperLogLog } from './hyperloglog.js';
import { TDigest } from './tdigest.js';
import { QuantileDigest, quantileToLong } from './quantile-digest.js';
import { SetDigest } from './set-digest.js';
import { ByAccumulator, MapAccumulator } from './keyed-aggregations.js';
import { StatisticsAccumulator, statisticNumber } from './statistics-aggregations.js';
import { isPairedStatistic, isSingleStatistic } from '../sql/aggregates.js';
import { PercentileAccumulator } from './percentile-aggregation.js';
import { NumericHistogram } from './numeric-histogram.js';
import { FrequentAccumulator } from './frequent-aggregation.js';
import { trinoXxHash64 } from '../sql/xxhash.js';
import { trinoExp, trinoLog } from '../sql/transcendentals.js';
import { TrinoSqlError } from '../sql/errors.js';
import { trimCharPadding } from '../sql/characters.js';
import { SpatialAccumulator } from './spatial-aggregation.js';
import { SpatialPartitioningAccumulator } from '../sql/kdb-tree.js';

const checksumPrime = 0x9e3779b185ebca87n;
const decimalLimit = 10n ** BigInt(MAX_DECIMAL_PRECISION);

interface ArrayAggregateEntry {
  readonly value: TrinoValue;
  readonly orderValues: readonly TrinoValue[];
}

interface DistinctAggregateEntry {
  readonly arguments: readonly TrinoValue[];
  readonly orderValues: readonly TrinoValue[];
}

export type AggregateAccumulator =
  | { readonly kind: 'count'; value: bigint }
  | { readonly kind: 'sum'; value: TrinoValue | null }
  | { readonly kind: 'avg'; sum: TrinoValue | null; count: bigint }
  | { readonly kind: 'decimal'; readonly operation: 'sum' | 'avg'; readonly precision: number; readonly scale: number;
      unscaled: bigint; count: bigint }
  | { readonly kind: 'geometric'; logSum: number; count: bigint; readonly real: boolean }
  | { readonly kind: 'reduce'; value: TrinoValue }
  | { readonly kind: 'value'; value: TrinoValue | null }
  | { readonly kind: 'boolean'; readonly mode: 'AND' | 'OR'; value: boolean | null }
  | { readonly kind: 'bitwise'; readonly mode: 'AND' | 'OR' | 'XOR'; value: bigint | null }
  | { readonly kind: 'hll'; readonly mode: 'cardinality' | 'set' | 'merge'; sketch: HyperLogLog | undefined }
  | { readonly kind: 'tdigest'; readonly mode: 'add' | 'merge'; sketch: TDigest | undefined }
  | { readonly kind: 'qdigest'; readonly mode: 'add' | 'merge'; sketch: QuantileDigest | undefined }
  | { readonly kind: 'setdigest'; readonly mode: 'add' | 'merge'; sketch: SetDigest | undefined }
  | { readonly kind: 'spatial'; readonly state: SpatialAccumulator }
  | { readonly kind: 'spatialPartitioning'; readonly state: SpatialPartitioningAccumulator }
  | { readonly kind: 'checksum'; value: bigint | null }
  | { readonly kind: 'by'; readonly state: ByAccumulator }
  | { readonly kind: 'map'; readonly state: MapAccumulator }
  | { readonly kind: 'orderedMap'; readonly type: TrinoType; readonly multiple: boolean; readonly distinct: boolean;
      readonly orderBy: readonly SortItem[]; readonly values: DistinctAggregateEntry[] }
  | { readonly kind: 'orderedDigest'; readonly spec: AggregateSpec; readonly orderBy: readonly SortItem[]; readonly values: DistinctAggregateEntry[] }
  | { readonly kind: 'statistics'; readonly state: StatisticsAccumulator }
  | { readonly kind: 'percentile'; readonly state: PercentileAccumulator }
  | { readonly kind: 'numericHistogram'; readonly state: NumericHistogram }
  | { readonly kind: 'frequent'; readonly state: FrequentAccumulator }
  | { readonly kind: 'listagg'; readonly options: ListaggOptions; readonly orderBy: readonly SortItem[]; values: ArrayAggregateEntry[] }
  | { readonly kind: 'array'; readonly type: ArrayTrinoType; readonly orderBy: readonly SortItem[]; values: ArrayAggregateEntry[] }
  | { readonly kind: 'distinct'; readonly inner: AggregateAccumulator; readonly orderBy: readonly SortItem[]; values: Map<string, DistinctAggregateEntry> };

export function createAccumulator(spec: AggregateSpec): AggregateAccumulator {
  const name = spec.expression.name.toLowerCase();
  if ((name === 'qdigest_agg' || name === 'merge' && quantileDigestValueType(spec.resultType) !== undefined)
    && spec.expression.aggregateOrderBy !== undefined) {
    return { kind: 'orderedDigest', spec, orderBy: spec.expression.aggregateOrderBy, values: [] };
  }
  if (name === 'approx_distinct') {
    return { kind: 'hll', mode: 'cardinality', sketch: undefined };
  }
  if ((name === 'map_agg' || name === 'multimap_agg') && spec.expression.aggregateOrderBy !== undefined) {
    return { kind: 'orderedMap', type: spec.resultType, multiple: name === 'multimap_agg',
      distinct: spec.expression.distinct === true, orderBy: spec.expression.aggregateOrderBy, values: [] };
  }
  if (name === 'make_set_digest' || name === 'merge_set_digest') {
    return { kind: 'setdigest', mode: name === 'merge_set_digest' ? 'merge' : 'add', sketch: undefined };
  }
  if (spec.expression.distinct === true) {
    const { distinct: _distinct, ...expression } = spec.expression;
    return {
      kind: 'distinct',
      inner: createAccumulator({ ...spec, expression }),
      orderBy: spec.expression.aggregateOrderBy ?? [],
      values: new Map(),
    };
  }
  if (name === 'sum' || name === 'avg') {
    const type = decimalTypeParameters(spec.resultType);
    if (type !== undefined) return { kind: 'decimal', operation: name, ...type, unscaled: 0n, count: 0n };
  }
  if (name === 'tdigest_agg' || name === 'merge' && spec.resultType === 'tdigest') {
    return { kind: 'tdigest', mode: name === 'merge' ? 'merge' : 'add', sketch: undefined };
  }
  if (name === 'qdigest_agg' || name === 'merge' && quantileDigestValueType(spec.resultType) !== undefined) {
    return { kind: 'qdigest', mode: name === 'merge' ? 'merge' : 'add', sketch: undefined };
  }
  if (name === 'approx_set' || name === 'merge') {
    return { kind: 'hll', mode: name === 'approx_set' ? 'set' : 'merge', sketch: undefined };
  }
  if (isSingleStatistic(name) || isPairedStatistic(name)) {
    return { kind: 'statistics', state: new StatisticsAccumulator(name, spec.resultType) };
  }
  if (name === 'approx_percentile') return { kind: 'percentile', state: new PercentileAccumulator(spec.resultType) };
  if (name === 'numeric_histogram') return { kind: 'numericHistogram', state: new NumericHistogram(spec.resultType) };
  if (name === 'approx_most_frequent') return { kind: 'frequent', state: new FrequentAccumulator(spec.resultType) };
  switch (name) {
    case 'spatial_partitioning':
      return { kind: 'spatialPartitioning', state: new SpatialPartitioningAccumulator() };
    case 'convex_hull_agg':
    case 'geometry_collect_agg':
    case 'geometry_union_agg':
      return { kind: 'spatial', state: new SpatialAccumulator(name === 'convex_hull_agg' ? 'hull'
        : name === 'geometry_collect_agg' ? 'collect' : 'union') };
    case 'count':
    case 'count_if':
      return { kind: 'count', value: 0n };
    case 'sum':
      return { kind: 'sum', value: null };
    case 'checksum':
      return { kind: 'checksum', value: null };
    case 'avg':
      return { kind: 'avg', sum: null, count: 0n };
    case 'geometric_mean':
      return { kind: 'geometric', logSum: 0, count: 0n, real: spec.resultType === 'real' };
    case 'reduce_agg':
      return { kind: 'reduce', value: null };
    case 'min':
    case 'max':
      if (spec.expression.arguments.length === 2) {
        return {
          kind: 'by',
          state: new ByAccumulator(spec.expression.name.toLowerCase() === 'min' ? 'min' : 'max', spec.resultType, true),
        };
      }
      return { kind: 'value', value: null };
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
    case 'min_by':
    case 'max_by':
      return {
        kind: 'by',
        state: new ByAccumulator(spec.expression.name.toLowerCase() === 'min_by' ? 'min' : 'max', spec.resultType,
          spec.expression.arguments.length === 3),
      };
    case 'map_agg':
    case 'multimap_agg':
    case 'map_union':
    case 'histogram':
      return { kind: 'map', state: new MapAccumulator(spec.resultType, name === 'multimap_agg', name === 'histogram') };
    case 'listagg':
      if (spec.expression.listaggOptions === undefined) throw new Error('Missing listagg options');
      return { kind: 'listagg', options: spec.expression.listaggOptions, orderBy: spec.expression.aggregateOrderBy ?? [], values: [] };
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
  const spatial = accumulator.kind === 'distinct' ? accumulator.inner : accumulator;
  if (spatial.kind === 'spatialPartitioning') spatial.state.setPartitionCount(context?.spatialPartitionCount ?? 100);
  if (spec.expression.aggregateFilter !== undefined && evaluate(spec.expression.aggregateFilter, row, context) !== true) return;
  const argument = spec.expression.arguments[0];
  if (accumulator.kind === 'reduce') {
    const initial = spec.expression.arguments[1];
    if (argument === undefined || initial === undefined) throw new Error('Invalid reduce_agg arguments');
    const value = evaluate(argument, row, context);
    const initialValue = evaluate(initial, row, context);
    if (value === null || initialValue === null) return;
    const state = accumulator.value ?? coerceNestedValue(initialValue, spec.resultType, true);
    const result = evaluateSqlLambda(spec.expression.arguments[2], [state, value], context);
    if (result === null) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'reduce_agg input function returned null');
    accumulator.value = coerceNestedValue(result, spec.resultType, true);
    return;
  }
  if (accumulator.kind === 'orderedMap' || accumulator.kind === 'orderedDigest') {
    accumulator.values.push({
      arguments: spec.expression.arguments.map((item) => evaluate(item, row, context)),
      orderValues: (spec.expression.aggregateOrderBy ?? []).map((item) => evaluate(item.expression, row, context)),
    });
    return;
  }
  if (accumulator.kind === 'hll') {
    if (argument === undefined) throw new Error(name + ' requires an argument');
    const value = evaluate(argument, row, context);
    if (value === null) return;
    const errorExpression = spec.expression.arguments[1];
    const error = errorExpression === undefined ? 0.023 : evaluate(errorExpression, row, context);
    addHllValue(accumulator, spec, value, error);
    return;
  }
  if (accumulator.kind === 'distinct') {
    if (argument === undefined || argument.kind === 'star') {
      throw new Error(`${name} DISTINCT requires one non-* argument`);
    }
    const arguments_ = spec.expression.arguments.map((item) => {
      const value = evaluate(item, row, context);
      return value !== null && isPairedStatistic(name) ? statisticNumber(value, spec.resultType === 'real') : value;
    });
    const orderValues = (spec.expression.aggregateOrderBy ?? []).map((item) => evaluate(item.expression, row, context));
    const key = JSON.stringify(arguments_.map((value) => trinoGroupingValueKey(value, accumulator.values.size)));
    if (!accumulator.values.has(key)) {
      const entry = { arguments: arguments_, orderValues };
      accumulator.values.set(key, entry);
      addAggregateValue(accumulator.inner, spec, arguments_[0], orderValues, arguments_.slice(1));
    }
    return;
  }
  const value = argument === undefined || argument.kind === 'star' ? undefined : evaluate(argument, row, context);
  const orderValues = name === 'array_agg' || name === 'listagg'
    ? (spec.expression.aggregateOrderBy ?? []).map((item) => evaluate(item.expression, row, context))
    : [];
  const extraValues = spec.expression.arguments.slice(1).map((item) => evaluate(item, row, context));
  addAggregateValue(accumulator, spec, value, orderValues, extraValues);
}

function addHllValue(
  accumulator: Extract<AggregateAccumulator, { kind: 'hll' }>,
  spec: AggregateSpec,
  value: TrinoValue,
  error: TrinoValue,
): void {
  if (value === null || error === null) return;
  if (accumulator.mode === 'merge') {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid HyperLogLog value');
    const sketch = HyperLogLog.deserializeTrino(value);
    if (accumulator.sketch === undefined) accumulator.sketch = sketch;
    else accumulator.sketch.merge(sketch);
    return;
  }
  const type = spec.expression.resolvedInputType ?? inferType(value);
  if (accumulator.mode === 'set') {
    accumulator.sketch ??= HyperLogLog.withBuckets(4096);
    if (isIntegerType(type)) accumulator.sketch.addAirlift(value, 'bigint');
    else if (isCharacterType(type)) {
      accumulator.sketch.addAirlift(isCharValue(value) ? trimCharPadding(value.value) : value, 'varchar');
    } else accumulator.sketch.addAirlift(statisticNumber(value, false), 'double');
    return;
  }
  accumulator.sketch ??= HyperLogLog.withError(statisticNumber(error, false));
  accumulator.sketch.add(value, type);
}

function addAggregateValue(
  accumulator: AggregateAccumulator,
  spec: AggregateSpec,
  value: TrinoValue | undefined,
  orderValues: readonly TrinoValue[],
  extraValues: readonly TrinoValue[] = [],
): void {
  const name = spec.expression.name.toLowerCase();
  const argument = spec.expression.arguments[0];
  if (accumulator.kind === 'spatialPartitioning') {
    accumulator.state.add(value ?? null);
    return;
  }
  if (accumulator.kind === 'spatial') {
    accumulator.state.add(value ?? null);
    return;
  }
  if (accumulator.kind === 'hll') {
    addHllValue(accumulator, spec, value ?? null, extraValues[0] ?? 0.023);
    return;
  }
  if (accumulator.kind === 'tdigest') {
    if (value === undefined || value === null) return;
    if (accumulator.mode === 'merge') {
      if (!(value instanceof Uint8Array)) throw new Error('Invalid T-Digest value');
      const sketch = TDigest.deserializeTrino(value);
      if (accumulator.sketch === undefined) accumulator.sketch = sketch;
      else accumulator.sketch.mergeWith(sketch);
      return;
    }
    const weight = extraValues.length === 0 ? 1 : extraValues[0] === null ? null : statisticNumber(extraValues[0]!, false);
    if (weight === null) return;
    if (!Number.isFinite(weight) || weight < 1) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'weight must be finite and at least 1');
    }
    const number = statisticNumber(value, false);
    if (!Number.isFinite(number)) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'value must be finite');
    accumulator.sketch ??= new TDigest();
    accumulator.sketch.add(number, weight);
    return;
  }
  if (accumulator.kind === 'qdigest') {
    if (value === undefined || value === null) return;
    if (accumulator.mode === 'merge') {
      if (!(value instanceof Uint8Array)) throw new Error('Invalid QDigest value');
      const sketch = QuantileDigest.deserialize(value);
      if (accumulator.sketch === undefined) accumulator.sketch = sketch;
      else accumulator.sketch.merge(sketch);
      return;
    }
    if (extraValues.some((item) => item === null)) return;
    const weight = extraValues[0] === undefined ? 1 : statisticNumber(extraValues[0], false);
    const accuracy = extraValues[1] === undefined ? 0.01 : statisticNumber(extraValues[1], false);
    if (!(accuracy > 0 && accuracy < 1)) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Percentile accuracy must be exclusively between 0 and 1, was ${accuracy}`);
    }
    if (!(weight > 0)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Percentile weight must be > 0, was ${weight}`);
    const type = quantileDigestValueType(spec.resultType);
    if (type === undefined) throw new Error('Missing QDigest type');
    const number = type === 'bigint' && typeof value === 'bigint' ? value : statisticNumber(value, type === 'real');
    accumulator.sketch ??= new QuantileDigest(accuracy);
    accumulator.sketch.add(quantileToLong(number, type), weight);
    return;
  }
  if (accumulator.kind === 'setdigest') {
    if (value === undefined || value === null) return;
    if (accumulator.mode === 'merge') {
      if (!(value instanceof Uint8Array)) throw new Error('Invalid SetDigest value');
      const sketch = SetDigest.deserialize(value);
      if (accumulator.sketch === undefined) accumulator.sketch = sketch;
      else accumulator.sketch.merge(sketch);
    } else {
      accumulator.sketch ??= new SetDigest();
      accumulator.sketch.add(value, spec.expression.resolvedInputType ?? inferType(value));
    }
    return;
  }
  if (accumulator.kind === 'listagg') {
    if (value === null) return;
    if (typeof value !== 'string') throw new Error('listagg requires a VARCHAR value');
    const length = Buffer.byteLength(accumulator.options.filler);
    if (length > 65_536) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Overflow filler length ${length} exceeds maximum length 65536`);
    }
    accumulator.values.push({ value, orderValues });
    return;
  }
  if (accumulator.kind === 'checksum') {
    if (value === undefined) throw new Error('checksum requires one argument');
    const hash = value === null ? 1n : trinoXxHash64(value, spec.expression.resolvedInputType ?? inferType(value));
    accumulator.value = BigInt.asUintN(64, (accumulator.value ?? 0n) + hash * checksumPrime);
    return;
  }
  if (accumulator.kind === 'geometric') {
    if (value === null) return;
    if (value === undefined) throw new Error('geometric_mean requires one argument');
    accumulator.logSum += trinoLog(statisticNumber(value, accumulator.real));
    accumulator.count++;
    return;
  }
  if (accumulator.kind === 'statistics') {
    accumulator.state.add(value ?? null, extraValues[0] ?? null);
    return;
  }
  if (accumulator.kind === 'percentile') {
    if (spec.expression.arguments.length === 3) {
      accumulator.state.add(value ?? null, extraValues[1] ?? null, extraValues[0] ?? null);
    } else accumulator.state.add(value ?? null, extraValues[0] ?? null);
    return;
  }
  if (accumulator.kind === 'numericHistogram') {
    accumulator.state.add(value ?? null, extraValues[0] ?? null, spec.expression.arguments.length === 3 ? extraValues[1] ?? null : 1);
    return;
  }
  if (accumulator.kind === 'frequent') {
    accumulator.state.add(value ?? null, extraValues[0] ?? null, extraValues[1] ?? null);
    return;
  }
  if (accumulator.kind === 'by') {
    if (name === 'min' || name === 'max') accumulator.state.add(value ?? null, value ?? null, extraValues[0]);
    else accumulator.state.add(value ?? null, extraValues[0] ?? null, extraValues[1]);
    return;
  }
  if (accumulator.kind === 'map') {
    if (name === 'map_union') accumulator.state.addMap(value ?? null);
    else if (name === 'histogram') accumulator.state.add(value ?? null, 1n);
    else accumulator.state.add(value ?? null, extraValues[0] ?? null);
    return;
  }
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
  if (accumulator.kind === 'decimal') {
    accumulator.unscaled += decimalAggregateInput(value, accumulator, name);
    accumulator.count++;
    return;
  }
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
  accumulator.value = extremum(name, accumulator.value, value);
}

export function decimalAggregateInput(value: TrinoValue, type: DecimalTypeParameters, name: string): bigint {
  const decimal = typeof value === 'bigint' ? decimalFromBigInt(value) : value;
  if (!isDecimalValue(decimal)) {
    throw new Error(`${name} requires decimal values`);
  }
  return decimal.scale === type.scale ? decimal.unscaled
    : decimalRescale(decimal, type.precision, type.scale, 'exact').unscaled;
}

function extremum(name: string, current: TrinoValue | null, value: TrinoValue): TrinoValue {
  if (current === null) return value;
  if (typeof value === 'number' && Number.isNaN(value)) return current;
  if (typeof current === 'number' && Number.isNaN(current)) return value;
  const order = compareValues(value, current);
  return (name === 'min' && order < 0) || (name === 'max' && order > 0) ? value : current;
}

export function encodeAccumulator(accumulator: AggregateAccumulator): readonly TrinoValue[] {
  switch (accumulator.kind) {
    case 'count':
      return [accumulator.value];
    case 'sum':
      return [accumulator.value];
    case 'avg':
      return [accumulator.sum, accumulator.count];
    case 'decimal': {
      // A partial sum can exceed 38 digits before cancellation or averaging. Keep the scale on the wire.
      const { unscaled, scale, count } = accumulator;
      const total: TrinoValue = count === 0n ? null
        : unscaled <= -decimalLimit || unscaled >= decimalLimit
          ? { kind: 'number', unscaled, scale }
          : createDecimalValue(unscaled, MAX_DECIMAL_PRECISION, scale);
      return accumulator.operation === 'avg' ? [total, count] : [total];
    }
    case 'geometric':
      return [accumulator.logSum, accumulator.count];
    case 'reduce':
      return [accumulator.value];
    case 'value':
      return [accumulator.value];
    case 'boolean':
      return [accumulator.value];
    case 'bitwise':
      return [accumulator.value];
    case 'hll':
      return [accumulator.sketch?.serialize() ?? null];
    case 'tdigest':
      return [accumulator.sketch?.serializeTrino() ?? null];
    case 'qdigest':
      return [accumulator.sketch?.serialize() ?? null];
    case 'setdigest':
      return [accumulator.sketch?.serialize() ?? null];
    case 'spatial':
    case 'spatialPartitioning':
      return [accumulator.state.serialize()];
    case 'checksum':
      return [accumulator.value];
    case 'by':
      return [accumulator.state.serialize()];
    case 'map':
      return [accumulator.state.result()];
    case 'orderedMap':
      return [encodeArgumentEntries(accumulator.values, accumulator.orderBy, 2)];
    case 'orderedDigest':
      return [encodeArgumentEntries(accumulator.values, accumulator.orderBy, accumulator.spec.expression.arguments.length)];
    case 'statistics':
      return [accumulator.state.serialize()];
    case 'percentile':
      return [accumulator.state.serialize()];
    case 'numericHistogram':
    case 'frequent':
      return [accumulator.state.serialize()];
    case 'listagg':
    case 'array':
      return [encodeArrayAggregateEntries(accumulator.values, accumulator.orderBy)];
    case 'distinct':
      return [encodeArgumentEntries([...accumulator.values.values()], accumulator.orderBy,
        accumulator.values.values().next().value?.arguments.length ?? 1)];
  }
}

function encodeArgumentEntries(entries: readonly DistinctAggregateEntry[], orderBy: readonly SortItem[], argumentCount: number): ArrayValue {
  const type = rowType(Array.from({ length: argumentCount + orderBy.length }, () => ({ type: 'unknown' })));
  return { kind: 'array', type: arrayType(type), values: entries.map((entry): RowValue => ({
    kind: 'row', type, values: [...entry.arguments, ...entry.orderValues],
  })) };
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
  context?: QueryEvaluationContext,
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
    case 'decimal': {
      const total = values[offset] ?? null;
      const average = accumulator.operation === 'avg';
      if (total !== null) {
        if (!(isDecimalValue(total) || (isNumberValue(total) && 'unscaled' in total)) || total.scale !== accumulator.scale) {
          throw new Error('Worker returned an invalid decimal aggregate state');
        }
        accumulator.unscaled += total.unscaled;
        accumulator.count += average ? toBigInt(values[offset + 1] ?? null) : 1n;
      }
      return average ? 2 : 1;
    }
    case 'geometric': {
      const sum = values[offset] ?? 0;
      if (typeof sum !== 'number') throw new Error('Worker returned an invalid geometric_mean state');
      accumulator.logSum += sum;
      accumulator.count += toBigInt(values[offset + 1] ?? 0n);
      return 2;
    }
    case 'reduce': {
      const value = values[offset] ?? null;
      if (value !== null) {
        if (accumulator.value === null) accumulator.value = value;
        else {
          const result = evaluateSqlLambda(spec.expression.arguments[3], [accumulator.value, value], context);
          if (result === null) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'reduce_agg combine function returned null');
          accumulator.value = coerceNestedValue(result, spec.resultType, true);
        }
      }
      return 1;
    }
    case 'value': {
      const value = values[offset] ?? null;
      if (value !== null) {
        const name = spec.expression.name.toLowerCase();
        if (name === 'arbitrary' || name === 'any_value') accumulator.value ??= value;
        else accumulator.value = extremum(name, accumulator.value, value);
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
    case 'hll': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!(state instanceof Uint8Array)) throw new Error('Worker returned an invalid HyperLogLog state');
      const sketch = HyperLogLog.deserialize(state);
      if (accumulator.sketch === undefined) accumulator.sketch = sketch;
      else accumulator.sketch.merge(sketch);
      return 1;
    }
    case 'tdigest': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!(state instanceof Uint8Array)) throw new Error('Worker returned an invalid T-Digest state');
      const sketch = TDigest.deserializeTrino(state);
      if (accumulator.sketch === undefined) accumulator.sketch = sketch;
      else accumulator.sketch.mergeWith(sketch);
      return 1;
    }
    case 'qdigest': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!(state instanceof Uint8Array)) throw new Error('Worker returned an invalid QDigest state');
      const sketch = QuantileDigest.deserialize(state);
      if (accumulator.sketch === undefined) accumulator.sketch = sketch;
      else accumulator.sketch.merge(sketch);
      return 1;
    }
    case 'setdigest': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!(state instanceof Uint8Array)) throw new Error('Worker returned an invalid SetDigest state');
      const sketch = SetDigest.deserialize(state);
      if (accumulator.sketch === undefined) accumulator.sketch = sketch;
      else accumulator.sketch.merge(sketch);
      return 1;
    }
    case 'spatial':
    case 'spatialPartitioning':
      accumulator.state.merge(values[offset] ?? null);
      return 1;
    case 'checksum': {
      const value = values[offset] ?? null;
      if (value !== null) accumulator.value = BigInt.asUintN(64, (accumulator.value ?? 0n) + toBigInt(value));
      return 1;
    }
    case 'by':
      accumulator.state.merge(values[offset] ?? null);
      return 1;
    case 'map':
      accumulator.state.merge(values[offset] ?? null);
      return 1;
    case 'orderedMap': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!isArrayValue(state)) throw new Error('Worker returned an invalid ordered map state');
      for (const item of state.values) {
        if (!isRowValue(item) || item.values.length !== 2 + accumulator.orderBy.length) {
          throw new Error('Worker returned an invalid ordered map entry');
        }
        accumulator.values.push({ arguments: item.values.slice(0, 2), orderValues: item.values.slice(2) });
      }
      return 1;
    }
    case 'orderedDigest': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!isArrayValue(state)) throw new Error('Worker returned an invalid ordered digest state');
      const argumentCount = accumulator.spec.expression.arguments.length;
      for (const item of state.values) {
        if (!isRowValue(item) || item.values.length !== argumentCount + accumulator.orderBy.length) {
          throw new Error('Worker returned an invalid ordered digest entry');
        }
        accumulator.values.push({ arguments: item.values.slice(0, argumentCount), orderValues: item.values.slice(argumentCount) });
      }
      return 1;
    }
    case 'statistics':
      accumulator.state.merge(values[offset] ?? null);
      return 1;
    case 'percentile':
      accumulator.state.merge(values[offset] ?? null);
      return 1;
    case 'numericHistogram':
    case 'frequent':
      accumulator.state.merge(values[offset] ?? null);
      return 1;
    case 'distinct': {
      const state = values[offset] ?? null;
      if (state === null) return 1;
      if (!isArrayValue(state)) throw new Error('Worker returned an invalid distinct aggregate state');
      for (const item of state.values) {
        const argumentCount = spec.expression.arguments.length;
        if (!isRowValue(item) || item.values.length !== accumulator.orderBy.length + argumentCount) {
          throw new Error('Worker returned an invalid distinct aggregate entry');
        }
        const entry = { arguments: item.values.slice(0, argumentCount), orderValues: item.values.slice(argumentCount) };
        const key = JSON.stringify(entry.arguments.map((value) => trinoGroupingValueKey(value, accumulator.values.size)));
        if (!accumulator.values.has(key)) {
          accumulator.values.set(key, entry);
          addAggregateValue(accumulator.inner, spec, entry.arguments[0], entry.orderValues, entry.arguments.slice(1));
        }
      }
      return 1;
    }
    case 'listagg':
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
    case 'decimal':
      if (accumulator.count === 0n) return null;
      return accumulator.operation === 'avg'
        ? decimalAverage(accumulator, accumulator.count)
        : createDecimalValue(accumulator.unscaled, accumulator.precision, accumulator.scale);
    case 'avg':
      if (accumulator.count === 0n || accumulator.sum === null) return null;
      if (isNumberValue(accumulator.sum)) {
        return numberArithmetic('/', accumulator.sum, numberFromString(accumulator.count.toString()));
      }
      return Number(accumulator.sum) / Number(accumulator.count);
    case 'geometric': {
      if (accumulator.count === 0n) return null;
      const result = trinoExp(accumulator.logSum / Number(accumulator.count));
      return accumulator.real ? Math.fround(result) : result;
    }
    case 'reduce':
      return accumulator.value;
    case 'value':
      return accumulator.value;
    case 'boolean':
      return accumulator.value;
    case 'bitwise':
      return accumulator.value;
    case 'hll':
      return accumulator.mode === 'cardinality' ? accumulator.sketch?.cardinality() ?? 0n
        : accumulator.sketch?.serializeTrino() ?? null;
    case 'tdigest':
      return accumulator.sketch?.serializeTrino() ?? null;
    case 'qdigest':
      return accumulator.sketch?.serialize() ?? null;
    case 'setdigest':
      return accumulator.sketch?.serialize() ?? null;
    case 'spatial':
    case 'spatialPartitioning':
      return accumulator.state.result();
    case 'checksum': {
      if (accumulator.value === null) return null;
      const bytes = Buffer.allocUnsafe(8);
      bytes.writeBigUInt64LE(accumulator.value);
      return Uint8Array.from(bytes);
    }
    case 'by':
    case 'map':
      return accumulator.state.result();
    case 'orderedMap': {
      const state = new MapAccumulator(accumulator.type, accumulator.multiple);
      const seen = new Set<string>();
      const entries = [...accumulator.values].sort((left, right) =>
        compareAggregateOrder(left.orderValues, right.orderValues, accumulator.orderBy));
      for (const entry of entries) {
        if (accumulator.distinct) {
          const key = JSON.stringify(entry.arguments.map((value) => trinoGroupingValueKey(value, seen.size)));
          if (seen.has(key)) continue;
          seen.add(key);
        }
        state.add(entry.arguments[0] ?? null, entry.arguments[1] ?? null);
      }
      return state.result();
    }
    case 'orderedDigest': {
      const { aggregateOrderBy: _orderBy, distinct: _distinct, ...expression } = accumulator.spec.expression;
      const spec = { ...accumulator.spec, expression };
      const state = createAccumulator(spec);
      const seen = new Set<string>();
      const entries = [...accumulator.values].sort((left, right) =>
        compareAggregateOrder(left.orderValues, right.orderValues, accumulator.orderBy));
      for (const entry of entries) {
        if (accumulator.spec.expression.distinct === true) {
          const key = JSON.stringify(entry.arguments.map((value) => trinoGroupingValueKey(value, seen.size)));
          if (seen.has(key)) continue;
          seen.add(key);
        }
        addAggregateValue(state, spec, entry.arguments[0], [], entry.arguments.slice(1));
      }
      return finalizeAccumulator(state);
    }
    case 'statistics':
      return accumulator.state.result();
    case 'percentile':
      return accumulator.state.result();
    case 'numericHistogram':
    case 'frequent':
      return accumulator.state.result();
    case 'listagg': {
      if (accumulator.values.length === 0) return null;
      const values = [...accumulator.values].sort((left, right) =>
        compareAggregateOrder(left.orderValues, right.orderValues, accumulator.orderBy));
      const { separator, overflowError, filler, withCount } = accumulator.options;
      const separatorLength = Buffer.byteLength(separator);
      const parts: string[] = [];
      let length = 0;
      for (const entry of values) {
        if (typeof entry.value !== 'string') throw new Error('Invalid listagg value');
        const nextLength = length + Buffer.byteLength(entry.value) + (parts.length > 0 ? separatorLength : 0);
        if (nextLength > 1_048_576) {
          if (overflowError) {
            throw new TrinoSqlError('EXCEEDED_FUNCTION_MEMORY_LIMIT',
              'Concatenated string has the length in bytes larger than the maximum output length 1048576');
          }
          parts.push(filler + (withCount ? `(${values.length - parts.length})` : ''));
          return parts.join(separator);
        }
        parts.push(entry.value);
        length = nextLength;
      }
      return parts.join(separator);
    }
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
    const order = compareSortValues(leftValue, rightValue, item);
    if (order !== 0) return order;
  }
  return 0;
}

function addNumber(current: TrinoValue | null, value: TrinoValue): TrinoValue {
  if (isNumberValue(value) || isNumberValue(current)) {
    if (current === null) return asNumberValue(value);
    return numberArithmetic('+', asNumberValue(current), asNumberValue(value));
  }
  if (isDecimalValue(value)) value = Number(decimalToString(value));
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
