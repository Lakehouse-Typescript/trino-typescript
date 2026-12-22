import type { ArrayTrinoType, ArrayValue, RowValue, TrinoType, TrinoValue } from '../types.js';
import { isArrayValue, isRowValue } from '../types.js';
import { arrayType, parseComplexType, rowType } from '../sql/complex.js';
import { TrinoSqlError } from '../sql/errors.js';
import { statisticNumber } from './statistics-aggregations.js';
import { TDigest } from './tdigest.js';

const doubleArray = arrayType('double');
const stateType = rowType([{ type: 'unknown' }, { type: 'unknown' }]);
const minLong = -(1n << 63n);
const maxLong = (1n << 63n) - 1n;

function exactLongAsDouble(value: TrinoValue): number {
  if (typeof value !== 'bigint') return statisticNumber(value, false);
  const number = Number(value);
  const restored = number >= Number(maxLong) ? maxLong
    : number <= Number(minLong) ? minLong : BigInt(number);
  if (restored !== value) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `No exact double representation for long: ${value}`);
  return number;
}

function roundLong(value: number): bigint {
  if (value >= Number(maxLong)) return maxLong;
  if (value <= Number(minLong)) return minLong;
  return BigInt(Math.round(value));
}

function percentilesArray(values: number[]): ArrayValue {
  return { kind: 'array', type: doubleArray, values };
}

export class PercentileAccumulator {
  private digest: TDigest | undefined;
  private percentiles: number | number[] | undefined;
  private readonly valueType: TrinoType;
  private readonly multiple: boolean;

  constructor(resultType: TrinoType) {
    const descriptor = parseComplexType(resultType);
    this.multiple = descriptor?.kind === 'array';
    this.valueType = descriptor?.kind === 'array' ? descriptor.elementType : resultType;
  }

  add(value: TrinoValue, percentile: TrinoValue, weight: TrinoValue = 1): void {
    if (value === null || percentile === null || weight === null) return;
    const numeric = this.valueType === 'bigint' ? exactLongAsDouble(value)
      : statisticNumber(value, this.valueType === 'real');
    if (!Number.isFinite(numeric)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Value must be finite');
    const numericWeight = statisticNumber(weight, false);
    if (!Number.isFinite(numericWeight) || numericWeight < 1) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Weight must be finite and at least 1');
    }
    if (this.multiple) {
      if (this.percentiles === undefined) {
        if (!isArrayValue(percentile)) throw new Error('Invalid percentile array');
        this.percentiles = percentile.values.map((item) => {
          if (item === null) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Percentile cannot be null');
          const number = statisticNumber(item, false);
          if (!(number >= 0 && number <= 1)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Percentile must be between 0 and 1');
          return number;
        });
      }
    } else this.percentiles = statisticNumber(percentile, false);
    this.digest ??= new TDigest();
    this.digest.add(numeric, numericWeight);
  }

  serialize(): RowValue | null {
    if (this.digest === undefined || this.percentiles === undefined) return null;
    return {
      kind: 'row', type: stateType,
      values: [this.digest.serialize(), Array.isArray(this.percentiles) ? percentilesArray(this.percentiles) : this.percentiles],
    };
  }

  merge(state: TrinoValue): void {
    if (state === null) return;
    if (!isRowValue(state) || state.values.length !== 2) throw new Error('Invalid percentile state');
    const digest = TDigest.deserialize(state.values[0] ?? null);
    const percentiles = state.values[1];
    if (this.multiple) {
      if (!isArrayValue(percentiles ?? null)) throw new Error('Invalid percentile array state');
      this.percentiles = (percentiles as ArrayValue).values.map((value) => {
        if (typeof value !== 'number') throw new Error('Invalid percentile array state');
        return value;
      });
    } else {
      if (typeof percentiles !== 'number') throw new Error('Invalid percentile state');
      this.percentiles = percentiles;
    }
    if (this.digest === undefined) this.digest = digest;
    else this.digest.mergeWith(digest);
  }

  result(): TrinoValue {
    if (this.digest === undefined || this.digest.count === 0 || this.percentiles === undefined) return null;
    const at = (percentile: number): TrinoValue => {
      if (percentile === -1 && !this.multiple) throw new Error('Percentile is missing');
      if (!(percentile >= 0 && percentile <= 1)) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Percentile must be between 0 and 1');
      }
      const value = this.digest!.valueAt(percentile);
      return this.valueType === 'bigint' ? roundLong(value) : this.valueType === 'real' ? Math.fround(value) : value;
    };
    if (!Array.isArray(this.percentiles)) return at(this.percentiles);
    return { kind: 'array', type: arrayType(this.valueType) as ArrayTrinoType, values: this.percentiles.map(at) };
  }
}
