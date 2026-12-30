import type { Column, Row, TrinoType, TrinoValue } from '../types.js';
import { normalizeName } from './connector.js';

/** The shared column access API of Arrow JS and arrow-typescript tables and record batches. */
export interface ArrowTable {
  readonly numRows: number;
  readonly schema: {
    readonly fields: readonly { readonly name: string; readonly type: unknown; readonly nullable: boolean }[];
  };
  getChildAt(index: number): { readonly length: number; get(index: number): unknown } | null;
}

interface ArrowColumn {
  readonly type: TrinoType;
  readonly read: (value: unknown) => TrinoValue | undefined;
}

// Arrow JS exposes the IPC type IDs and a dictionary wrapper. Its vectors
// already resolve dictionary indices, so the reader needs the value type.
function primitiveName(type: unknown, allowDictionary = true): string | undefined {
  if (typeof type === 'string') {
    return type;
  }
  if (typeof type !== 'object' || type === null) {
    return undefined;
  }
  const descriptor = type as Record<string, unknown>;
  switch (descriptor.typeId) {
    case -1: return allowDictionary ? primitiveName(descriptor.dictionary, false) : undefined;
    case 1: return 'null';
    case 2: {
      if (typeof descriptor.isSigned !== 'boolean' || typeof descriptor.bitWidth !== 'number') {
        return undefined;
      }
      return (descriptor.isSigned ? 'int' : 'uint') + descriptor.bitWidth;
    }
    case 3: return typeof descriptor.precision === 'number'
      ? ['float16', 'float32', 'float64'][descriptor.precision] : undefined;
    case 4: case 19: return 'binary';
    case 5: case 20: return 'utf8';
    case 6: return 'bool';
  }
  return undefined;
}

function arrowColumn(name: string, descriptor: unknown): ArrowColumn {
  switch (primitiveName(descriptor)) {
    case 'int8': return integerColumn('tinyint', 8);
    case 'int16': return integerColumn('smallint', 16);
    case 'int32': return integerColumn('integer', 32);
    case 'int64': return integerColumn('bigint', 64);
    case 'uint8': return integerColumn('smallint', 8, true);
    case 'uint16': return integerColumn('integer', 16, true);
    case 'uint32': return integerColumn('bigint', 32, true);
    case 'uint64': return integerColumn('decimal(20,0)', 64, true);
    case 'null': return { type: 'unknown', read: () => undefined };
    case 'bool': return { type: 'boolean', read: (v) => typeof v === 'boolean' ? v : undefined };
    case 'utf8': case 'largeUtf8': case 'utf8View':
      return { type: 'varchar', read: (v) => typeof v === 'string' ? v : undefined };
    case 'binary': case 'largeBinary': case 'binaryView':
      return { type: 'varbinary', read: (v) => v instanceof Uint8Array ? new Uint8Array(v) : undefined };
    case 'float16': case 'float32':
      return { type: 'real', read: (v) => typeof v === 'number' ? Math.fround(v) : undefined };
    case 'float64': return { type: 'double', read: (v) => typeof v === 'number' ? v : undefined };
  }
  throw new TypeError(`Unsupported Arrow type for column ${name}`);
}

function integerColumn(type: TrinoType, bits: number, unsigned = false): ArrowColumn {
  const limit = 1n << BigInt(unsigned ? bits : bits - 1);
  const minimum = unsigned ? 0n : -limit;
  return {
    type,
    read(value) {
      const n = typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value;
      if (typeof n !== 'bigint' || n < minimum || n >= limit) {
        return undefined;
      }
      return type === 'decimal(20,0)' ? { kind: 'decimal', unscaled: n, precision: 20, scale: 0 } : n;
    },
  };
}

export function readArrowTable(table: ArrowTable): { columns: Column[]; rows: Row[] } {
  const { numRows, schema } = table;
  if (!Number.isSafeInteger(numRows) || numRows < 0) {
    throw new RangeError('Invalid Arrow row count');
  }
  const names = new Set<string>();
  const columns: Column[] = [];
  const readers = schema.fields.map(({ name, type, nullable }, index) => {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError(`Invalid Arrow name at column ${index}`);
    }
    const key = normalizeName(name);
    if (names.has(key)) {
      throw new TypeError(`Duplicate Arrow column ${name}`);
    }
    names.add(key);
    if (typeof nullable !== 'boolean') {
      throw new TypeError(`Invalid Arrow nullability for column ${name}`);
    }
    const column = arrowColumn(name, type);
    const vector = table.getChildAt(index);
    if (!vector || vector.length !== numRows || typeof vector.get !== 'function') {
      throw new TypeError(`Invalid Arrow vector for column ${name}`);
    }
    columns.push({ name, type: column.type, nullable });
    return { name, nullable, vector, read: column.read };
  });

  const rows: Row[] = [];
  for (let index = 0; index < numRows; index++) {
    const row: Record<string, TrinoValue> = Object.create(null);
    for (const { name, nullable, vector, read } of readers) {
      const raw = vector.get(index);
      const value = raw === null && nullable ? null : read(raw);
      if (value === undefined) {
        throw new TypeError(`Invalid Arrow value for column ${name} at row ${index}`);
      }
      row[name] = value;
    }
    rows.push(row);
  }
  return { columns, rows };
}
