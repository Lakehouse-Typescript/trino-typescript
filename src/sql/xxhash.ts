import type { JsonNode, TrinoType, TrinoValue } from '../types.js';
import {
  decimalTypeParameters, inferType, isArrayValue, isBingTileValue, isCharValue, isDecimalValue, isGeometryValue,
  isIntegerType, isIntervalValue, isJsonValue, isMapValue, isNumberValue,
  isRowValue, isTemporalValue, isVariantValue,
} from '../types.js';
import { trimCharPadding } from './characters.js';
import { parseComplexType } from './complex.js';
import { intervalTypeParameters } from './interval.js';
import { temporalEpochMilliseconds, temporalTypeParameters } from './temporal.js';
import { geometryBytes } from './geometry-io.js';
import { decodeVariant, type VariantNode } from './variant-codec.js';
import { canonicalVariantDecimal, exactVariantFloat } from './variant-key.js';

const mask = (1n << 64n) - 1n;
const prime1 = 0x9e3779b185ebca87n;
const prime2 = 0xc2b2ae3d27d4eb4fn;
const prime3 = 0x165667b19e3779f9n;
const prime4 = 0x85ebca77c2b2ae63n;
const prime5 = 0x27d4eb2f165667c5n;

function rotate(value: bigint, bits: bigint): bigint {
  const unsigned = value & mask;
  return ((unsigned << bits) | (unsigned >> (64n - bits))) & mask;
}

function hashRound(accumulator: bigint, lane: bigint): bigint {
  return (rotate(accumulator + lane * prime2, 31n) * prime1) & mask;
}

export function xxHash64(input: Buffer, seed = 0n): bigint {
  let offset = 0;
  let hash: bigint;
  if (input.length >= 32) {
    let a = (seed + prime1 + prime2) & mask;
    let b = (seed + prime2) & mask;
    let c = seed & mask;
    let d = (seed - prime1) & mask;
    while (offset <= input.length - 32) {
      a = hashRound(a, input.readBigUInt64LE(offset));
      b = hashRound(b, input.readBigUInt64LE(offset + 8));
      c = hashRound(c, input.readBigUInt64LE(offset + 16));
      d = hashRound(d, input.readBigUInt64LE(offset + 24));
      offset += 32;
    }
    hash = (rotate(a, 1n) + rotate(b, 7n) + rotate(c, 12n) + rotate(d, 18n)) & mask;
    for (const lane of [a, b, c, d]) {
      hash = ((hash ^ hashRound(0n, lane)) * prime1 + prime4) & mask;
    }
  } else {
    hash = (seed + prime5) & mask;
  }
  hash = (hash + BigInt(input.length)) & mask;
  while (offset <= input.length - 8) {
    hash ^= hashRound(0n, input.readBigUInt64LE(offset));
    hash = (rotate(hash, 27n) * prime1 + prime4) & mask;
    offset += 8;
  }
  if (offset <= input.length - 4) {
    hash ^= BigInt(input.readUInt32LE(offset)) * prime1;
    hash = (rotate(hash, 23n) * prime2 + prime3) & mask;
    offset += 4;
  }
  while (offset < input.length) {
    hash ^= BigInt(input[offset++]!) * prime5;
    hash = (rotate(hash, 11n) * prime1) & mask;
  }
  hash ^= hash >> 33n;
  hash = (hash * prime2) & mask;
  hash ^= hash >> 29n;
  hash = (hash * prime3) & mask;
  return (hash ^ (hash >> 32n)) & mask;
}

function hashLong(value: bigint, seed = 0n): bigint {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, value));
  return xxHash64(bytes, seed);
}

function mixLong(value: bigint): bigint {
  return (rotate(value * prime2, 31n) * prime1) & mask;
}

function javaLongHash(value: bigint): bigint {
  const bits = BigInt.asUintN(64, value);
  return BigInt.asIntN(32, bits ^ (bits >> 32n));
}

function javaBigDecimalHash(text: string): bigint {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) throw new Error('Invalid JSON number');
  const fraction = match[3] ?? '';
  let unscaled = BigInt(match[2]! + fraction);
  if (match[1] === '-') unscaled = -unscaled;
  let scale = fraction.length - Number(match[4] ?? 0);
  if (unscaled === 0n) scale = 0;
  else while (unscaled % 10n === 0n) { unscaled /= 10n; scale--; }
  const sign = unscaled < 0n ? -1 : 1;
  let magnitude = unscaled < 0n ? -unscaled : unscaled;
  const words: number[] = [];
  while (magnitude !== 0n) {
    words.push(Number(magnitude & 0xffff_ffffn));
    magnitude >>= 32n;
  }
  let integerHash = 0;
  for (const word of words.reverse()) integerHash = (Math.imul(integerHash, 31) + word) | 0;
  return BigInt.asIntN(32, BigInt(Math.imul(integerHash * sign, 31)) + BigInt(scale));
}

function jsonHash(node: JsonNode): bigint {
  switch (node.kind) {
    case 'null': return xxHash64(Buffer.from([0xf3, 0x02]));
    case 'boolean': return node.value ? 1231n : 1237n;
    case 'number': return javaBigDecimalHash(node.text);
    case 'string': return xxHash64(Buffer.from(node.value, 'utf8'));
    case 'array': return node.values.reduce((hash, item) => (31n * hash + jsonHash(item)) & mask, 1n);
    case 'object': return node.entries.reduce((hash, entry) =>
      (hash + hashLong(jsonHash(entry.value), xxHash64(Buffer.from(entry.key, 'utf8')))) & mask, 0n);
  }
}

function numberHash(value: Extract<TrinoValue, { kind: 'number' }>): bigint {
  if ('special' in value) {
    const header = value.special === 'NaN' ? 16385 : value.special === 'Infinity' ? 16386 : 49154;
    const bytes = Buffer.allocUnsafe(2);
    bytes.writeUInt16LE(header);
    return xxHash64(bytes);
  }
  const magnitude = value.unscaled < 0n ? -value.unscaled : value.unscaled;
  const header = (value.scale + 16384) | (value.unscaled < 0n ? 0x8000 : 0);
  const hex = magnitude === 0n ? '' : magnitude.toString(16).padStart(Math.ceil(magnitude.toString(16).length / 2) * 2, '0');
  const bytes = Buffer.allocUnsafe(2 + hex.length / 2);
  bytes.writeUInt16LE(header);
  if (hex.length > 0) bytes.write(hex, 2, 'hex');
  return xxHash64(bytes);
}

function temporalHash(value: Extract<TrinoValue, { kind: 'temporal' }>, hashCode: boolean): bigint {
  const parameters = temporalTypeParameters(value.type)!;
  if (parameters.kind === 'date') {
    const days = BigInt(Math.floor(temporalEpochMilliseconds(value) / 86_400_000));
    return hashCode ? mixLong(days) : hashLong(days);
  }
  const fraction = /\.(\d+)/.exec(value.value)?.[1] ?? '';
  const picos = BigInt(fraction.padEnd(12, '0'));
  if (parameters.kind === 'time') {
    const clock = /^(\d{2}):(\d{2}):(\d{2})/.exec(value.value)!;
    const seconds = BigInt(Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]));
    const time = seconds * 1_000_000_000_000n + picos;
    const units = parameters.withTimeZone && parameters.precision <= 9 ? time / 1000n : time;
    return hashCode ? mixLong(units) : hashLong(units);
  }
  const millis = BigInt(temporalEpochMilliseconds(value));
  if (parameters.withTimeZone) {
    if (parameters.precision <= 3) return hashCode ? mixLong(millis) : hashLong(millis);
    return hashLong(millis) ^ hashLong(picos % 1_000_000_000n);
  }
  const micros = (millis - ((millis % 1000n + 1000n) % 1000n)) * 1000n + picos / 1_000_000n;
  if (parameters.precision <= 6) return hashCode ? mixLong(micros) : hashLong(micros);
  return hashLong(micros) ^ hashLong(picos % 1_000_000n);
}

function typedHash(value: TrinoValue, type: TrinoType, hashCode: boolean): bigint {
  if (value === null) return 0n;
  if (type === 'unknown') type = inferType(value);
  if (isBingTileValue(value)) {
    const encoded = (BigInt(value.x) << 28n) + (BigInt(value.y) << 5n) + BigInt(value.zoom);
    return hashCode ? mixLong(encoded) : hashLong(encoded);
  }
  if (isGeometryValue(value)) return xxHash64(Buffer.from(geometryBytes(value)));
  if (isVariantValue(value)) return hashVariant(decodeVariant(value));
  if (isArrayValue(value)) {
    const descriptor = parseComplexType(type);
    const elementType = descriptor?.kind === 'array' ? descriptor.elementType : 'unknown';
    return value.values.reduce<bigint>((hash, item) => (31n * hash + typedHash(item, elementType, hashCode)) & mask, 0n);
  }
  if (isRowValue(value)) {
    const descriptor = parseComplexType(type);
    const fields = descriptor?.kind === 'row' ? descriptor.fields : [];
    return value.values.reduce<bigint>((hash, item, index) =>
      (31n * hash + typedHash(item, fields[index]?.type ?? 'unknown', true)) & mask, 1n);
  }
  if (isMapValue(value)) {
    const descriptor = parseComplexType(type);
    const keyType = descriptor?.kind === 'map' ? descriptor.keyType : 'unknown';
    const valueType = descriptor?.kind === 'map' ? descriptor.valueType : 'unknown';
    return value.entries.reduce((hash, [key, item]) =>
      (hash + (typedHash(key, keyType, hashCode) ^ typedHash(item, valueType, hashCode))) & mask, 0n);
  }
  if (isJsonValue(value)) return jsonHash(value.value);
  if (isTemporalValue(value)) return temporalHash(value, hashCode);
  if (isIntervalValue(value)) {
    const parameters = intervalTypeParameters(value.type)!;
    if (parameters.family === 'yearMonth') return hashCode ? mixLong(value.value) : hashLong(value.value);
    const fraction = (value.value % 1_000_000n + 1_000_000n) % 1_000_000n;
    const micros = (value.value - fraction) / 1_000_000n;
    if (parameters.fractionalSecondPrecision <= 6) return hashCode ? mixLong(micros) : hashLong(micros);
    return hashLong(micros) ^ hashLong(fraction);
  }
  if (isNumberValue(value)) return numberHash(value);
  if (isDecimalValue(value)) {
    if ((decimalTypeParameters(type)?.precision ?? value.precision) <= 18) {
      return hashCode ? mixLong(value.unscaled) : hashLong(value.unscaled);
    }
    return hashLong(value.unscaled >> 64n) ^ hashLong(value.unscaled);
  }
  if (typeof value === 'bigint' || (typeof value === 'number' && isIntegerType(type))) {
    const integer = BigInt(value);
    return hashCode ? mixLong(integer) : hashLong(integer);
  }
  if (typeof value === 'boolean') return hashLong(value ? 1n : 0n);
  if (typeof value === 'number' && (type === 'real' || type === 'double')) {
    const bytes = Buffer.allocUnsafe(type === 'real' ? 4 : 8);
    const normalized = value === 0 ? 0 : value;
    if (type === 'real') {
      if (Number.isNaN(normalized)) bytes.writeUInt32LE(0x7fc00000);
      else bytes.writeFloatLE(normalized);
      const bits = BigInt(bytes.readInt32LE());
      return hashCode ? mixLong(bits) : hashLong(bits);
    }
    if (Number.isNaN(normalized)) bytes.writeBigUInt64LE(0x7ff8000000000000n);
    else bytes.writeDoubleLE(normalized);
    const bits = bytes.readBigUInt64LE();
    return hashCode ? mixLong(bits) : xxHash64(bytes);
  }
  if (typeof value === 'string') {
    if (type === 'uuid') {
      const bytes = Buffer.from(value.replace(/-/g, ''), 'hex');
      return hashLong(bytes.readBigUInt64LE(0)) ^ hashLong(bytes.readBigUInt64LE(8));
    }
    return xxHash64(Buffer.from(value, 'utf8'));
  }
  if (isCharValue(value)) return xxHash64(Buffer.from(trimCharPadding(value.value), 'utf8'));
  if (value instanceof Uint8Array) return xxHash64(Buffer.from(value));
  throw new Error('Unsupported value for xxHash64');
}

export function trinoXxHash64(value: TrinoValue, type: TrinoType): bigint {
  return typedHash(value, type, false);
}

function hashVariant(root: VariantNode): bigint {
  let hash = prime5, length = 0n;
  function mix(value: bigint): void {
    const rounded = (rotate((value & mask) * prime2, 31n) * prime1) & mask;
    hash = (rotate(hash ^ rounded, 27n) * prime1 + prime4) & mask;
  }
  function add(value: bigint): void {
    length += 8n;
    mix(value);
  }
  function addBytes(bytes: Buffer): void {
    length += BigInt(bytes.length);
    mix(xxHash64(bytes));
  }
  function addDecimal(unscaled: bigint, scale: number): void {
    const [text, canonicalScale] = canonicalVariantDecimal(unscaled, scale);
    const value = BigInt(text);
    add(0n);
    if (canonicalScale !== 0) add(BigInt(canonicalScale));
    if (value >= -(1n << 63n) && value < (1n << 63n)) add(value);
    else {
      add(value >> 64n);
      add(value & mask);
    }
  }
  function visit(node: VariantNode): void {
    switch (node.kind) {
      case 'null': add(0n); add(0n); return;
      case 'boolean': add(1n); add(node.value ? 1n : 2n); return;
      case 'integer': add(2n); addDecimal(node.value, 0); return;
      case 'decimal': add(2n); addDecimal(node.value, node.scale); return;
      case 'float': {
        add(2n);
        if (Number.isNaN(node.value)) { add(4n); return; }
        if (!Number.isFinite(node.value)) { add(node.value > 0 ? 2n : 3n); return; }
        const exact = exactVariantFloat(node.value);
        if (exact !== undefined) { addDecimal(BigInt(exact[0]), exact[1]); return; }
        add(1n);
        const bytes = Buffer.allocUnsafe(8);
        bytes.writeDoubleLE(node.value);
        add(bytes.readBigUInt64LE());
        return;
      }
      case 'date': add(5n); add(node.value); return;
      case 'time': add(6n); add(node.value); return;
      case 'timestampUtcMicros': case 'timestampUtcNanos':
      case 'timestampMicros': case 'timestampNanos': {
        const utc = node.kind === 'timestampUtcMicros' || node.kind === 'timestampUtcNanos';
        const nanos = node.kind === 'timestampUtcNanos' || node.kind === 'timestampNanos';
        add(utc ? 7n : 8n);
        if (nanos && node.value % 1000n !== 0n) { add(1n); add(node.value); }
        else { add(0n); add(nanos ? node.value / 1000n : node.value); }
        return;
      }
      case 'binary': add(9n); addBytes(Buffer.from(node.value, 'base64')); return;
      case 'string': add(10n); addBytes(Buffer.from(node.value)); return;
      case 'uuid': add(11n); addBytes(Buffer.from(node.value.replace(/-/g, ''), 'hex')); return;
      case 'object':
        add(12n); add(BigInt(node.entries.length));
        for (const [key, value] of node.entries) { addBytes(Buffer.from(key)); visit(value); }
        return;
      case 'array':
        add(13n); add(BigInt(node.values.length));
        for (const value of node.values) visit(value);
        return;
    }
  }
  visit(root);
  hash = (hash + length) & mask;
  hash ^= hash >> 33n;
  hash = (hash * prime2) & mask;
  hash ^= hash >> 29n;
  hash = (hash * prime3) & mask;
  return (hash ^ (hash >> 32n)) & mask;
}
