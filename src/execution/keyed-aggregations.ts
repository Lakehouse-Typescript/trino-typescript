import type { ArrayTrinoType, ArrayValue, MapTrinoType, MapValue, RowValue, TrinoType, TrinoValue } from '../types.js';
import { isArrayValue, isMapValue, isRowValue } from '../types.js';
import { arrayType, parseComplexType, rowType, trinoGroupingValueKey } from '../sql/complex.js';
import { compareValues } from '../sql/evaluator.js';
import { TrinoSqlError } from '../sql/errors.js';

interface KeyValue {
  readonly key: TrinoValue;
  readonly value: TrinoValue;
}

const pairType = rowType([{ type: 'unknown' }, { type: 'unknown' }]);
const pairsType = arrayType(pairType);

function pair(key: TrinoValue, value: TrinoValue): RowValue {
  return { kind: 'row', type: pairType, values: [key, value] };
}

function stateRow(values: readonly TrinoValue[]): RowValue {
  return { kind: 'row', type: rowType(values.map(() => ({ type: 'unknown' }))), values };
}

export class ByAccumulator {
  private readonly heap: KeyValue[] = [];
  private limit: number | undefined;

  constructor(
    private readonly mode: 'min' | 'max',
    private readonly resultType: TrinoType,
    private readonly multiple: boolean,
  ) {
    if (!multiple) this.limit = 1;
  }

  add(value: TrinoValue, key: TrinoValue, count?: TrinoValue): void {
    if (key === null || this.multiple && count === null) return;
    if (this.limit === undefined) {
      const limit = typeof count === 'bigint' ? Number(count) : count;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Count must be between 1 and 10000');
      }
      this.limit = limit;
    }
    const entry = { key, value };
    if (this.heap.length < this.limit) {
      this.heap.push(entry);
      this.siftUp(this.heap.length - 1);
    } else if (this.compare(entry.key, this.heap[0]!.key) < 0) {
      this.heap[0] = entry;
      this.siftDown(0);
    }
  }

  private compare(left: TrinoValue, right: TrinoValue): number {
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
    const leftNaN = typeof left === 'number' && Number.isNaN(left);
    const rightNaN = typeof right === 'number' && Number.isNaN(right);
    if (leftNaN || rightNaN) return leftNaN === rightNaN ? 0 : leftNaN ? 1 : -1;
    if (isArrayValue(left) && isArrayValue(right) || isRowValue(left) && isRowValue(right)) {
      const length = Math.min(left.values.length, right.values.length);
      for (let index = 0; index < length; index++) {
        const order = this.compare(left.values[index] ?? null, right.values[index] ?? null);
        if (order !== 0) return order;
      }
      const order = left.values.length - right.values.length;
      return this.mode === 'min' ? order : -order;
    }
    const order = compareValues(left, right);
    return this.mode === 'min' ? order : -order;
  }

  private siftUp(start: number): void {
    let index = start;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.compare(this.heap[index]!.key, this.heap[parent]!.key) < 0) return;
      [this.heap[index], this.heap[parent]] = [this.heap[parent]!, this.heap[index]!];
      index = parent;
    }
  }

  private siftDown(start: number): void {
    let index = start;
    for (;;) {
      const left = index * 2 + 1;
      if (left >= this.heap.length) return;
      const right = left + 1;
      const worst = right < this.heap.length && this.compare(this.heap[right]!.key, this.heap[left]!.key) > 0
        ? right : left;
      if (this.compare(this.heap[worst]!.key, this.heap[index]!.key) < 0) return;
      [this.heap[index], this.heap[worst]] = [this.heap[worst]!, this.heap[index]!];
      index = worst;
    }
  }

  serialize(): RowValue {
    return stateRow([
      this.limit === undefined ? null : BigInt(this.limit),
      { kind: 'array', type: pairsType, values: this.heap.map(({ key, value }) => pair(key, value)) },
    ]);
  }

  merge(state: TrinoValue): void {
    if (state === null) return;
    if (!isRowValue(state) || !isArrayValue(state.values[1] ?? null)) throw new Error('Invalid by-aggregate state');
    const limit = state.values[0] ?? null;
    const entries = state.values[1] as ArrayValue;
    const restoreHeap = this.heap.length === 0;
    for (const entry of entries.values) {
      if (!isRowValue(entry)) throw new Error('Invalid by-aggregate entry');
      const key = entry.values[0] ?? null;
      const value = entry.values[1] ?? null;
      if (restoreHeap && this.heap.length > 0) {
        if (key === null || this.limit === undefined || this.heap.length >= this.limit) throw new Error('Invalid by-aggregate heap');
        this.heap.push({ key, value });
      } else {
        this.add(value, key, limit);
      }
    }
  }

  result(): TrinoValue {
    if (this.heap.length === 0) return null;
    if (!this.multiple) return this.heap[0]!.value;
    const values = [...this.heap].sort((left, right) => this.compare(left.key, right.key)).map((entry) => entry.value);
    return { kind: 'array', type: this.resultType as ArrayTrinoType, values };
  }
}

export class MapAccumulator {
  private readonly entries = new Map<string, { readonly key: TrinoValue; readonly values: TrinoValue[] }>();
  private readonly type: MapTrinoType;

  constructor(resultType: TrinoType, private readonly multiple: boolean, private readonly counts = false) {
    if (parseComplexType(resultType)?.kind !== 'map') throw new Error('Map aggregate requires a MAP result type');
    this.type = resultType as MapTrinoType;
  }

  add(key: TrinoValue, value: TrinoValue): void {
    if (key === null) return;
    const hash = trinoGroupingValueKey(key, this.entries.size);
    const entry = this.entries.get(hash);
    if (entry === undefined) this.entries.set(hash, { key, values: [value] });
    else if (this.counts) {
      const current = entry.values[0];
      if (typeof current !== 'bigint' || typeof value !== 'bigint') throw new Error('Invalid histogram count');
      entry.values[0] = current + value;
    }
    else if (this.multiple) entry.values.push(value);
  }

  addMap(value: TrinoValue): void {
    if (value === null) return;
    if (!isMapValue(value)) throw new Error('Map aggregate received a non-MAP value');
    for (const [key, item] of value.entries) this.add(key, item);
  }

  merge(value: TrinoValue): void {
    if (value === null) return;
    if (!isMapValue(value)) throw new Error('Invalid map aggregate state');
    for (const [key, item] of value.entries) {
      if (!this.multiple) this.add(key, item);
      else {
        if (!isArrayValue(item)) throw new Error('Invalid multimap aggregate state');
        for (const element of item.values) this.add(key, element);
      }
    }
  }

  result(): MapValue | null {
    if (this.entries.size === 0) return null;
    const descriptor = parseComplexType(this.type);
    if (descriptor?.kind !== 'map') throw new Error('Invalid map aggregate type');
    const entries = [...this.entries.values()].map(({ key, values }) => {
      const value: TrinoValue = this.multiple
        ? { kind: 'array', type: descriptor.valueType as ArrayTrinoType, values: [...values] }
        : values[0] ?? null;
      return [key, value] as const;
    });
    return { kind: 'map', type: this.type, entries };
  }
}
