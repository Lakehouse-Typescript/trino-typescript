import type {
  ArrayTrinoType,
  ArrayValue,
  MapTrinoType,
  MapValue,
  RowTrinoType,
  RowValue,
  TrinoType,
  TrinoValue,
} from '../types.js';
import {
  charType,
  characterTypeParameters,
  commonCharacterType,
  commonIntegerType,
  decimalTypeParameters,
  integerDecimalPrecision,
  isArrayValue,
  isBingTileValue,
  isColorValue,
  isCharValue,
  isCharacterType,
  isDecimalValue,
  isGeometryValue,
  isIntegerType,
  isIntervalValue,
  isJsonValue,
  isMapValue,
  isNumberValue,
  isRowValue,
  isTemporalValue,
  isVariantValue,
  decimalType,
  varcharType,
} from '../types.js';
import { variantContainsNaN, variantKey } from './variant-key.js';
import { geometryBytes } from './geometry-io.js';
import { codePointLength, compareText, MAX_CHAR_LENGTH, MAX_VARCHAR_LENGTH, normalizeCharacterValue, trimCharPadding } from './characters.js';
import { TrinoSqlError } from './errors.js';
import {
  decimalCanonicalString,
  decimalCommonType,
  decimalFromString,
  decimalRescale,
  decimalToString,
} from './decimal.js';
import { numberCanonicalString, numberFromString, numberToDouble } from './number.js';
import { jsonFormat, jsonNodeKey, jsonValueFromSqlValue, parseJsonText } from './json.js';
import { binaryKey, checkedInteger, normalizeUuid, uuidFromBytes } from './primitives.js';
import { commonTemporalType, formatTemporalValue, isTemporalType, temporalComparisonKey, temporalValue } from './temporal.js';
import {
  castInterval,
  commonIntervalType,
  intervalToString,
  intervalTypeFromParts,
  intervalTypeParameters,
  isIntervalType,
  type IntervalUnit,
} from './interval.js';

export type ComplexTypeDescriptor =
  | { readonly kind: 'array'; readonly elementType: TrinoType }
  | { readonly kind: 'map'; readonly keyType: TrinoType; readonly valueType: TrinoType }
  | { readonly kind: 'row'; readonly fields: readonly RowTypeField[] };

export interface RowTypeField {
  readonly name?: string;
  readonly type: TrinoType;
}

export function arrayType(elementType: TrinoType): ArrayTrinoType {
  return ('array(' + elementType + ')') as ArrayTrinoType;
}

export function mapType(keyType: TrinoType, valueType: TrinoType): MapTrinoType {
  return ('map(' + keyType + ',' + valueType + ')') as MapTrinoType;
}

export function rowType(fields: readonly RowTypeField[]): RowTrinoType {
  return ('row(' + fields.map((field) => {
    const name = field.name === undefined ? '' : quoteIdentifier(field.name) + ' ';
    return name + field.type;
  }).join(',') + ')') as RowTrinoType;
}

export function parseComplexType(type: TrinoType): ComplexTypeDescriptor | undefined {
  const normalizedType = type.toLowerCase();
  if (!normalizedType.startsWith('array(') && !normalizedType.startsWith('map(') && !normalizedType.startsWith('row(')) return undefined;
  const parser = new TypeStringParser(type);
  const parsed = parser.parseComplexDescriptor();
  parser.skipWhitespace();
  if (!parser.isDone()) throw new Error('Invalid nested type ' + type);
  return parsed;
}

class TypeStringParser {
  #position = 0;

  constructor(private readonly source: string) {}

  isDone(): boolean {
    return this.#position >= this.source.length;
  }

  skipWhitespace(): void {
    while (/\s/.test(this.source[this.#position] ?? '')) this.#position++;
  }

  parseType(): TrinoType {
    this.skipWhitespace();
    const start = this.#position;
    const name = this.readWord().toLowerCase();
    if (name.length === 0) throw new Error('Invalid nested type ' + this.source);
    if (name === 'array') {
      this.expect('(');
      const elementType = this.parseType();
      this.expect(')');
      return arrayType(elementType);
    }
    if (name === 'map') {
      this.expect('(');
      const keyType = this.parseType();
      this.expect(',');
      const valueType = this.parseType();
      this.expect(')');
      return mapType(keyType, valueType);
    }
    if (name === 'row') {
      this.expect('(');
      const fields: RowTypeField[] = [];
      if (!this.consume(')')) {
        do fields.push(this.parseRowField()); while (this.consume(','));
        this.expect(')');
      }
      return rowType(fields);
    }
    if (name === 'varchar' || name === 'char') {
      const hasLength = this.consume('(');
      const length = hasLength ? this.readInteger() : name === 'char' ? 1 : undefined;
      if (hasLength) this.expect(')');
      const maximum = name === 'char' ? MAX_CHAR_LENGTH : MAX_VARCHAR_LENGTH;
      if (length !== undefined && length > maximum) throw new Error('Invalid nested type ' + this.source);
      return name === 'char' ? charType(length ?? 1) : varcharType(length);
    }
    if (name === 'decimal') {
      this.expect('(');
      const precision = this.readInteger();
      this.expect(',');
      const scale = this.readInteger();
      this.expect(')');
      return ('decimal(' + precision + ',' + scale + ')') as TrinoType;
    }
    if (name === 'qdigest') {
      this.expect('(');
      const valueType = this.parseType();
      this.expect(')');
      if (valueType !== 'bigint' && valueType !== 'real' && valueType !== 'double') {
        throw new Error('Invalid nested QDigest type ' + this.source);
      }
      return `qdigest(${valueType})`;
    }
    if (name === 'interval') {
      const start = this.readWord().toLowerCase() as IntervalUnit;
      if (!['year', 'month', 'day', 'hour', 'minute', 'second'].includes(start)) {
        throw new Error('Invalid nested interval type ' + this.source);
      }
      const hasStartPrecision = this.consume('(');
      const startPrecision = hasStartPrecision ? this.readInteger() : undefined;
      const startFractionalPrecision = hasStartPrecision && this.consume(',')
        ? this.readInteger()
        : undefined;
      if (hasStartPrecision) this.expect(')');
      if (startFractionalPrecision !== undefined && start !== 'second') {
        throw new Error('Invalid nested interval type ' + this.source);
      }
      let end: IntervalUnit = start;
      let endPrecision: number | undefined;
      if (this.consumeWord('to')) {
        end = this.readWord().toLowerCase() as IntervalUnit;
        if (!['year', 'month', 'day', 'hour', 'minute', 'second'].includes(end) || end === start) {
          throw new Error('Invalid nested interval type ' + this.source);
        }
        const hasEndPrecision = this.consume('(');
        endPrecision = hasEndPrecision ? this.readInteger() : undefined;
        if (hasEndPrecision) this.expect(')');
        if (endPrecision !== undefined && end !== 'second') {
          throw new Error('Invalid nested interval type ' + this.source);
        }
      }
      const leadingPrecision = startPrecision;
      const fractionalPrecision = start === 'second'
        ? startFractionalPrecision
        : end === 'second' ? endPrecision : undefined;
      return intervalTypeFromParts(start, end, leadingPrecision, fractionalPrecision);
    }
    if (name === 'time' || name === 'timestamp') {
      let precision = 3;
      if (this.consume('(')) {
        precision = this.readInteger();
        this.expect(')');
      }
      let result = name + '(' + precision + ')';
      if (this.consumeWord('with')) {
        this.expectWord('time');
        this.expectWord('zone');
        result += ' with time zone';
      }
      return result as TrinoType;
    }
    const normalized = normalizePrimitiveType(name);
    if (normalized === undefined) throw new Error('Unsupported nested type ' + this.source.slice(start));
    return normalized;
  }

  parseComplexDescriptor(): ComplexTypeDescriptor {
    this.skipWhitespace();
    const name = this.readWord().toLowerCase();
    if (name === 'array') {
      this.expect('(');
      const elementType = this.parseType();
      this.expect(')');
      return { kind: 'array', elementType };
    }
    if (name === 'map') {
      this.expect('(');
      const keyType = this.parseType();
      this.expect(',');
      const valueType = this.parseType();
      this.expect(')');
      return { kind: 'map', keyType, valueType };
    }
    if (name === 'row') {
      this.expect('(');
      const fields: RowTypeField[] = [];
      if (!this.consume(')')) {
        do fields.push(this.parseRowField()); while (this.consume(','));
        this.expect(')');
      }
      return { kind: 'row', fields };
    }
    throw new Error('Invalid nested type ' + this.source);
  }

  private parseRowField(): RowTypeField {
    this.skipWhitespace();
    const start = this.#position;
    if (this.source[this.#position] === '"') {
      const name = this.readQuotedIdentifier();
      return { name, type: this.parseType() };
    }
    const first = this.readWord();
    if (first.length === 0) throw new Error('Invalid ROW type ' + this.source);
    const afterFirst = this.#position;
    this.skipWhitespace();
    const next = this.source[this.#position] ?? '';
    const firstIsType = isTypeWord(first);
    const startsType = next === '('
      || first.toLowerCase() === 'interval' && ['year', 'month', 'day', 'hour', 'minute', 'second'].includes(
        this.source.slice(this.#position).trimStart().split(/[\s(]/, 1)[0]?.toLowerCase() ?? '',
      )
      || ['time', 'timestamp'].includes(first.toLowerCase())
        && this.source.slice(this.#position).toLowerCase().startsWith('with ');
    const anonymousType = firstIsType && (next === ',' || next === ')' || startsType);
    if (anonymousType) {
      this.#position = start;
      return { type: this.parseType() };
    }
    if (!firstIsType || (next !== ',' && next !== ')' && !startsType)) {
      return { name: first, type: this.parseType() };
    }
    this.#position = afterFirst;
    return { name: first, type: this.parseType() };
  }

  private readWord(): string {
    this.skipWhitespace();
    const start = this.#position;
    while (/[A-Za-z0-9_]/.test(this.source[this.#position] ?? '')) this.#position++;
    return this.source.slice(start, this.#position);
  }

  private readQuotedIdentifier(): string {
    this.expect('"');
    let result = '';
    while (!this.isDone()) {
      const current = this.source[this.#position++] ?? '';
      if (current === '"') {
        if (this.source[this.#position] === '"') {
          this.#position++;
          result += '"';
        } else {
          return result;
        }
      } else {
        result += current;
      }
    }
    throw new Error('Unterminated ROW field name');
  }

  private readInteger(): number {
    this.skipWhitespace();
    const start = this.#position;
    while (/[0-9]/.test(this.source[this.#position] ?? '')) this.#position++;
    const value = Number(this.source.slice(start, this.#position));
    if (!Number.isSafeInteger(value)) throw new Error('Invalid nested type ' + this.source);
    return value;
  }

  private consume(expected: string): boolean {
    this.skipWhitespace();
    if (this.source[this.#position] !== expected) return false;
    this.#position++;
    return true;
  }

  private expect(expected: string): void {
    if (!this.consume(expected)) throw new Error('Invalid nested type ' + this.source);
  }

  private consumeWord(expected: string): boolean {
    this.skipWhitespace();
    const start = this.#position;
    if (this.readWord().toLowerCase() !== expected) {
      this.#position = start;
      return false;
    }
    return true;
  }

  private expectWord(expected: string): void {
    if (!this.consumeWord(expected)) throw new Error('Invalid nested type ' + this.source);
  }
}

function normalizePrimitiveType(name: string): TrinoType | undefined {
  const aliases: Readonly<Record<string, TrinoType>> = {
    tinyint: 'tinyint',
    smallint: 'smallint',
    int: 'integer',
    integer: 'integer',
    bigint: 'bigint',
    real: 'real',
    double: 'double',
    number: 'number',
    boolean: 'boolean',
    varchar: 'varchar',
    char: charType(),
    json: 'json',
    uuid: 'uuid',
    varbinary: 'varbinary',
    hyperloglog: 'hyperloglog',
    p4hyperloglog: 'p4hyperloglog',
    tdigest: 'tdigest',
    setdigest: 'setdigest',
    geometry: 'geometry',
    sphericalgeography: 'sphericalgeography',
    bingtile: 'bingtile',
    kdbtree: 'kdbtree',
    color: 'color',
    variant: 'variant',
    unknown: 'unknown',
    date: 'date',
  };
  return aliases[name];
}

function isTypeWord(word: string): boolean {
  return ['array', 'map', 'row', 'decimal', 'time', 'timestamp', 'int', 'tinyint', 'smallint', 'integer', 'bigint', 'real',
    'double', 'number', 'boolean', 'char', 'varchar', 'json', 'uuid', 'varbinary', 'hyperloglog', 'p4hyperloglog', 'tdigest', 'setdigest', 'qdigest', 'geometry', 'sphericalgeography', 'bingtile', 'kdbtree', 'color', 'variant', 'unknown', 'date', 'interval'].includes(word.toLowerCase());
}

export function commonComplexType(types: readonly TrinoType[]): TrinoType | undefined {
  if (types.length === 0) return undefined;
  const descriptors = types.map(parseComplexType);
  if (descriptors.some((descriptor) => descriptor === undefined)) return undefined;
  const first = descriptors[0]!;
  if (first.kind === 'array' && descriptors.every((descriptor) => descriptor?.kind === 'array')) {
    const elementTypes = descriptors.map((descriptor) => (descriptor as Extract<ComplexTypeDescriptor, { kind: 'array' }>).elementType);
    const elementType = commonNestedType(elementTypes);
    return elementType === undefined ? undefined : arrayType(elementType);
  }
  if (first.kind === 'map' && descriptors.every((descriptor) => descriptor?.kind === 'map')) {
    const maps = descriptors as Extract<ComplexTypeDescriptor, { kind: 'map' }>[];
    const keyType = commonNestedType(maps.map((descriptor) => descriptor.keyType));
    const valueType = commonNestedType(maps.map((descriptor) => descriptor.valueType));
    return keyType === undefined || valueType === undefined ? undefined : mapType(keyType, valueType);
  }
  if (first.kind === 'row' && descriptors.every((descriptor) => descriptor?.kind === 'row')) {
    const rows = descriptors as Extract<ComplexTypeDescriptor, { kind: 'row' }>[];
    if (!rows.every((row) => row.fields.length === first.fields.length)) return undefined;
    const fields = first.fields.map((field, index) => {
      const typesAtIndex = rows.map((row) => row.fields[index]!.type);
      const fieldType = commonNestedType(typesAtIndex);
      if (fieldType === undefined) return undefined;
      const names = rows.map((row) => row.fields[index]!.name);
      const sameName = names.every((name) => name === names[0]);
      return { ...(sameName && names[0] !== undefined ? { name: names[0] } : {}), type: fieldType };
    });
    return fields.some((field) => field === undefined) ? undefined : rowType(fields as RowTypeField[]);
  }
  return undefined;
}

function commonNestedType(types: readonly TrinoType[]): TrinoType | undefined {
  const known = types.filter((type) => type !== 'unknown');
  if (known.length === 0) return 'unknown';
  if (known.every((type) => type === 'hyperloglog' || type === 'p4hyperloglog')) {
    return known.includes('hyperloglog') ? 'hyperloglog' : 'p4hyperloglog';
  }
  const character = commonCharacterType(known);
  if (character !== undefined) return character;
  const complex = commonComplexType(known);
  if (complex !== undefined) return complex;
  const temporal = commonTemporalType(known);
  if (temporal !== undefined) return temporal;
  const interval = commonIntervalType(known);
  if (interval !== undefined) return interval;
  if (known.includes('number')) {
    const exact = known.every((type) => type === 'number' || isIntegerType(type)
      || decimalTypeParameters(type) !== undefined);
    return exact ? 'number' : undefined;
  }
  const numeric = known.every((type) => isIntegerType(type) || type === 'real'
    || type === 'double' || decimalTypeParameters(type) !== undefined);
  if (numeric) {
    if (known.includes('double')) return 'double';
    if (known.includes('real')) return 'real';
    if (known.every(isIntegerType)) {
      return commonIntegerType(known);
    }
    let parameters = numericParameters(known[0]!);
    for (const type of known.slice(1)) {
      const next = numericParameters(type);
      if (parameters === undefined || next === undefined) return undefined;
      parameters = decimalTypeParameters(decimalCommonType(parameters, next)) ?? parameters;
    }
    return parameters === undefined ? undefined : decimalType(parameters.precision, parameters.scale);
  }
  return known.every((type) => type === known[0]) ? known[0] : undefined;
}

function numericParameters(type: TrinoType): { readonly precision: number; readonly scale: number } | undefined {
  return decimalTypeParameters(type)
    ?? (integerDecimalPrecision(type) === undefined
      ? undefined
      : { precision: integerDecimalPrecision(type)!, scale: 0 });
}

export function coerceNestedValue(value: unknown, type: TrinoType, enforceCharacterBounds = false): TrinoValue {
  const descriptor = parseComplexType(type);
  if (value === null || value === undefined) return null;
  if (descriptor === undefined) return coercePrimitive(value, type, enforceCharacterBounds);
  if (descriptor.kind === 'array') {
    const values = isArrayValue(value) ? value.values : Array.isArray(value) ? value : undefined;
    if (values === undefined) throw new Error('Cannot coerce value to ' + type);
    return {
      kind: 'array',
      type: type as ArrayTrinoType,
      values: values.map((item) => coerceNestedValue(item, descriptor.elementType, enforceCharacterBounds)),
    };
  }
  if (descriptor.kind === 'map') {
    const entries = mapEntries(value);
    if (entries === undefined) throw new Error('Cannot coerce value to ' + type);
    const coerced = entries.map(([key, item]) => [
      coerceNestedValue(key, descriptor.keyType, enforceCharacterBounds),
      coerceNestedValue(item, descriptor.valueType, enforceCharacterBounds),
    ] as const);
    const seen = new Set<string>();
    for (const [key] of coerced) {
      if (key === null || !isMapValue(value) && containsNull(key)) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'MAP keys cannot be null or contain nulls');
      }
      if (containsVariantNaN(key)) continue;
      const keyString = trinoValueKey(key);
      if (seen.has(keyString)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'MAP cannot contain duplicate keys');
      seen.add(keyString);
    }
    return { kind: 'map', type: type as MapTrinoType, entries: coerced };
  }
  const values = rowValues(value, descriptor.fields);
  if (values === undefined || values.length !== descriptor.fields.length) {
    throw new Error('ROW value has ' + (values?.length ?? 0) + ' fields; expected ' + descriptor.fields.length);
  }
  return {
    kind: 'row',
    type: type as RowTrinoType,
    values: values.map((item, index) => coerceNestedValue(item, descriptor.fields[index]!.type, enforceCharacterBounds)),
  };
}

function containsNull(value: TrinoValue): boolean {
  if (value === null) return true;
  if (isArrayValue(value) || isRowValue(value)) return value.values.some(containsNull);
  if (isMapValue(value)) return value.entries.some(([key, item]) => containsNull(key) || containsNull(item));
  return false;
}

function coercePrimitive(value: unknown, type: TrinoType, enforceCharacterBounds: boolean): TrinoValue {
  if (value === null || value === undefined || type === 'unknown') return null;
  if (type === 'json') {
    if (isJsonValue(value)) return value;
    if (typeof value === 'string') return parseJsonText(value);
    if (value !== null && typeof value === 'object'
      && !(value instanceof Uint8Array)
      && !isArrayValue(value)
      && !isCharValue(value)
      && !isDecimalValue(value)
      && !isIntervalValue(value)
      && !isMapValue(value)
      && !isNumberValue(value)
      && !isRowValue(value)
      && !isTemporalValue(value)) {
      const text = JSON.stringify(value);
      if (text === undefined) throw new Error('Cannot coerce value to json');
      return parseJsonText(text);
    }
    return jsonValueFromSqlValue(value as TrinoValue);
  }
  if (isIntervalType(type)) {
    if (typeof value === 'string' || isIntervalValue(value)) return castInterval(value, type);
    throw new Error('Cannot coerce value to ' + type);
  }
  if (isTemporalType(type)) {
    if (typeof value === 'string' || isTemporalValue(value)) return temporalValue(value, type);
    throw new Error('Cannot coerce value to ' + type);
  }
  if (isCharacterType(type)) {
    const parameters = characterTypeParameters(type)!;
    const text = characterSourceText(value);
    const measured = isCharValue(value) || parameters.kind === 'char' ? trimCharPadding(text) : text;
    if (enforceCharacterBounds && parameters.length !== undefined && codePointLength(measured) > parameters.length) {
      throw new Error(`Value is out of range for ${type}`);
    }
    return normalizeCharacterValue(isCharValue(value) ? value : text, type);
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string' && ['true', 'false'].includes(value.trim().toLowerCase())) return value.trim().toLowerCase() === 'true';
    throw new Error('Cannot coerce value to boolean');
  }
  if (isIntegerType(type)) {
    let integer: bigint;
    if (typeof value === 'bigint') integer = value;
    else if (typeof value === 'number' && Number.isFinite(value)) integer = BigInt(Math.trunc(value));
    else if (isDecimalValue(value)) integer = value.unscaled / (10n ** BigInt(value.scale));
    else if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) integer = BigInt(value.trim());
    else throw new Error('Cannot coerce value to ' + type);
    return checkedInteger(integer, type);
  }
  if (type === 'real' || type === 'double') {
    let numeric: number;
    if (typeof value === 'number') numeric = value;
    else if (typeof value === 'bigint') numeric = Number(value);
    else if (isDecimalValue(value)) numeric = Number(decimalToString(value));
    else if (isNumberValue(value)) numeric = numberToDouble(value);
    else if (typeof value === 'string' && value.trim().length > 0) numeric = Number(value);
    else throw new Error('Cannot coerce value to ' + type);
    return type === 'real' ? Math.fround(numeric) : numeric;
  }
  if (type === 'number') {
    if (isNumberValue(value)) return value;
    if (isDecimalValue(value)) return numberFromString(decimalToString(value));
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return numberFromString(String(value));
    throw new Error('Cannot coerce value to number');
  }
  const decimal = decimalTypeParameters(type);
  if (decimal !== undefined) {
    if (isDecimalValue(value)) return decimalRescale(value, decimal.precision, decimal.scale, 'exact');
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      return decimalFromString(String(value), decimal.precision, decimal.scale, true);
    }
    throw new Error('Cannot coerce value to ' + type);
  }
  if (type === 'uuid') {
    if (typeof value === 'string') return normalizeUuid(value);
    if (value instanceof Uint8Array) return uuidFromBytes(value);
    throw new Error('Cannot coerce value to uuid');
  }
  if (type === 'varbinary') {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (typeof value === 'string') return new Uint8Array(Buffer.from(value, 'utf8'));
    throw new Error('Cannot coerce value to varbinary');
  }
  return value as TrinoValue;
}

function characterSourceText(value: unknown): string {
  if (isCharValue(value)) return value.value;
  if (typeof value === 'string') return value;
  if (isIntervalValue(value)) return intervalToString(value);
  if (isDecimalValue(value)) return decimalToString(value);
  if (isNumberValue(value)) return numberCanonicalString(value);
  if (isTemporalValue(value)) return formatTemporalValue(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return String(value);
}

function mapEntries(value: unknown): readonly (readonly [unknown, unknown])[] | undefined {
  if (isMapValue(value)) return value.entries;
  if (value instanceof Map) return [...value.entries()];
  if (Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2)) {
    return value as readonly (readonly [unknown, unknown])[];
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value);
  }
  return undefined;
}

function rowValues(value: unknown, fields: readonly RowTypeField[]): readonly unknown[] | undefined {
  if (isRowValue(value)) return value.values;
  if (Array.isArray(value)) return value;
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const names = Object.keys(record);
  const byNormalizedName = new Map(names.map((name) => [name.toLowerCase(), name]));
  if (fields.every((field) => field.name !== undefined)) {
    return fields.map((field) => record[byNormalizedName.get(field.name!.toLowerCase()) ?? '']);
  }
  return names.map((name) => record[name]);
}

export function rowField(value: TrinoValue, fieldName: string): TrinoValue {
  if (!isRowValue(value)) throw new Error('Field access requires a ROW value');
  const descriptor = parseComplexType(value.type);
  if (descriptor?.kind !== 'row') throw new Error('Invalid ROW value type ' + value.type);
  const index = descriptor.fields.findIndex((field) => field.name?.toLowerCase() === fieldName.toLowerCase());
  if (index < 0) throw new Error('ROW field ' + fieldName + ' cannot be resolved');
  return value.values[index] ?? null;
}

export function rowFieldType(type: TrinoType, fieldName: string): TrinoType | undefined {
  const descriptor = parseComplexType(type);
  if (descriptor?.kind !== 'row') return undefined;
  return descriptor.fields.find((field) => field.name?.toLowerCase() === fieldName.toLowerCase())?.type;
}

export function subscriptValue(base: TrinoValue, index: TrinoValue): TrinoValue {
  if (base === null || index === null) return null;
  if (isArrayValue(base) || isRowValue(base)) {
    const values = isArrayValue(base) ? base.values : base.values;
    const position = integerIndex(index);
    if (position < 1 || position > values.length) {
      const message = isRowValue(base)
        ? `Subscript index out of bounds: ${position}, max value is ${values.length}`
        : position === 0 ? 'SQL array indices start at 1'
          : position < 0 ? `Array subscript is negative: ${position}`
            : `Array subscript must be less than or equal to array length: ${position} > ${values.length}`;
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', message);
    }
    return values[position - 1] ?? null;
  }
  if (isMapValue(base)) {
    if (containsVariantNaN(index)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Key not present in map');
    const key = trinoValueKey(index);
    const entry = base.entries.find(([candidate]) => trinoValueKey(candidate) === key);
    if (entry === undefined) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Key not present in map');
    return entry[1];
  }
  throw new Error('Subscript requires an ARRAY, MAP, or ROW value');
}

function integerIndex(value: TrinoValue): number {
  if (typeof value === 'bigint') {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new Error('Subscript index is outside the supported range');
    return number;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  throw new Error('Subscript index must be an integer');
}

export function trinoValueKey(value: TrinoValue): string {
  return JSON.stringify(valueKeyParts(value));
}

export function containsVariantNaN(value: TrinoValue): boolean {
  if (typeof value !== 'object' || value === null) { return false; }
  if (isVariantValue(value)) return variantContainsNaN(value);
  if (isArrayValue(value) || isRowValue(value)) return value.values.some(containsVariantNaN);
  if (isMapValue(value)) return value.entries.some(([key, item]) => containsVariantNaN(key) || containsVariantNaN(item));
  return false;
}

export function trinoGroupingValueKey(value: TrinoValue, occurrence: number): string {
  const key = trinoValueKey(value);
  return containsVariantNaN(value) ? JSON.stringify(['nonreflexive', occurrence, key]) : key;
}

/** Encode a whole group once, with a fresh identity for any nonreflexive value. */
export function trinoGroupingKey(values: readonly TrinoValue[], occurrence: number): string {
  const key = JSON.stringify(values.map(valueKeyParts));
  return values.some(containsVariantNaN) ? JSON.stringify(['nonreflexive', occurrence, key]) : key;
}

function valueKeyParts(value: TrinoValue): unknown {
  if (value === null) return ['null'];
  if (typeof value === 'bigint' || typeof value === 'number') return ['numeric', String(value)];
  if (typeof value === 'boolean') return ['boolean', value];
  if (typeof value === 'string') return ['varchar', value];
  if (isBingTileValue(value)) return ['bingtile', value.x, value.y, value.zoom];
  if (isColorValue(value)) return ['color', value.value];
  if (isVariantValue(value)) return ['variant', variantKey(value)];
  if (isGeometryValue(value)) return [value.type, Buffer.from(geometryBytes(value)).toString('hex')];
  if (isNumberValue(value)) return ['numeric', numberCanonicalString(value)];
  if (isDecimalValue(value)) return ['numeric', decimalCanonicalString(value)];
  if (isIntervalValue(value)) return ['interval', intervalTypeParameters(value.type)!.family, String(value.value)];
  if (isTemporalValue(value)) return ['temporal', temporalComparisonKey(value)];
  if (isCharValue(value)) return ['char', trimCharPadding(value.value)];
  if (isJsonValue(value)) return ['json', jsonNodeKey(value.value)];
  if (value instanceof Uint8Array) return ['varbinary', binaryKey(value)];
  if (isArrayValue(value)) return ['array', value.values.map(valueKeyParts)];
  if (isRowValue(value)) return ['row', value.values.map(valueKeyParts)];
  if (isMapValue(value)) {
    // Locale collation can tie distinct keys and make the hash depend on insertion order.
    const entries = value.entries.map(([key, item]) => [valueKeyParts(key), valueKeyParts(item)] as const)
      .sort((left, right) => compareText(JSON.stringify(left[0]), JSON.stringify(right[0])));
    return ['map', entries];
  }
  return [typeof value, String(value)];
}

export function compareComplexValues(
  left: TrinoValue,
  right: TrinoValue,
  compare: (left: TrinoValue, right: TrinoValue) => number,
): number | undefined {
  if (isArrayValue(left) && isArrayValue(right) || isRowValue(left) && isRowValue(right)) {
    const leftValues = isArrayValue(left) ? left.values : left.values;
    const rightValues = isArrayValue(right) ? right.values : right.values;
    const length = Math.min(leftValues.length, rightValues.length);
    for (let index = 0; index < length; index++) {
      const order = compare(leftValues[index] ?? null, rightValues[index] ?? null);
      if (order !== 0) return order;
    }
    return leftValues.length < rightValues.length ? -1 : leftValues.length > rightValues.length ? 1 : 0;
  }
  return undefined;
}

export function complexJsonValue(value: TrinoValue): unknown {
  if (isArrayValue(value)) return value.values.map(complexJsonValue);
  if (isRowValue(value)) return value.values.map(complexJsonValue);
  if (isMapValue(value)) return value.entries.map(([key, item]) => [complexJsonValue(key as TrinoValue), complexJsonValue(item)]);
  if (isJsonValue(value)) return JSON.parse(jsonFormat(value)) as unknown;
  if (isIntervalValue(value)) return intervalToString(value);
  if (isCharValue(value)) return trimCharPadding(value.value);
  if (isTemporalValue(value)) return formatTemporalValue(value);
  return value;
}

export function complexValueToString(value: TrinoValue): string {
  if (isArrayValue(value)) return '[' + value.values.map(complexValueToString).join(', ') + ']';
  if (isRowValue(value)) return '(' + value.values.map(complexValueToString).join(', ') + ')';
  if (isMapValue(value)) {
    return '{' + value.entries.map(([key, item]) => complexValueToString(key as TrinoValue) + '=' + complexValueToString(item)).join(', ') + '}';
  }
  if (value === null) return 'null';
  if (isDecimalValue(value)) return decimalToString(value);
  if (isIntervalValue(value)) return intervalToString(value);
  if (isCharValue(value)) return value.value;
  if (isNumberValue(value)) return numberCanonicalString(value);
  if (isTemporalValue(value)) return formatTemporalValue(value);
  if (isJsonValue(value)) return jsonFormat(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return String(value);
}

function quoteIdentifier(identifier: string): string {
  return '"' + identifier.replace(/"/g, '""') + '"';
}
