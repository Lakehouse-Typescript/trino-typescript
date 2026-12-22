import type { TrinoType, TrinoValue } from '../types.js';
import { decimalTypeParameters, isCharValue, isCharacterType, isDecimalValue, isIntegerType, isIntervalValue, isTemporalValue } from '../types.js';
import { murmur3Hash128 } from '../sql/binary-functions.js';
import { trimCharPadding } from '../sql/characters.js';
import { intervalTypeParameters } from '../sql/interval.js';
import { temporalEpochMilliseconds, temporalTimeZone, temporalTimeZoneOffset, temporalTypeParameters } from '../sql/temporal.js';
import { trinoZoneKeys } from '../sql/trino-zone-keys.js';
import { TrinoSqlError } from '../sql/errors.js';
import { HyperLogLog } from './hyperloglog.js';

const defaultMaxHashes = 8192;

export function supportsSetDigestInput(type: TrinoType): boolean {
  const decimal = decimalTypeParameters(type);
  const temporal = temporalTypeParameters(type);
  const interval = intervalTypeParameters(type);
  return isIntegerType(type) || type === 'real' || isCharacterType(type) || type === 'varbinary' || type === 'uuid'
    || type === 'hyperloglog' || type === 'p4hyperloglog' || type === 'setdigest'
    || decimal !== undefined && decimal.precision <= 18
    || interval !== undefined && (interval.family === 'yearMonth' || interval.fractionalSecondPrecision <= 6)
    || temporal !== undefined && (temporal.kind === 'date'
      || temporal.kind === 'time' && (!temporal.withTimeZone || temporal.precision <= 9)
      || temporal.kind === 'timestamp' && temporal.precision <= (temporal.withTimeZone ? 3 : 6));
}

function longBytes(value: bigint): Buffer {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigInt64LE(BigInt.asIntN(64, value));
  return bytes;
}

function zoneKey(zone: string): number {
  if (zone === 'UTC') return 0;
  const offset = /^([+-])(\d{2}):(\d{2})$/.exec(zone);
  if (offset !== null) {
    const minutes = (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1);
    return minutes === 0 ? 0 : minutes < 0 ? 841 + minutes : 840 + minutes;
  }
  const key = trinoZoneKeys[zone];
  if (key === undefined) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Unknown time zone ' + zone);
  return key;
}

function nativeBytes(value: TrinoValue, type: TrinoType): Buffer {
  if (typeof value === 'bigint') return longBytes(value);
  if (isDecimalValue(value)) return longBytes(value.unscaled);
  if (type === 'real' && typeof value === 'number') {
    const bits = Buffer.allocUnsafe(4);
    if (Number.isNaN(value)) bits.writeUInt32LE(0x7fc00000);
    else bits.writeFloatLE(value);
    return longBytes(BigInt(bits.readInt32LE()));
  }
  if (isCharValue(value)) return Buffer.from(trimCharPadding(value.value), 'utf8');
  if (typeof value === 'string') return type === 'uuid' ? Buffer.from(value.replace(/-/g, ''), 'hex') : Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (isIntervalValue(value)) {
    return longBytes(intervalTypeParameters(value.type)?.family === 'yearMonth' ? value.value : value.value / 1_000_000n);
  }
  if (isTemporalValue(value)) {
    const parameters = temporalTypeParameters(value.type)!;
    if (parameters.kind === 'date') return longBytes(BigInt(Math.floor(temporalEpochMilliseconds(value) / 86_400_000)));
    const fraction = BigInt((/\.(\d+)/.exec(value.value)?.[1] ?? '').padEnd(12, '0'));
    if (parameters.kind === 'time') {
      const clock = /^(\d{2}):(\d{2}):(\d{2})/.exec(value.value)!;
      const picos = BigInt(Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])) * 1_000_000_000_000n + fraction;
      if (!parameters.withTimeZone) return longBytes(picos);
      const offset = temporalTimeZoneOffset(temporalTimeZone(value), 0);
      const minutes = (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4))) * (offset[0] === '-' ? -1 : 1);
      const day = 86_400_000_000_000n;
      const localNanos = ((picos / 1000n + BigInt(minutes) * 60_000_000_000n) % day + day) % day;
      return longBytes((localNanos << 11n) | (BigInt(minutes) & 2047n));
    }
    const millis = BigInt(temporalEpochMilliseconds(value));
    if (parameters.withTimeZone) return longBytes((millis << 12n) | BigInt(zoneKey(temporalTimeZone(value))));
    const secondMillis = millis - ((millis % 1000n + 1000n) % 1000n);
    return longBytes(secondMillis * 1000n + fraction / 1_000_000n);
  }
  throw new TrinoSqlError('FUNCTION_IMPLEMENTATION_MISSING', 'Unsupported type for make_set_digest: ' + type);
}

// Based on Trino 484 SetDigest, using the Airlift HyperLogLog wire format.
export class SetDigest {
  private readonly counts = new Map<bigint, number>();
  private readonly largest: bigint[] = [];

  constructor(private readonly maxHashes = defaultMaxHashes, private readonly hll = HyperLogLog.withBuckets(2048)) {}

  add(value: TrinoValue, type: TrinoType): void {
    if (value === null) return;
    const hash = Buffer.from(murmur3Hash128(nativeBytes(value, type))).readBigInt64LE();
    this.hll.addHash(BigInt.asUintN(64, hash));
    this.addHash(hash, 1);
  }

  private addHash(hash: bigint, count: number): void {
    const previous = this.counts.get(hash);
    if (previous !== undefined) {
      this.counts.set(hash, Math.min(32767, previous + count));
      return;
    }
    if (this.largest.length === this.maxHashes) {
      if (hash >= this.largest[0]!) return;
      this.counts.delete(this.largest[0]!);
      this.largest[0] = hash;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        if (left >= this.largest.length) break;
        const right = left + 1;
        const child = right < this.largest.length && this.largest[right]! > this.largest[left]! ? right : left;
        if (this.largest[index]! >= this.largest[child]!) break;
        [this.largest[index], this.largest[child]] = [this.largest[child]!, this.largest[index]!];
        index = child;
      }
    } else {
      this.largest.push(hash);
      let index = this.largest.length - 1;
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2);
        if (this.largest[parent]! >= this.largest[index]!) break;
        [this.largest[parent], this.largest[index]] = [this.largest[index]!, this.largest[parent]!];
        index = parent;
      }
    }
    this.counts.set(hash, Math.min(32767, count));
  }

  merge(other: SetDigest): void {
    this.hll.merge(other.hll);
    for (const [hash, count] of other.counts) this.addHash(hash, count);
  }

  cardinality(): bigint {
    return this.counts.size < this.maxHashes ? BigInt(this.counts.size) : this.hll.cardinality();
  }

  hashCounts(): readonly (readonly [bigint, number])[] {
    return [...this.counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  }

  jaccard(other: SetDigest): number {
    const size = Math.min(this.counts.size, other.counts.size);
    const union = [...new Set([...this.counts.keys(), ...other.counts.keys()])].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    let intersection = 0;
    for (let index = 0; index < size; index++) {
      const hash = union[index]!;
      if (this.counts.has(hash) && other.counts.has(hash)) intersection++;
    }
    return intersection / size;
  }

  intersection(other: SetDigest): bigint {
    if (this.counts.size < this.maxHashes && other.counts.size < other.maxHashes) {
      let count = 0n;
      for (const hash of this.counts.keys()) if (other.counts.has(hash)) count++;
      return count;
    }
    const left = this.cardinality();
    const right = other.cardinality();
    const jaccard = this.jaccard(other);
    this.merge(other);
    const estimate = BigInt(Math.round(jaccard * Number(this.cardinality())) || 0);
    return estimate < left ? estimate < right ? estimate : right : left < right ? left : right;
  }

  serialize(): Uint8Array {
    const hll = Buffer.from(this.hll.serializeTrino());
    const entries = this.hashCounts();
    const output = Buffer.allocUnsafe(13 + hll.length + entries.length * 10);
    output[0] = 1;
    output.writeInt32LE(hll.length, 1);
    hll.copy(output, 5);
    const start = 5 + hll.length;
    output.writeInt32LE(this.maxHashes, start);
    output.writeInt32LE(entries.length, start + 4);
    entries.forEach(([hash, count], index) => {
      output.writeBigInt64LE(hash, start + 8 + index * 8);
      output.writeInt16LE(count, start + 8 + entries.length * 8 + index * 2);
    });
    return Uint8Array.from(output);
  }

  static hllBytes(bytes: Uint8Array): Uint8Array {
    try {
      const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (input[0] !== 1) throw new Error('Unexpected version');
      const length = input.readInt32LE(1);
      if (length < 0 || length > input.length - 5) throw new Error('Invalid HyperLogLog length');
      return Uint8Array.from(input.subarray(5, 5 + length));
    } catch (error) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', error instanceof Error ? error.message : 'Invalid SetDigest');
    }
  }

  static deserialize(bytes: Uint8Array): SetDigest {
    try {
      const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const hllBytes = SetDigest.hllBytes(bytes);
      const start = 5 + hllBytes.length;
      const maxHashes = input.readInt32LE(start);
      const count = input.readInt32LE(start + 4);
      if (maxHashes < 1 || count < 0 || count > Math.floor((input.length - start - 8) / 10)) throw new Error('Invalid SetDigest size');
      const result = new SetDigest(maxHashes, HyperLogLog.deserializeTrino(hllBytes));
      for (let index = 0; index < count; index++) {
        result.addHash(input.readBigInt64LE(start + 8 + index * 8), input.readInt16LE(start + 8 + count * 8 + index * 2));
      }
      return result;
    } catch (error) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', error instanceof Error ? error.message : 'Invalid SetDigest');
    }
  }
}
