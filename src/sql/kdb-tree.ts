import { isGeometryValue, isKdbTreeValue, type KdbNode, type KdbRectangle, type KdbTreeValue, type TrinoValue } from '../types.js';
import { TrinoSqlError } from './errors.js';
import { formatFloatingPointKey } from './floating-point.js';
import { readGeometry } from './geometry-io.js';

const maxSamples = 1_000_000;
const bits = new DataView(new ArrayBuffer(8));

function nextUp(value: number): number {
  if (Number.isNaN(value) || value === Infinity) return value;
  if (value === 0) return Number.MIN_VALUE;
  bits.setFloat64(0, value);
  bits.setBigUint64(0, bits.getBigUint64(0) + (value > 0 ? 1n : -1n));
  return bits.getFloat64(0);
}

function doubleText(value: number): string {
  if (value === Number.MIN_VALUE) return '4.9E-324';
  if (value === -Number.MIN_VALUE) return '-4.9E-324';
  return formatFloatingPointKey(value, false);
}

function rectangle(value: TrinoValue): KdbRectangle | null {
  if (!isGeometryValue(value)) throw new Error('Expected a geometry');
  const envelope = readGeometry(value).getEnvelopeInternal();
  if (envelope.isNull()) return null;
  return { xmin: envelope.getMinX(), ymin: envelope.getMinY(), xmax: envelope.getMaxX(), ymax: envelope.getMaxY() };
}

function mergeRectangle(a: KdbRectangle, b: KdbRectangle): KdbRectangle {
  return {
    xmin: Math.min(a.xmin, b.xmin), ymin: Math.min(a.ymin, b.ymin),
    xmax: Math.max(a.xmax, b.xmax), ymax: Math.max(a.ymax, b.ymax),
  };
}

function compareDouble(a: number, b: number): number {
  if (a === b) return Object.is(a, b) ? 0 : Object.is(a, -0) ? -1 : 1;
  if (Number.isNaN(a)) return 1;
  if (Number.isNaN(b)) return -1;
  return a < b ? -1 : 1;
}

function splitItems(items: readonly KdbRectangle[], extent: KdbRectangle, x: boolean):
  { left: readonly KdbRectangle[]; right: readonly KdbRectangle[]; leftExtent: KdbRectangle; rightExtent: KdbRectangle } | undefined {
  const key = x ? 'xmin' : 'ymin';
  const other = x ? 'ymin' : 'xmin';
  const sorted = [...items].sort((a, b) => compareDouble(a[key], b[key]) || compareDouble(a[other], b[other]));
  let index = Math.floor((sorted.length - 1) / 2);
  const middle = sorted[index]![key];
  while (index < sorted.length && sorted[index]![key] === middle) index++;
  if (index === sorted.length) return undefined;
  const split = (middle + sorted[index]![key]) / 2;
  if (!(extent[key] < split && split < extent[x ? 'xmax' : 'ymax'])) {
    throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Invalid spatial partition split');
  }
  return {
    left: sorted.slice(0, index), right: sorted.slice(index),
    leftExtent: { ...extent, [x ? 'xmax' : 'ymax']: split },
    rightExtent: { ...extent, [key]: split },
  };
}

function buildTree(items: readonly KdbRectangle[], extent: KdbRectangle, maxItems: number): KdbNode {
  let nextId = 0;
  const build = (values: readonly KdbRectangle[], bounds: KdbRectangle, depth: number): KdbNode => {
    if (values.length <= maxItems || depth === 10_000) return { extent: bounds, leafId: nextId++ };
    const xFirst = bounds.xmax - bounds.xmin >= bounds.ymax - bounds.ymin;
    const split = splitItems(values, bounds, xFirst) ?? splitItems(values, bounds, !xFirst);
    if (split === undefined) return { extent: bounds, leafId: nextId++ };
    return {
      extent: bounds,
      left: build(split.left, split.leftExtent, depth + 1),
      right: build(split.right, split.rightExtent, depth + 1),
    };
  };
  return build(items, extent, 0);
}

function extentJson(extent: KdbRectangle): string {
  const number = (value: number): string => Number.isFinite(value) ? doubleText(value) : JSON.stringify(String(value));
  return '{"xmin":' + number(extent.xmin) + ',"ymin":' + number(extent.ymin)
    + ',"xmax":' + number(extent.xmax) + ',"ymax":' + number(extent.ymax) + '}';
}

export function kdbTreeJson(root: KdbNode): string {
  const node = (value: KdbNode): string => '{"extent":' + extentJson(value.extent)
    + ('leafId' in value ? ',"leafId":' + value.leafId : ',"left":' + node(value.left) + ',"right":' + node(value.right)) + '}';
  return '{"root":' + node(root) + '}';
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid tree');
  return value as Record<string, unknown>;
}

function jsonDouble(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new Error('Invalid coordinate');
}

export function parseKdbTree(json: string): KdbTreeValue | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null) return null;
    const node = (input: unknown, depth: number): KdbNode => {
      if (depth > 1000) throw new Error('Tree is too deep');
      const value = object(input);
      const rawExtent = object(value.extent);
      const extent = {
        xmin: jsonDouble(rawExtent.xmin), ymin: jsonDouble(rawExtent.ymin),
        xmax: jsonDouble(rawExtent.xmax), ymax: jsonDouble(rawExtent.ymax),
      };
      if (!(extent.xmin <= extent.xmax && extent.ymin <= extent.ymax)) throw new Error('Invalid extent');
      if (value.leafId !== undefined && value.leafId !== null) {
        const id = typeof value.leafId === 'string' && /^\d+$/.test(value.leafId) ? Number(value.leafId) : value.leafId;
        if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id > 2147483647
          || value.left != null || value.right != null) throw new Error('Invalid leaf');
        return { extent, leafId: id };
      }
      return { extent, left: node(value.left, depth + 1), right: node(value.right, depth + 1) };
    };
    return { kind: 'kdbtree', root: node(object(parsed).root, 0) };
  } catch {
    throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Invalid JSON string for KDB tree');
  }
}

function intersects(a: KdbRectangle, b: KdbRectangle): boolean {
  return a.xmin <= b.xmax && a.xmax >= b.xmin && a.ymin <= b.ymax && a.ymax >= b.ymin;
}

export function spatialPartitionIds(tree: TrinoValue, geometry: TrinoValue, distance = 0): readonly bigint[] | null {
  if (!isKdbTreeValue(tree)) throw new Error('Expected a KDB tree');
  if (Number.isNaN(distance)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'distance is NaN');
  if (!Number.isFinite(distance)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'distance is infinite');
  if (distance < 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'distance is negative');
  const bounds = rectangle(geometry);
  if (bounds === null) return null;
  const query = distance === 0 ? bounds : {
    xmin: bounds.xmin - distance, ymin: bounds.ymin - distance,
    xmax: bounds.xmax + distance, ymax: bounds.ymax + distance,
  };
  const ids: bigint[] = [];
  const point = query.xmin === query.xmax && query.ymin === query.ymax;
  const stack: KdbNode[] = [tree.root];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!intersects(node.extent, query)) continue;
    if ('leafId' in node) {
      if (seen.has(node.leafId)) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Duplicate spatial partition ID');
      seen.add(node.leafId);
      if (!point || query.xmin < node.extent.xmax && query.ymin < node.extent.ymax) ids.push(BigInt(node.leafId));
    } else {
      stack.push(node.right, node.left);
    }
  }
  if (point && ids.length === 0 && seen.size > 0) {
    throw new TrinoSqlError('GENERIC_INTERNAL_ERROR',
      'Cannot find half-open partition extent for a point: (' + doubleText(query.xmin) + ', ' + doubleText(query.ymin) + ')');
  }
  return point ? ids.slice(0, 1) : ids;
}

interface PartitionState {
  count: number;
  partitionCount: number;
  extent: KdbRectangle;
  samples: KdbRectangle[];
}

export class SpatialPartitioningAccumulator {
  private state: PartitionState | undefined;
  private partitionCount = 100;

  setPartitionCount(count: number): void {
    this.partitionCount = count;
  }

  add(value: TrinoValue): void {
    if (value === null) return;
    const extent = rectangle(value);
    if (extent === null) return;
    if (this.state === undefined) {
      this.state = { count: 0, partitionCount: this.partitionCount, extent, samples: [] };
    } else {
      this.state.extent = mergeRectangle(this.state.extent, extent);
    }
    const state = this.state;
    if (state.samples.length <= maxSamples) state.samples.push(extent);
    else {
      const index = Math.floor(Math.random() * state.count);
      if (index < maxSamples) state.samples[index] = extent;
    }
    state.count++;
  }

  serialize(): Uint8Array | null {
    if (this.state === undefined) return null;
    const encoded = JSON.stringify(this.state, (_key, value: unknown) => {
      if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) return { $double: String(value), negativeZero: Object.is(value, -0) };
      return value;
    });
    return Uint8Array.from(Buffer.from(encoded));
  }

  merge(value: TrinoValue): void {
    if (value === null) return;
    if (!(value instanceof Uint8Array)) throw new Error('Invalid spatial partition state');
    const incoming = JSON.parse(Buffer.from(value).toString('utf8'), (_key, item: unknown) => {
      if (item !== null && typeof item === 'object' && '$double' in item) {
        const encoded = item as { $double: string; negativeZero: boolean };
        return encoded.negativeZero ? -0 : Number(encoded.$double);
      }
      return item;
    }) as PartitionState;
    if (this.state === undefined) {
      this.state = incoming;
      return;
    }
    const state = this.state;
    if (state.partitionCount !== incoming.partitionCount) throw new Error('Inconsistent spatial partition count');
    state.extent = mergeRectangle(state.extent, incoming.extent);
    const total = state.count + incoming.count;
    if (total <= maxSamples + 1) for (const sample of incoming.samples) state.samples.push(sample);
    else {
      const combined = [...state.samples, ...incoming.samples];
      const size = Math.min(maxSamples + 1, combined.length);
      for (let index = 0; index < size; index++) {
        const selected = index + Math.floor(Math.random() * (combined.length - index));
        [combined[index], combined[selected]] = [combined[selected]!, combined[index]!];
      }
      state.samples = combined.slice(0, size);
    }
    state.count = total;
  }

  result(): string | null {
    const state = this.state;
    if (state === undefined) return null;
    const extent = { ...state.extent, xmax: nextUp(state.extent.xmax), ymax: nextUp(state.extent.ymax) };
    return kdbTreeJson(buildTree(state.samples, extent, Math.ceil(state.samples.length / state.partitionCount)));
  }
}
