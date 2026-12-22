import type { MapTrinoType, MapValue, RowValue, TrinoType, TrinoValue } from '../types.js';
import { isArrayValue, isRowValue } from '../types.js';
import { arrayType, mapType, rowType } from '../sql/complex.js';
import { TrinoSqlError } from '../sql/errors.js';
import { statisticNumber } from './statistics-aggregations.js';

interface Bucket {
  value: number;
  weight: number;
}

interface Entry extends Bucket {
  readonly id: number;
  readonly penalty: number;
  valid: boolean;
  left?: Entry;
  right?: Entry;
}

const pairType = rowType([{ type: 'double' }, { type: 'double' }]);
const stateType = rowType([{ type: 'bigint' }, { type: arrayType(pairType) }]);
const bufferSize = 100;

function compareDouble(left: number, right: number): number {
  if (Object.is(left, right)) return 0;
  if (Number.isNaN(left)) return Number.isNaN(right) ? 0 : 1;
  if (Number.isNaN(right)) return -1;
  if (left === right) return Object.is(left, -0) ? -1 : 1;
  return left < right ? -1 : 1;
}

// The reference uses the fastutil three-way quicksort for paired arrays.
function sortBuckets(buckets: Bucket[]): void {
  const compare = (a: number, b: number) => compareDouble(buckets[a]!.value, buckets[b]!.value);
  const swap = (a: number, b: number) => {
    [buckets[a], buckets[b]] = [buckets[b]!, buckets[a]!];
  };
  const median = (a: number, b: number, c: number): number => {
    const ab = compare(a, b), ac = compare(a, c), bc = compare(b, c);
    return ab < 0 ? bc < 0 ? b : ac < 0 ? c : a
      : bc > 0 ? b : ac > 0 ? c : a;
  };
  const sort = (from: number, to: number): void => {
    const length = to - from;
    if (length < 16) {
      for (let i = from; i < to; i++) {
        for (let j = i; j > from && compare(j - 1, j) > 0; j--) swap(j, j - 1);
      }
      return;
    }
    let pivot = from + Math.floor(length / 2);
    if (length > 128) {
      const step = Math.floor(length / 8);
      pivot = median(
        median(from, from + step, from + 2 * step),
        median(pivot - step, pivot, pivot + step),
        median(to - 1 - 2 * step, to - 1 - step, to - 1),
      );
    } else pivot = median(from, pivot, to - 1);
    let a = from, b = from, c = to - 1, d = to - 1;
    const exchange = (i: number, j: number) => {
      if (pivot === i) pivot = j;
      else if (pivot === j) pivot = i;
      swap(i, j);
    };
    while (b <= c) {
      while (b <= c && compare(b, pivot) <= 0) {
        if (compare(b, pivot) === 0) exchange(a++, b);
        b++;
      }
      while (c >= b && compare(c, pivot) >= 0) {
        if (compare(c, pivot) === 0) exchange(c, d--);
        c--;
      }
      if (b <= c) exchange(b++, c--);
    }
    let count = Math.min(a - from, b - a);
    for (let i = 0; i < count; i++) swap(from + i, b - count + i);
    count = Math.min(d - c, to - d - 1);
    for (let i = 0; i < count; i++) swap(b + i, to - count + i);
    if (b - a > 1) sort(from, from + b - a);
    if (d - c > 1) sort(to - (d - c), to);
  };
  sort(0, buckets.length);
}

function combineEqual(buckets: Bucket[]): void {
  sortBuckets(buckets);
  let size = 0;
  for (const bucket of buckets) {
    const previous = buckets[size - 1];
    if (previous !== undefined && previous.value === bucket.value) previous.weight += bucket.weight;
    else buckets[size++] = bucket;
  }
  buckets.length = size;
}

function mergeClosest(buckets: Bucket[], target: number): void {
  const heap: Entry[] = [];
  const less = (a: Entry, b: Entry) => compareDouble(a.penalty, b.penalty) < 0
    || compareDouble(a.penalty, b.penalty) === 0 && a.id < b.id;
  const push = (entry: Entry) => {
    let index = heap.length;
    heap.push(entry);
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (!less(entry, heap[parent]!)) break;
      heap[index] = heap[parent]!;
      index = parent;
    }
    heap[index] = entry;
  };
  const pop = (): Entry => {
    const first = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      let index = 0;
      while (index * 2 + 1 < heap.length) {
        let child = index * 2 + 1;
        if (child + 1 < heap.length && less(heap[child + 1]!, heap[child]!)) child++;
        if (!less(heap[child]!, last)) break;
        heap[index] = heap[child]!;
        index = child;
      }
      heap[index] = last;
    }
    return first;
  };
  const make = (id: number, value: number, weight: number, left?: Entry, right?: Entry): Entry => {
    const sum = weight + (right?.weight ?? 0);
    const difference = value - (right?.value ?? 0);
    const penalty = right === undefined ? Infinity
      : sum * (difference * difference) * ((weight * right.weight) / (sum * sum));
    const entry: Entry = { id, value, weight, penalty, valid: true };
    if (left !== undefined) { entry.left = left; left.right = entry; }
    if (right !== undefined) { entry.right = right; right.left = entry; }
    return entry;
  };
  let right: Entry | undefined;
  for (let index = buckets.length - 1; index >= 0; index--) {
    const bucket = buckets[index]!;
    right = make(index, bucket.value, bucket.weight, undefined, right);
    push(right);
  }
  let count = buckets.length;
  while (count > target) {
    const current = pop();
    if (!current.valid) continue;
    const next = current.right;
    if (next === undefined || !next.valid) throw new Error('Invalid histogram bucket');
    count--;
    const weight = current.weight + next.weight;
    const value = (current.value * current.weight + next.value * next.weight) / weight;
    next.valid = false;
    const merged = make(current.id, value, weight, undefined, next.right);
    push(merged);
    const left = current.left;
    if (left !== undefined) {
      left.valid = false;
      push(make(left.id, left.value, left.weight, left.left, merged));
    }
  }
  buckets.length = 0;
  for (const entry of heap) if (entry.valid) buckets.push({ value: entry.value, weight: entry.weight });
  sortBuckets(buckets);
}

export class NumericHistogram {
  private maxBuckets: number | undefined;
  private buckets: Bucket[] = [];
  private readonly type: 'real' | 'double';

  constructor(resultType: TrinoType) {
    this.type = resultType === 'map(real,real)' ? 'real' : 'double';
  }

  add(limit: TrinoValue, value: TrinoValue, weight: TrinoValue): void {
    if (limit === null || value === null || weight === null) return;
    if (this.maxBuckets === undefined) {
      if (typeof limit !== 'bigint' || limit < 2n) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'numeric_histogram bucket count must be greater than one');
      }
      if (limit > 2147483647n) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'integer overflow');
      this.maxBuckets = Number(limit);
    }
    if (this.buckets.length === this.maxBuckets + bufferSize) this.compact();
    this.buckets.push({ value: statisticNumber(value, this.type === 'real'), weight: statisticNumber(weight, false) });
  }

  private compact(): void {
    if (this.buckets.length === 0) return;
    combineEqual(this.buckets);
    if (this.maxBuckets !== undefined && this.buckets.length > this.maxBuckets) mergeClosest(this.buckets, this.maxBuckets);
  }

  serialize(): RowValue | null {
    if (this.maxBuckets === undefined) return null;
    this.compact();
    return {
      kind: 'row', type: stateType, values: [
        BigInt(this.maxBuckets),
        { kind: 'array', type: arrayType(pairType), values: this.buckets.map(({ value, weight }) => ({
          kind: 'row', type: pairType, values: [value, weight],
        })) },
      ],
    };
  }

  merge(state: TrinoValue): void {
    if (state === null) return;
    if (!isRowValue(state) || typeof state.values[0] !== 'bigint' || !isArrayValue(state.values[1] ?? null)) {
      throw new Error('Invalid numeric histogram state');
    }
    const array = state.values[1];
    if (!isArrayValue(array)) throw new Error('Invalid numeric histogram state');
    const incoming = array.values.map((item): Bucket => {
      if (!isRowValue(item) || typeof item.values[0] !== 'number' || typeof item.values[1] !== 'number') {
        throw new Error('Invalid numeric histogram bucket');
      }
      return { value: item.values[0], weight: item.values[1] };
    });
    if (this.maxBuckets === undefined) {
      this.maxBuckets = Number(state.values[0]);
      this.buckets = incoming;
    } else {
      for (const bucket of incoming) this.buckets.push(bucket);
      this.compact();
    }
  }

  result(): MapValue | null {
    if (this.maxBuckets === undefined) return null;
    this.compact();
    const entries = new Map<string, readonly [number, number]>();
    const round = (number: number) => this.type === 'real' ? Math.fround(number) : number;
    for (const { value, weight } of this.buckets) {
      const key = round(value);
      entries.set(String(key === 0 ? 0 : key), [key, round(weight)]);
    }
    return { kind: 'map', type: mapType(this.type, this.type) as MapTrinoType, entries: [...entries.values()] };
  }
}
