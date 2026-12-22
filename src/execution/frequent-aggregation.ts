import type { MapValue, RowValue, TrinoType, TrinoValue } from '../types.js';
import { isArrayValue, isCharValue, isRowValue } from '../types.js';
import { arrayType, mapType, rowType, trinoValueKey } from '../sql/complex.js';
import { trimCharPadding } from '../sql/characters.js';
import { TrinoSqlError } from '../sql/errors.js';

interface Counter {
  readonly key: string | bigint;
  readonly id: string;
  readonly count: bigint;
}

const pairType = rowType([{ type: 'unknown' }, { type: 'bigint' }]);
const stateType = rowType([{ type: 'bigint' }, { type: 'bigint' }, { type: arrayType(pairType) }]);

// Space-Saving keeps counters in insertion order within each frequency.
export class FrequentAccumulator {
  private limit: number | undefined;
  private capacity = 0;
  private readonly counters = new Map<string, Counter>();
  private readonly frequencies = new Map<bigint, Map<string, Counter>>();
  private readonly keyType: 'bigint' | 'varchar';

  constructor(resultType: TrinoType) {
    this.keyType = resultType === 'map(varchar,bigint)' ? 'varchar' : 'bigint';
  }

  add(limit: TrinoValue, value: TrinoValue, capacity: TrinoValue): void {
    if (limit === null || value === null || capacity === null) return;
    if (this.limit === undefined) {
      if (typeof limit !== 'bigint' || limit < 2n) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'approx_most_frequent bucket count must be greater than one');
      }
      if (limit > 2147483647n || typeof capacity !== 'bigint' || capacity > 2147483647n || capacity < -2147483648n) {
        throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'integer overflow');
      }
      if (capacity < 1n) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Invalid histogram capacity');
      this.limit = Number(limit);
      this.capacity = Number(capacity);
    }
    const key = isCharValue(value) ? trimCharPadding(value.value) : value;
    if (typeof key !== 'string' && typeof key !== 'bigint') throw new Error('Invalid frequent value');
    this.offer(key, 1n);
  }

  private offer(key: string | bigint, increment: bigint): void {
    const id = trinoValueKey(key);
    const existing = this.counters.get(id);
    let count = existing?.count ?? 0n;
    if (existing === undefined && this.counters.size >= this.capacity) {
      let minimum: bigint | undefined;
      for (const frequency of this.frequencies.keys()) {
        if (minimum === undefined || frequency < minimum) minimum = frequency;
      }
      if (minimum === undefined) throw new Error('Invalid frequent histogram');
      const group = this.frequencies.get(minimum)!;
      const dropped = group.values().next().value as Counter;
      group.delete(dropped.id);
      if (group.size === 0) this.frequencies.delete(minimum);
      this.counters.delete(dropped.id);
      count = minimum;
    } else if (existing !== undefined) {
      const group = this.frequencies.get(existing.count)!;
      group.delete(id);
      if (group.size === 0) this.frequencies.delete(existing.count);
    }
    count += increment;
    const counter: Counter = { key, id, count };
    this.counters.set(id, counter);
    let group = this.frequencies.get(count);
    if (group === undefined) {
      group = new Map();
      this.frequencies.set(count, group);
    }
    group.set(id, counter);
  }

  private top(limit: number): Counter[] {
    const counts = [...this.frequencies.keys()].sort((a, b) => a > b ? -1 : a < b ? 1 : 0);
    const result: Counter[] = [];
    for (const count of counts) {
      for (const counter of this.frequencies.get(count)!.values()) {
        if (result.length === limit) return result;
        result.push(counter);
      }
    }
    return result;
  }

  serialize(): RowValue | null {
    if (this.limit === undefined) return null;
    return {
      kind: 'row', type: stateType, values: [
        BigInt(this.limit), BigInt(this.capacity),
        { kind: 'array', type: arrayType(pairType), values: this.top(this.limit).map(({ key, count }) => ({
          kind: 'row', type: pairType, values: [key, count],
        })) },
      ],
    };
  }

  merge(state: TrinoValue): void {
    if (state === null) return;
    if (!isRowValue(state) || typeof state.values[0] !== 'bigint' || typeof state.values[1] !== 'bigint'
      || !isArrayValue(state.values[2] ?? null)) throw new Error('Invalid frequent histogram state');
    const input = new FrequentAccumulator(this.keyType === 'varchar' ? 'map(varchar,bigint)' : 'map(bigint,bigint)');
    input.limit = Number(state.values[0]);
    input.capacity = Number(state.values[1]);
    const entries = state.values[2];
    if (!isArrayValue(entries)) throw new Error('Invalid frequent histogram entries');
    for (const entry of entries.values) {
      if (!isRowValue(entry)) throw new Error('Invalid frequent histogram entry');
      const key = entry.values[0], count = entry.values[1];
      if ((typeof key !== 'string' && typeof key !== 'bigint') || typeof count !== 'bigint') {
        throw new Error('Invalid frequent histogram counter');
      }
      if (count > 2147483647n || count < -2147483648n) {
        throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'integer overflow');
      }
      input.offer(key, count);
    }
    if (this.limit === undefined) {
      this.limit = input.limit;
      this.capacity = input.capacity;
      for (const [id, counter] of input.counters) this.counters.set(id, counter);
      for (const [count, group] of input.frequencies) this.frequencies.set(count, group);
    } else {
      for (const counter of input.top(this.capacity)) this.offer(counter.key, counter.count);
    }
  }

  result(): MapValue | null {
    if (this.limit === undefined) return null;
    return {
      kind: 'map', type: mapType(this.keyType, 'bigint'),
      entries: this.top(this.limit).map(({ key, count }) => [key, count]),
    };
  }
}
