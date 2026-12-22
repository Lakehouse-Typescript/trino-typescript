import type { JsonNode, JsonValue, TemporalTrinoType, TrinoType, TrinoValue, VariantValue } from '../types.js';
import {
  characterTypeParameters, decimalTypeParameters, isArrayValue, isDecimalValue, isIntegerType, isJsonValue,
  isMapValue, isRowValue, isTemporalValue, isVariantValue,
} from '../types.js';
import { codePointLength } from './characters.js';
import { coerceNestedValue, parseComplexType } from './complex.js';
import { createDecimalValue, decimalToString } from './decimal.js';
import { TrinoSqlError } from './errors.js';
import { formatFloatingPointCast, formatFloatingPointKey } from './floating-point.js';
import { jsonValueFromNode } from './json.js';
import { temporalEpochMilliseconds, temporalTypeParameters, temporalValue } from './temporal.js';
import { decodeVariant, encodeVariant, variantChild, variantNodeType, type VariantNode } from './variant-codec.js';

function digits(value: bigint): number {
  return (value < 0n ? -value : value).toString().length;
}

function decimalText(value: bigint, scale: number): string {
  const absolute = (value < 0n ? -value : value).toString();
  const exponent = absolute.length - scale - 1;
  if (exponent < -6) return (value < 0n ? '-' : '') + absolute[0]!
    + (absolute.length > 1 ? '.' + absolute.slice(1) : '') + 'E' + exponent;
  return decimalToString({ kind: 'decimal', unscaled: value, precision: Math.max(1, digits(value), scale), scale });
}

export function canCastVariantType(type: TrinoType): boolean {
  const complex = parseComplexType(type);
  if (complex?.kind === 'array') return canCastVariantType(complex.elementType);
  if (complex?.kind === 'map') return characterTypeParameters(complex.keyType)?.kind === 'varchar'
    && canCastVariantType(complex.valueType);
  if (complex?.kind === 'row') return complex.fields.every((field) => canCastVariantType(field.type));
  if (isIntegerType(type) || decimalTypeParameters(type) !== undefined || type === 'real' || type === 'double'
    || type === 'boolean' || type === 'json' || type === 'uuid' || type === 'varbinary' || type === 'variant'
    || type === 'unknown' || characterTypeParameters(type)?.kind === 'varchar') return true;
  const temporal = temporalTypeParameters(type);
  return temporal !== undefined && (!temporal.withTimeZone || temporal.kind === 'timestamp');
}

function jsonNode(node: JsonNode): VariantNode {
  switch (node.kind) {
    case 'null': return { kind: 'null' };
    case 'boolean': return node;
    case 'string': return node;
    case 'number': {
      if (node.floating || /[.eE]/.test(node.text)) return { kind: 'float', width: 8, value: node.negativeZero ? -0
        : !node.floating && Object.is(Number(node.text), -0) ? 0 : Number(node.text) };
      const value = BigInt(node.text);
      if (value >= -2147483648n && value <= 2147483647n) return { kind: 'integer', width: 4, value };
      if (value >= -(1n << 63n) && value < (1n << 63n)) return { kind: 'integer', width: 8, value };
      if (value < -(1n << 127n) || value >= (1n << 127n)) {
        throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'BigInteger out of Int128 range');
      }
      return { kind: 'decimal', width: 16, scale: 0, value };
    }
    case 'array': return { kind: 'array', values: node.values.map(jsonNode) };
    case 'object': {
      const seen = new Set<string>();
      return { kind: 'object', entries: node.entries.map(({ key, value }) => {
        if (seen.has(key)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Duplicate map keys are not allowed');
        seen.add(key);
        return [key, jsonNode(value)] as const;
      }) };
    }
  }
}

function temporalNode(value: Extract<TrinoValue, { kind: 'temporal' }>): VariantNode {
  const type = temporalTypeParameters(value.type)!;
  if (type.kind === 'date') {
    return { kind: 'date', value: BigInt(Math.floor(temporalEpochMilliseconds(value) / 86_400_000)) };
  }
  const fraction = /\.(\d+)/.exec(value.value)?.[1] ?? '';
  if (type.kind === 'time') {
    const parts = /^(\d{2}):(\d{2}):(\d{2})/.exec(value.value)!;
    const seconds = Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
    return { kind: 'time', value: BigInt(seconds) * 1_000_000n + BigInt(fraction.padEnd(6, '0').slice(0, 6)) };
  }
  const millis = temporalEpochMilliseconds(value);
  const seconds = BigInt(Math.floor(millis / 1000));
  const nanos = type.precision > 6;
  const scale = nanos ? 9 : 6;
  const fractionValue = BigInt(fraction.padEnd(scale, '0').slice(0, scale));
  const kind = type.withTimeZone
    ? nanos ? 'timestampUtcNanos' : 'timestampUtcMicros'
    : nanos ? 'timestampNanos' : 'timestampMicros';
  return { kind, value: seconds * 10n ** BigInt(scale) + fractionValue };
}

function sqlNode(value: TrinoValue, type: TrinoType, nested: boolean): VariantNode {
  if (value === null) return { kind: 'null' };
  if (isVariantValue(value)) return decodeVariant(value);
  if (isJsonValue(value)) return jsonNode(value.value);
  const complex = parseComplexType(type);
  if (complex?.kind === 'array' && isArrayValue(value)) {
    return { kind: 'array', values: value.values.map((item) => sqlNode(item, complex.elementType, true)) };
  }
  if (complex?.kind === 'map' && isMapValue(value)) {
    return { kind: 'object', entries: value.entries.map(([key, item]) => [String(key), sqlNode(item, complex.valueType, true)] as const) };
  }
  if (complex?.kind === 'row' && isRowValue(value)) {
    if (complex.fields.some((field) => field.name === undefined)) {
      throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Cannot cast ROW with anonymous fields to VARIANT');
    }
    return { kind: 'object', entries: complex.fields.map((field, index) =>
      [field.name!, sqlNode(value.values[index] ?? null, field.type, true)] as const) };
  }
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  if (isIntegerType(type) && (typeof value === 'number' || typeof value === 'bigint')) {
    const width = ({ tinyint: 1, smallint: 2, integer: 4, bigint: 8 } as const)[type];
    return { kind: 'integer', width, value: BigInt(value) };
  }
  const decimal = decimalTypeParameters(type);
  if (decimal !== undefined && isDecimalValue(value)) {
    const width = nested ? decimal.precision <= 18 ? 8 : 16 : digits(value.unscaled) <= 9 ? 4 : digits(value.unscaled) <= 18 ? 8 : 16;
    return { kind: 'decimal', width, scale: value.scale, value: value.unscaled };
  }
  if ((type === 'real' || type === 'double') && typeof value === 'number') {
    return { kind: 'float', width: type === 'real' ? 4 : 8, value };
  }
  if (isTemporalValue(value)) return temporalNode(value);
  if (value instanceof Uint8Array && type === 'varbinary') return { kind: 'binary', value: Buffer.from(value).toString('base64') };
  if (typeof value === 'string') return { kind: type === 'uuid' ? 'uuid' : 'string', value };
  throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Cannot cast ' + type.toUpperCase() + ' to VARIANT');
}

export function variantFromSql(value: TrinoValue, type: TrinoType): VariantValue {
  return encodeVariant(sqlNode(value, type, false));
}

function floorDiv(value: bigint, divisor: bigint): readonly [bigint, bigint] {
  const remainder = ((value % divisor) + divisor) % divisor;
  return [(value - remainder) / divisor, remainder];
}

function temporalText(node: Extract<VariantNode, { kind: 'date' | 'time' | 'timestampMicros' | 'timestampUtcMicros' | 'timestampNanos' | 'timestampUtcNanos' }>): string {
  if (node.kind === 'date') return new Date(Number(node.value) * 86_400_000).toISOString().slice(0, 10);
  if (node.kind === 'time') {
    const seconds = node.value / 1_000_000n;
    const fraction = (node.value % 1_000_000n).toString().padStart(6, '0');
    const part = (number: bigint): string => number.toString().padStart(2, '0');
    return part(seconds / 3600n) + ':' + part(seconds / 60n % 60n) + ':' + part(seconds % 60n) + '.' + fraction;
  }
  const nanos = node.kind === 'timestampNanos' || node.kind === 'timestampUtcNanos';
  const scale = nanos ? 9 : 6;
  const [seconds, fraction] = floorDiv(node.value, 10n ** BigInt(scale));
  const date = new Date(Number(seconds) * 1000).toISOString().slice(0, 19).replace('T', ' ');
  return date + '.' + fraction.toString().padStart(scale, '0')
    + (node.kind === 'timestampUtcMicros' || node.kind === 'timestampUtcNanos' ? ' UTC' : '');
}

function isTemporalNode(node: VariantNode): node is Extract<VariantNode, { kind: 'date' | 'time' | 'timestampMicros' | 'timestampUtcMicros' | 'timestampNanos' | 'timestampUtcNanos' }> {
  return node.kind === 'date' || node.kind === 'time' || node.kind.startsWith('timestamp');
}

function nodeJson(node: VariantNode): JsonNode {
  switch (node.kind) {
    case 'null': return node;
    case 'boolean': return node;
    case 'integer': return { kind: 'number', text: node.value.toString() };
    case 'decimal': return { kind: 'number', text: decimalText(node.value, node.scale) };
    case 'float': return Number.isFinite(node.value)
      ? { kind: 'number', text: formatFloatingPointKey(node.value, node.width === 4) }
      : { kind: 'string', value: String(node.value) };
    case 'string': case 'uuid': return { kind: 'string', value: node.value };
    case 'binary': return { kind: 'string', value: node.value };
    case 'array': return { kind: 'array', values: node.values.map(nodeJson) };
    case 'object': return { kind: 'object', entries: node.entries.map(([key, value]) => ({ key, value: nodeJson(value) })) };
    default: return { kind: 'string', value: temporalText(node) };
  }
}

export function variantJson(value: VariantValue): JsonValue {
  return jsonValueFromNode(nodeJson(decodeVariant(value)));
}

type Cast = (value: TrinoValue, target: TrinoType, source: TrinoType) => TrinoValue;

function unsupported(node: VariantNode, target: TrinoType): never {
  const name = variantNodeType(node).toUpperCase();
  throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Unsupported VARIANT primitive type for cast to '
    + target.toUpperCase() + ': ' + name);
}

function nodeToSql(node: VariantNode, type: TrinoType, cast: Cast, nested: boolean): TrinoValue {
  if (type === 'variant') return encodeVariant(node);
  if (type === 'json') return jsonValueFromNode(nodeJson(node));
  const complex = parseComplexType(type);
  if (node.kind === 'null') {
    if (!nested && complex?.kind === 'map') return coerceNestedValue([], type);
    if (!nested && complex?.kind === 'row') throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Position is null');
    return null;
  }
  if (complex !== undefined) {
    if (complex.kind === 'array') {
      if (node.kind !== 'array') throw new TrinoSqlError(nested ? 'INVALID_CAST_ARGUMENT' : 'GENERIC_INTERNAL_ERROR',
        nested ? 'Expected a variant array, but got ' + basicType(node) : 'Expected basic ARRAY but got ' + basicType(node));
      return coerceNestedValue(node.values.map((value) => nodeToSql(value, complex.elementType, cast, true)), type);
    }
    if (node.kind !== 'object') {
      throw new TrinoSqlError('INVALID_CAST_ARGUMENT', (complex.kind === 'map' ? 'Expected a variant object, but got ' : 'Expected an object, but got ') + basicType(node));
    }
    if (complex.kind === 'map') {
      return coerceNestedValue(node.entries.map(([key, value]) => [nodeToSql({ kind: 'string', value: key }, complex.keyType, cast, true),
        nodeToSql(value, complex.valueType, cast, true)] as const), type);
    }
    if (complex.fields[0]?.name === undefined || complex.fields.some((field) => field.name === undefined)) {
      throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Cannot cast VARIANT object to anonymous row type. Row fields must have names.');
    }
    const values: TrinoValue[] = complex.fields.map(() => null);
    const written = new Set<number>();
    for (const [key, value] of node.entries) {
      const name = key.toLowerCase();
      const index = complex.fields.findIndex((field) => field.name === name);
      if (index < 0) continue;
      if (written.has(index)) throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Duplicate field: ' + name);
      written.add(index);
      values[index] = nodeToSql(value, complex.fields[index]!.type, cast, true);
    }
    return coerceNestedValue(values, type);
  }
  if (characterTypeParameters(type)?.kind === 'varchar') {
    let text: string;
    switch (node.kind) {
      case 'string': case 'uuid': text = node.value; break;
      case 'boolean': text = String(node.value); break;
      case 'integer': text = node.value.toString(); break;
      case 'decimal': text = decimalText(node.value, node.scale); break;
      case 'float': text = formatFloatingPointCast(node.value, false); break;
      case 'date': case 'time': case 'timestampMicros': case 'timestampUtcMicros':
      case 'timestampNanos': case 'timestampUtcNanos': text = temporalText(node); break;
      default: return unsupported(node, type);
    }
    const length = characterTypeParameters(type)?.length;
    if (nested && length !== undefined && codePointLength(text) > length) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Character count exceeds length limit ' + length + ': base64:' + Buffer.from(text).toString('base64'));
    }
    return nested ? text : cast(text, type, 'varchar');
  }
  if (type === 'varbinary') {
    if (node.kind !== 'binary') return unsupported(node, type);
    return Uint8Array.from(Buffer.from(node.value, 'base64'));
  }
  if (type === 'uuid') {
    if (node.kind !== 'uuid' && node.kind !== 'string') return unsupported(node, type);
    return cast(node.value, type, 'varchar');
  }
  const temporal = temporalTypeParameters(type);
  if (temporal !== undefined) {
    if (node.kind === 'string') {
      let text = node.value;
      if (temporal.kind === 'timestamp') {
        if (/^\d{4}-\d{2}-\d{2}$/.test(text)) text += ' 00:00:00';
        const zone = /(?:\s+(?:UTC|GMT|UT|[A-Za-z][A-Za-z0-9_./+-]*)|\s*(?:Z|[+-]\d{2}:\d{2}))$/i;
        if (temporal.withTimeZone) {
          if (!zone.test(text)) text += ' UTC';
        } else {
          text = text.replace(zone, '');
        }
      }
      return cast(text, type, 'varchar');
    }
    if (!isTemporalNode(node)) return unsupported(node, type);
    const isTimestamp = node.kind.startsWith('timestamp');
    if (node.kind === 'time' && temporal.kind !== 'time' || node.kind === 'date' && temporal.kind === 'time') {
      return unsupported(node, type);
    }
    const text = temporalText(node).replace(/ UTC$/, '');
    if (temporal.kind === 'date') return temporalValue(isTimestamp ? text.slice(0, 10) : text, 'date');
    if (temporal.kind === 'time') {
      const clock = isTimestamp ? text.slice(11) : text;
      return temporalValue(clock, type as TemporalTrinoType);
    }
    const timestamp = node.kind === 'date' ? text + ' 00:00:00' : text;
    return temporalValue(timestamp + (temporal.withTimeZone ? ' UTC' : ''), type as TemporalTrinoType);
  }
  const decimal = decimalTypeParameters(type);
  if (decimal !== undefined) {
    if (node.kind !== 'string' && node.kind !== 'boolean' && node.kind !== 'integer'
      && node.kind !== 'decimal' && node.kind !== 'float') return unsupported(node, type);
    const input = node.kind === 'decimal'
      ? createDecimalValue(node.value, Math.max(digits(node.value), node.scale, 1), node.scale) : node.value;
    try {
      if (typeof input === 'string' && input.trim() !== input) throw new Error('Invalid decimal');
      return cast(input, type, node.kind === 'string' ? 'varchar' : node.kind === 'boolean' ? 'boolean' : 'double');
    } catch {
      throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Cannot cast input variant to ' + type.toUpperCase());
    }
  }
  if (node.kind === 'float' && !Number.isFinite(node.value) && !Number.isNaN(node.value) && isIntegerType(type)) {
    throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Cannot cast ' + String(node.value) + ' to ' + type);
  }
  if (node.kind === 'string') return cast(node.value, type, 'varchar');
  if (node.kind === 'boolean') return cast(node.value, type, 'boolean');
  if (node.kind === 'integer') return cast(node.value, type, 'bigint');
  if (node.kind === 'decimal') {
    if (isIntegerType(type) && node.value % (10n ** BigInt(node.scale)) !== 0n) {
      throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Out of range for ' + type + ': ' + decimalText(node.value, node.scale));
    }
    const value = createDecimalValue(node.value, Math.max(digits(node.value), node.scale, 1), node.scale);
    return cast(value, type, 'decimal(' + value.precision + ',' + value.scale + ')' as TrinoType);
  }
  if (node.kind === 'float') return cast(node.value, type, node.width === 4 ? 'real' : 'double');
  return unsupported(node, type);
}

function basicType(node: VariantNode): string {
  return node.kind === 'array' || node.kind === 'object' ? node.kind.toUpperCase() : 'PRIMITIVE';
}

export function variantToSql(value: VariantValue, type: TrinoType, cast: Cast): TrinoValue {
  return nodeToSql(decodeVariant(value), type, cast, false);
}

export function variantSubscript(value: VariantValue, index: TrinoValue): VariantValue | null {
  if (index === null) return null;
  const node = decodeVariant(value);
  if (typeof index === 'string') {
    if (node.kind !== 'object') throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'VARIANT value is ' + variantNodeType(node) + ', not an object');
    const position = node.entries.findIndex(([name]) => name === index);
    return position < 0 ? null : variantChild(value, position);
  }
  if (typeof index !== 'number' && typeof index !== 'bigint') throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid VARIANT subscript');
  if (node.kind !== 'array') throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'VARIANT value is ' + variantNodeType(node) + ', not an array');
  const position = BigInt(index);
  if (position === 0n) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'VARIANT array indices start at 1');
  if (position < 0n) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'VARIANT array subscript is negative: ' + position);
  if (position > BigInt(node.values.length)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT',
    'VARIANT array subscript must be less than or equal to array length: ' + position + ' > ' + node.values.length);
  return variantChild(value, Number(position) - 1);
}
