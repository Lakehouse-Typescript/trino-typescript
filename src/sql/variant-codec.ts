import { type VariantValue } from '../types.js';
import { TrinoSqlError } from './errors.js';

export type VariantNode =
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'integer'; readonly width: 1 | 2 | 4 | 8; readonly value: bigint }
  | { readonly kind: 'decimal'; readonly width: 4 | 8 | 16; readonly scale: number; readonly value: bigint }
  | { readonly kind: 'float'; readonly width: 4 | 8; readonly value: number }
  | { readonly kind: 'string' | 'uuid'; readonly value: string }
  | { readonly kind: 'binary'; readonly value: string }
  | { readonly kind: 'date' | 'time' | 'timestampMicros' | 'timestampUtcMicros' | 'timestampNanos' | 'timestampUtcNanos'; readonly value: bigint }
  | { readonly kind: 'array'; readonly values: readonly VariantNode[] }
  | { readonly kind: 'object'; readonly entries: readonly (readonly [string, VariantNode])[] };

const nullNode: VariantNode = { kind: 'null' };
const primitive = (type: number, body: Buffer = Buffer.alloc(0)): Buffer => Buffer.concat([Buffer.from([type << 2]), body]);

function offsetSize(value: number): number {
  return value > 0xffffff ? 4 : value > 0xffff ? 3 : value > 0xff ? 2 : 1;
}

function unsigned(value: number, size: number): Buffer {
  const result = Buffer.alloc(size);
  result.writeUIntLE(value, 0, size);
  return result;
}

function sortedNames(names: Iterable<string>): string[] {
  return [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function collectNames(node: VariantNode, names: Set<string>): void {
  if (node.kind === 'object') {
    for (const [name, value] of node.entries) {
      names.add(name);
      collectNames(value, names);
    }
  } else if (node.kind === 'array') {
    for (const value of node.values) collectNames(value, names);
  }
}

function metadataFor(names: readonly string[]): Buffer {
  if (names.length === 0) return Buffer.from([1, 0, 0]);
  const strings = names.map((name) => Buffer.from(name));
  const length = strings.reduce((total, name) => total + name.length, 0);
  const size = offsetSize(length);
  let position = 0;
  const offsets = [unsigned(0, size)];
  for (const name of strings) {
    position += name.length;
    offsets.push(unsigned(position, size));
  }
  return Buffer.concat([Buffer.from([0x11 | ((size - 1) << 6)]), unsigned(names.length, size), ...offsets, ...strings]);
}

function signedBytes(value: bigint, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  let bits = BigInt.asUintN(size * 8, value);
  for (let index = 0; index < size; index++) {
    bytes[index] = Number(bits & 255n);
    bits >>= 8n;
  }
  return bytes;
}

function encodeNode(node: VariantNode, ids: ReadonlyMap<string, number>): Buffer {
  switch (node.kind) {
    case 'null': return primitive(0);
    case 'boolean': return primitive(node.value ? 1 : 2);
    case 'integer': return primitive(({ 1: 3, 2: 4, 4: 5, 8: 6 })[node.width], signedBytes(node.value, node.width));
    case 'decimal': return primitive(({ 4: 8, 8: 9, 16: 10 })[node.width],
      Buffer.concat([Buffer.from([node.scale]), signedBytes(node.value, node.width)]));
    case 'float': {
      const bytes = Buffer.alloc(node.width);
      if (node.width === 4) bytes.writeFloatLE(node.value);
      else bytes.writeDoubleLE(node.value);
      return primitive(node.width === 4 ? 14 : 7, bytes);
    }
    case 'string': {
      const bytes = Buffer.from(node.value);
      return bytes.length <= 63 ? Buffer.concat([Buffer.from([(bytes.length << 2) | 1]), bytes])
        : primitive(16, Buffer.concat([unsigned(bytes.length, 4), bytes]));
    }
    case 'binary': {
      const bytes = Buffer.from(node.value, 'base64');
      return primitive(15, Buffer.concat([unsigned(bytes.length, 4), bytes]));
    }
    case 'uuid': return primitive(20, Buffer.from(node.value.replace(/-/g, ''), 'hex'));
    case 'date': return primitive(11, signedBytes(node.value, 4));
    case 'time': return primitive(17, signedBytes(node.value, 8));
    case 'timestampUtcMicros': return primitive(12, signedBytes(node.value, 8));
    case 'timestampMicros': return primitive(13, signedBytes(node.value, 8));
    case 'timestampUtcNanos': return primitive(18, signedBytes(node.value, 8));
    case 'timestampNanos': return primitive(19, signedBytes(node.value, 8));
    case 'array':
    case 'object': {
      const entries = node.kind === 'object' ? [...node.entries].sort(([a], [b]) => ids.get(a)! - ids.get(b)!) : undefined;
      const values = node.kind === 'array' ? node.values : entries!.map(([, value]) => value);
      const encoded = values.map((value) => encodeNode(value, ids));
      const total = encoded.reduce((sum, value) => sum + value.length, 0);
      const size = offsetSize(total), large = values.length > 255;
      const fieldIds = entries?.map(([key]) => ids.get(key)!) ?? [];
      const idSize = offsetSize(fieldIds.length === 0 ? 0 : fieldIds.reduce((max, id) => Math.max(max, id), 0));
      const header = node.kind === 'array' ? 3 | ((size - 1) << 2) | (large ? 16 : 0)
        : 2 | ((size - 1) << 2) | ((idSize - 1) << 4) | (large ? 64 : 0);
      const offsets = [unsigned(0, size)];
      let offset = 0;
      for (const value of encoded) {
        offset += value.length;
        offsets.push(unsigned(offset, size));
      }
      return Buffer.concat([Buffer.from([header]), unsigned(values.length, large ? 4 : 1),
        ...fieldIds.map((id) => unsigned(id, idSize)), ...offsets, ...encoded]);
    }
  }
}

export function encodeVariant(node: VariantNode): VariantValue {
  const names = new Set<string>();
  collectNames(node, names);
  const sorted = sortedNames(names);
  const ids = new Map(sorted.map((name, index) => [name, index]));
  return { kind: 'variant', metadata: metadataFor(sorted).toString('base64'), value: encodeNode(node, ids).toString('base64') };
}

function invalid(message = 'Invalid VARIANT binary encoding'): never {
  throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', message);
}

function requireRange(bytes: Buffer, offset: number, size: number): void {
  if (offset < 0 || size < 0 || offset + size > bytes.length) {
    invalid('Range [' + offset + ', ' + offset + ' + ' + size + ') out of bounds for length ' + bytes.length);
  }
}

function metadataHeader(bytes: Buffer): { readonly size: number; readonly count: number } {
  if (bytes.length < 3) return invalid('metadata is empty');
  const version = bytes[0]! & 15;
  if (version !== 1) return invalid('Unsupported metadata version: ' + version);
  const size = (bytes[0]! >>> 6) + 1;
  if (bytes.length < 1 + size) return invalid('metadata is too short for dictionary size');
  const unsignedCount = bytes.readUIntLE(1, size);
  const count = size === 4 ? unsignedCount | 0 : unsignedCount;
  if (count < 0) return invalid('Negative dictionary size: ' + count);
  if (1 + (count + 2) * size > bytes.length) return invalid('metadata is too short for dictionary offsets');
  return { size, count };
}

function validateValueHeader(bytes: Buffer): void {
  requireRange(bytes, 0, 1);
  const header = bytes[0]!;
  if ((header & 3) === 0 && header >>> 2 > 20) {
    invalid('Index ' + (header >>> 2) + ' out of bounds for length 21');
  }
}

function readUnsigned(bytes: Buffer, offset: number, size: number): number {
  if (size < 1 || size > 4) return invalid();
  requireRange(bytes, offset, size);
  return bytes.readUIntLE(offset, size);
}

function readSigned(bytes: Buffer, offset: number, size: number): bigint {
  requireRange(bytes, offset, size);
  let value = 0n;
  for (let index = size - 1; index >= 0; index--) value = (value << 8n) | BigInt(bytes[offset + index]!);
  return BigInt.asIntN(size * 8, value);
}

function dictionary(bytes: Buffer): string[] {
  const { size, count } = metadataHeader(bytes);
  const start = 1 + (count + 2) * size;
  const result: string[] = [];
  let previous = readUnsigned(bytes, 1 + size, size);
  for (let index = 0; index < count; index++) {
    const next = readUnsigned(bytes, 1 + (index + 2) * size, size);
    if (next < previous || start + next > bytes.length) return invalid();
    result.push(bytes.toString('utf8', start + previous, start + next));
    previous = next;
  }
  return result;
}

function decodeNode(bytes: Buffer, start: number, end: number, names: readonly string[], depth: number): VariantNode {
  if (depth > 1000 || start < 0 || start >= end || end > bytes.length) return invalid();
  const header = bytes[start]!;
  const basic = header & 3;
  if (basic === 1) {
    const length = header >>> 2;
    if (start + 1 + length > end) return invalid();
    return { kind: 'string', value: bytes.toString('utf8', start + 1, start + 1 + length) };
  }
  if (basic === 2 || basic === 3) {
    const object = basic === 2, large = (header & (object ? 64 : 16)) !== 0;
    const offsetSize = ((header >>> 2) & 3) + 1;
    const idSize = ((header >>> 4) & 3) + 1;
    const count = readUnsigned(bytes, start + 1, large ? 4 : 1);
    const idsStart = start + 1 + (large ? 4 : 1);
    const offsetsStart = idsStart + (object ? count * idSize : 0);
    const valuesStart = offsetsStart + (count + 1) * offsetSize;
    if (valuesStart > end || count > bytes.length) return invalid();
    const offsets = Array.from({ length: count + 1 }, (_, index) => readUnsigned(bytes, offsetsStart + index * offsetSize, offsetSize));
    const endOffset = offsets[count]!;
    if (valuesStart + endOffset > end) return invalid();
    if (!object) {
      const values = Array.from({ length: count }, (_, index) =>
        decodeNode(bytes, valuesStart + offsets[index]!, valuesStart + offsets[index + 1]!, names, depth + 1));
      return { kind: 'array', values };
    }
    const boundaries = [...offsets].sort((a, b) => a - b);
    const next = new Map<number, number>();
    for (let index = 0; index < boundaries.length - 1; index++) next.set(boundaries[index]!, boundaries[index + 1]!);
    const entries: (readonly [string, VariantNode])[] = [];
    for (let index = 0; index < count; index++) {
      const id = readUnsigned(bytes, idsStart + index * idSize, idSize), name = names[id];
      const offset = offsets[index]!, limit = next.get(offset);
      if (name === undefined || limit === undefined) return invalid();
      entries.push([name, decodeNode(bytes, valuesStart + offset, valuesStart + limit, names, depth + 1)]);
    }
    return { kind: 'object', entries };
  }
  const type = header >>> 2, at = start + 1;
  const requireBytes = (size: number): void => {
    if (at + size > end) {
      const width = size === 1 ? 1 : size === 2 ? 2 : size === 4 ? 4 : size === 8 ? 8 : size;
      invalid('Range [' + at + ', ' + at + ' + ' + width + ') out of bounds for length ' + end);
    }
  };
  if (type === 0) return nullNode;
  if (type === 1 || type === 2) return { kind: 'boolean', value: type === 1 };
  if (type >= 3 && type <= 6) {
    const width = ([1, 2, 4, 8] as const)[type - 3]!;
    requireBytes(width);
    return { kind: 'integer', width, value: readSigned(bytes, at, width) };
  }
  if (type === 7 || type === 14) {
    const width = type === 7 ? 8 : 4;
    requireBytes(width);
    return { kind: 'float', width, value: width === 8 ? bytes.readDoubleLE(at) : bytes.readFloatLE(at) };
  }
  if (type >= 8 && type <= 10) {
    const width = ([4, 8, 16] as const)[type - 8]!;
    requireBytes(1 + width);
    const scale = bytes[at]!;
    if (scale > 38) return invalid();
    return { kind: 'decimal', width, scale, value: readSigned(bytes, at + 1, width) };
  }
  if (type === 11 || type === 12 || type === 13 || type === 17 || type === 18 || type === 19) {
    const width = type === 11 ? 4 : 8;
    requireBytes(width);
    const kind = ({ 11: 'date', 12: 'timestampUtcMicros', 13: 'timestampMicros', 17: 'time', 18: 'timestampUtcNanos',
      19: 'timestampNanos' } as const)[type as 11 | 12 | 13 | 17 | 18 | 19];
    return { kind, value: readSigned(bytes, at, width) };
  }
  if (type === 15 || type === 16) {
    requireBytes(4);
    const length = readUnsigned(bytes, at, 4);
    requireBytes(4 + length);
    const data = bytes.subarray(at + 4, at + 4 + length);
    return type === 15 ? { kind: 'binary', value: data.toString('base64') } : { kind: 'string', value: data.toString('utf8') };
  }
  if (type === 20) {
    requireBytes(16);
    const hex = bytes.subarray(at, at + 16).toString('hex');
    return { kind: 'uuid', value: hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20) };
  }
  return invalid();
}

export function decodeVariant(value: VariantValue): VariantNode {
  const metadata = Buffer.from(value.metadata, 'base64'), data = Buffer.from(value.value, 'base64');
  return decodeNode(data, 0, data.length, dictionary(metadata), 0);
}

export function variantFromBinary(metadata: Uint8Array, value: Uint8Array): VariantValue {
  const dictionary = Buffer.from(metadata), data = Buffer.from(value);
  const { count } = metadataHeader(dictionary);
  validateValueHeader(data);
  const container = (data[0]! & 3) >= 2;
  return {
    kind: 'variant',
    metadata: container && count !== 0 ? dictionary.toString('base64') : 'AQAA',
    value: data.toString('base64'),
  };
}

export function variantIsNull(value: VariantValue): boolean {
  return Buffer.from(value.value, 'base64')[0] === 0;
}

export function variantNodeType(node: VariantNode): string {
  switch (node.kind) {
    case 'null': return 'null';
    case 'boolean': return node.value ? 'boolean_true' : 'boolean_false';
    case 'integer': return 'int' + node.width * 8;
    case 'decimal': return 'decimal' + node.width;
    case 'float': return node.width === 4 ? 'float' : 'double';
    case 'binary': return 'binary';
    case 'string': return 'string';
    case 'uuid': return 'uuid';
    case 'date': return 'date';
    case 'time': return 'time_ntz_micros';
    case 'timestampMicros': return 'timestamp_ntz_micros';
    case 'timestampUtcMicros': return 'timestamp_utc_micros';
    case 'timestampNanos': return 'timestamp_ntz_nanos';
    case 'timestampUtcNanos': return 'timestamp_utc_nanos';
    case 'array': return 'array';
    case 'object': return 'object';
  }
}

export function variantChild(value: VariantValue, index: number): VariantValue {
  const data = Buffer.from(value.value, 'base64');
  validateValueHeader(data);
  const header = data[0]!, basic = header & 3;
  if (basic !== 2 && basic !== 3) return invalid();
  const object = basic === 2, large = (header & (object ? 64 : 16)) !== 0;
  const offsetSize = ((header >>> 2) & 3) + 1, idSize = ((header >>> 4) & 3) + 1;
  const count = readUnsigned(data, 1, large ? 4 : 1);
  if (index < 0 || index >= count) return invalid();
  const offsetsStart = 1 + (large ? 4 : 1) + (object ? count * idSize : 0);
  const valuesStart = offsetsStart + (count + 1) * offsetSize;
  const offset = readUnsigned(data, offsetsStart + index * offsetSize, offsetSize);
  let end = readUnsigned(data, offsetsStart + count * offsetSize, offsetSize);
  if (object) {
    for (let position = 0; position < count; position++) {
      const candidate = readUnsigned(data, offsetsStart + position * offsetSize, offsetSize);
      if (candidate > offset && candidate < end) end = candidate;
    }
  } else {
    end = readUnsigned(data, offsetsStart + (index + 1) * offsetSize, offsetSize);
  }
  requireRange(data, valuesStart + offset, end - offset);
  const child = data.subarray(valuesStart + offset, valuesStart + end);
  validateValueHeader(child);
  return {
    kind: 'variant',
    metadata: (child[0]! & 3) >= 2 ? value.metadata : 'AQAA',
    value: child.toString('base64'),
  };
}
