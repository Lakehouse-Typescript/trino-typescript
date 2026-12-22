import type { ArrayTrinoType, ArrayValue, RowValue, TrinoValue } from '../types.js';
import { isArrayValue, isRowValue } from '../types.js';
import { arrayType, rowType } from '../sql/complex.js';
import { TrinoSqlError } from '../sql/errors.js';

const defaultCompression = 100;
const doubleArray = arrayType('double');
const digestType = rowType([
  { type: 'double' }, { type: 'double' }, { type: 'double' },
  { type: doubleArray }, { type: doubleArray },
]);

interface Centroid {
  readonly mean: number;
  readonly weight: number;
}

function sortCentroids(values: Centroid[], from: number, to: number): void {
  const swap = (a: number, b: number): void => {
    [values[a], values[b]] = [values[b]!, values[a]!];
  };
  const key = (index: number): number => values[index]!.mean;
  const median = (a: number, b: number, c: number): number =>
    key(a) < key(b) ? (key(b) < key(c) ? b : key(a) < key(c) ? c : a)
      : (key(b) > key(c) ? b : key(a) > key(c) ? c : a);
  const length = to - from;
  if (length < 16) {
    for (let index = from + 1; index < to; index++) {
      const value = values[index]!;
      let position = index;
      while (position > from && key(position - 1) > value.mean) {
        values[position] = values[position - 1]!;
        position--;
      }
      values[position] = value;
    }
    return;
  }
  let low = from;
  let middle = from + Math.floor(length / 2);
  let high = to - 1;
  if (length > 128) {
    const eighth = Math.floor(length / 8);
    low = median(low, low + eighth, low + 2 * eighth);
    middle = median(middle - eighth, middle, middle + eighth);
    high = median(high - 2 * eighth, high - eighth, high);
  }
  const pivot = key(median(low, middle, high));
  let equalLeft = from;
  let left = from;
  let right = to - 1;
  let equalRight = to - 1;
  for (;;) {
    while (left <= right) {
      if (key(left) > pivot) break;
      if (key(left) === pivot) swap(equalLeft++, left);
      left++;
    }
    while (right >= left) {
      if (key(right) < pivot) break;
      if (key(right) === pivot) swap(right, equalRight--);
      right--;
    }
    if (left > right) break;
    swap(left++, right--);
  }
  const leftEquals = Math.min(equalLeft - from, left - equalLeft);
  for (let index = 0; index < leftEquals; index++) swap(from + index, left - leftEquals + index);
  const rightEquals = Math.min(equalRight - right, to - equalRight - 1);
  for (let index = 0; index < rightEquals; index++) swap(left + index, to - rightEquals + index);
  const less = left - equalLeft;
  const greater = equalRight - right;
  if (less > 1) sortCentroids(values, from, from + less);
  if (greater > 1) sortCentroids(values, to - greater, to);
}

// Based on the Apache-licensed Airlift 451 TDigest.
export class TDigest {
  private centroids: Centroid[] = [];
  private capacity = 1;
  private total = 0;
  private min = Infinity;
  private max = -Infinity;
  private backwards = false;
  private needsMerge = false;
  private sortedPrefix = 0;

  constructor(private readonly compression = defaultCompression) {
    if (!(compression >= 10) || !Number.isFinite(compression)) throw new Error('Invalid T-Digest compression');
  }

  private get internalCompression(): number {
    return 2 * this.compression;
  }

  get count(): number {
    return this.total;
  }

  add(value: number, weight = 1): void {
    if (!Number.isFinite(value)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'value must be finite');
    if (!Number.isFinite(weight) || weight < 1) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'weight must be finite and at least 1');
    }
    if (this.centroids.length === this.capacity) {
      const maxSize = Math.floor(6 * (this.internalCompression + 10));
      if (this.capacity < maxSize) this.capacity = Math.min(this.capacity * 2, maxSize);
      else this.merge(this.internalCompression);
    }
    this.centroids.push({ mean: value, weight });
    this.total += weight;
    if (value < this.min) this.min = value;
    if (value > this.max) this.max = value;
    this.needsMerge = true;
  }

  mergeWith(other: TDigest): void {
    if (this.centroids.length + other.centroids.length > this.capacity) {
      if (this.needsMerge) this.merge(this.internalCompression);
      if (other.needsMerge) other.merge(this.internalCompression);
      this.capacity = Math.max(this.capacity, this.centroids.length + other.centroids.length);
    }
    this.centroids.push(...other.centroids);
    this.total += other.total;
    this.min = Math.min(this.min, other.min);
    this.max = Math.max(this.max, other.max);
    this.needsMerge = true;
  }

  private merge(factor: number): void {
    if (this.centroids.length === 0) return;
    const prefix = this.centroids.slice(0, this.sortedPrefix);
    const tail = this.centroids.slice(this.sortedPrefix);
    sortCentroids(tail, 0, tail.length);
    const sorted: Centroid[] = [];
    let left = 0;
    let right = 0;
    while (left < prefix.length && right < tail.length) {
      if (prefix[left]!.mean <= tail[right]!.mean) sorted.push(prefix[left++]!);
      else sorted.push(tail[right++]!);
    }
    sorted.push(...prefix.slice(left), ...tail.slice(right));
    if (this.backwards) sorted.reverse();

    const normalizer = factor / (4 * Math.log(this.total / factor) + 24);
    const maxSizeAt = (quantile: number): number => quantile * (1 - quantile) / normalizer;
    const result: Centroid[] = [];
    let mean = sorted[0]!.mean;
    let weight = sorted[0]!.weight;
    let weightSoFar = 0;
    let maxCluster = maxSizeAt(0);
    for (let index = 1; index < sorted.length; index++) {
      const entry = sorted[index]!;
      const tentativeWeight = weight + entry.weight;
      const quantile = Math.min((weightSoFar + tentativeWeight) / this.total, 1);
      const maxWeight = this.total * Math.min(maxCluster, maxSizeAt(quantile));
      if (tentativeWeight <= maxWeight) {
        mean += (entry.mean - mean) * entry.weight / tentativeWeight;
        weight = tentativeWeight;
      } else {
        result.push({ mean, weight });
        weightSoFar += weight;
        maxCluster = maxSizeAt(weightSoFar / this.total);
        mean = entry.mean;
        weight = entry.weight;
      }
    }
    result.push({ mean, weight });
    if (this.backwards) result.reverse();
    this.centroids = result;
    this.sortedPrefix = result.length;
    this.backwards = !this.backwards;
    this.needsMerge = false;
  }

  valueAt(quantile: number): number {
    return this.valuesAt([quantile])[0]!;
  }

  valuesAt(quantiles: readonly number[]): number[] {
    for (let index = 0; index < quantiles.length; index++) {
      if (index > 0 && quantiles[index]! < quantiles[index - 1]!) {
        throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'quantiles must be sorted in increasing order');
      }
      if (quantiles[index]! < 0 || quantiles[index]! > 1) {
        throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'quantiles should be in [0, 1] range');
      }
    }
    if (quantiles.length === 0) return [];
    if (this.centroids.length === 0) return quantiles.map(() => NaN);
    if (this.needsMerge) this.merge(this.internalCompression);
    const first = this.centroids[0]!;
    const last = this.centroids[this.centroids.length - 1]!;
    if (this.centroids.length === 1) return quantiles.map(() => first.mean);
    const interpolate = (x: number, x0: number, y0: number, x1: number, y1: number): number =>
      (x - x0) / (x1 - x0) * (y1 - y0);
    const result = quantiles.map((quantile) => quantile * this.total);
    let index = 0;
    while (index < result.length && result[index]! < 1) result[index++] = this.min;
    while (index < result.length && result[index]! < first.weight / 2) {
      result[index] = this.min + interpolate(result[index]!, 1, this.min, first.weight / 2, first.mean);
      index++;
    }
    while (index < result.length && result[index]! <= this.total - 1
      && this.total - result[index]! <= last.weight / 2 && last.weight / 2 > 1) {
      result[index] = this.max + interpolate(this.total - result[index]!, 1, this.max, last.weight / 2, last.mean);
      index++;
    }
    if (index < result.length && result[index]! >= this.total - 1) return result.fill(this.max, index);
    let soFar = first.weight / 2;
    let centroid = 0;
    while (index < result.length) {
      let delta = (this.centroids[centroid]!.weight + this.centroids[centroid + 1]!.weight) / 2;
      while (centroid < this.centroids.length - 1 && soFar + delta <= result[index]!) {
        soFar += delta;
        centroid++;
        if (centroid < this.centroids.length - 1) {
          delta = (this.centroids[centroid]!.weight + this.centroids[centroid + 1]!.weight) / 2;
        }
      }
      if (centroid === this.centroids.length - 1) {
        while (index < result.length && result[index]! <= this.total - 1 && last.weight / 2 > 1) {
          result[index] = this.max + interpolate(this.total - result[index]!, 1, this.max, last.weight / 2, last.mean);
          index++;
        }
        return result.fill(this.max, index);
      }
      const current = this.centroids[centroid]!;
      const next = this.centroids[centroid + 1]!;
      let position = result[index]! - soFar;
      if (current.weight === 1 && position < current.weight / 2) result[index] = current.mean;
      else if (next.weight === 1 && position >= current.weight / 2) result[index] = next.mean;
      else {
        if (current.weight === 1) {
          position -= current.weight / 2;
          delta = next.weight / 2;
        } else if (next.weight === 1) delta = current.weight / 2;
        result[index] = current.mean + interpolate(position, 0, current.mean, delta, next.mean);
      }
      index++;
    }
    return result;
  }

  serialize(): RowValue {
    this.merge(this.compression);
    const array = (values: number[]): ArrayValue => ({ kind: 'array', type: doubleArray as ArrayTrinoType, values });
    return {
      kind: 'row', type: digestType,
      values: [this.min, this.max, this.total,
        array(this.centroids.map((entry) => entry.mean)), array(this.centroids.map((entry) => entry.weight))],
    };
  }

  serializeTrino(): Uint8Array {
    this.merge(this.compression);
    const output = Buffer.allocUnsafe(37 + 16 * this.centroids.length);
    output[0] = 0;
    output.writeDoubleLE(this.min, 1);
    output.writeDoubleLE(this.max, 9);
    output.writeDoubleLE(this.compression, 17);
    output.writeDoubleLE(this.total, 25);
    output.writeInt32LE(this.centroids.length, 33);
    this.centroids.forEach(({ mean, weight }, index) => {
      output.writeDoubleLE(mean, 37 + index * 8);
      output.writeDoubleLE(weight, 37 + (this.centroids.length + index) * 8);
    });
    return Uint8Array.from(output);
  }

  static deserializeTrino(bytes: Uint8Array): TDigest {
    try {
      const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (input[0] !== 0 || input.length < 37) throw new Error('Invalid T-Digest format');
      const count = input.readInt32LE(33);
      if (count < 0 || count > Math.floor((input.length - 37) / 16)) throw new Error('Invalid T-Digest size');
      const digest = new TDigest(input.readDoubleLE(17));
      digest.min = input.readDoubleLE(1);
      digest.max = input.readDoubleLE(9);
      digest.total = input.readDoubleLE(25);
      for (let index = 0; index < count; index++) {
        digest.centroids.push({
          mean: input.readDoubleLE(37 + index * 8),
          weight: input.readDoubleLE(37 + (count + index) * 8),
        });
      }
      digest.capacity = Math.max(1, count);
      digest.sortedPrefix = count;
      return digest;
    } catch (error) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', error instanceof Error ? error.message : 'Invalid T-Digest');
    }
  }

  static deserialize(state: TrinoValue): TDigest {
    if (!isRowValue(state) || state.values.length !== 5) throw new Error('Invalid T-Digest state');
    const [min, max, total, means, weights] = state.values;
    if (typeof min !== 'number' || typeof max !== 'number' || typeof total !== 'number'
      || !isArrayValue(means ?? null) || !isArrayValue(weights ?? null)) throw new Error('Invalid T-Digest state');
    const meanValues = (means as ArrayValue).values;
    const weightValues = (weights as ArrayValue).values;
    if (meanValues.length !== weightValues.length) throw new Error('Invalid T-Digest centroids');
    const digest = new TDigest();
    digest.centroids = meanValues.map((mean, index) => {
      const weight = weightValues[index];
      if (typeof mean !== 'number' || typeof weight !== 'number' || !Number.isFinite(mean)
        || !Number.isFinite(weight) || weight < 1) throw new Error('Invalid T-Digest centroid');
      return { mean, weight };
    });
    digest.min = min;
    digest.max = max;
    digest.total = total;
    digest.capacity = Math.max(1, digest.centroids.length);
    digest.sortedPrefix = digest.centroids.length;
    return digest;
  }
}
