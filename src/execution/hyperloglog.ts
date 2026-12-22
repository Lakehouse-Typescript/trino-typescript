import { TrinoSqlError } from '../sql/errors.js';
import type { TrinoType, TrinoValue } from '../types.js';
import { trinoXxHash64 } from '../sql/xxhash.js';
import { murmur3Hash128 } from '../sql/binary-functions.js';
import { BIAS, RAW_ESTIMATES } from './hll-bias-data.js';

const mask = (1n << 64n) - 1n;
const prefixBits = 26;

function leadingZeros(value: bigint): number {
  const high = Number(value >> 32n);
  return high === 0 ? 32 + Math.clz32(Number(value & 0xffff_ffffn)) : Math.clz32(high);
}

function precisionForError(error: number): number {
  if (!(error >= 0.0040625 && error <= 0.26)) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Max standard error must be between 0.0040625 and 0.26');
  }
  return Math.ceil(Math.log2(Math.ceil(1.0816 / (error * error))));
}

export class HyperLogLog {
  private sparse = new Map<number, number>();
  private registers: Uint8Array | undefined;

  private constructor(readonly precision: number) {
    if (precision < 1 || precision > 26 || !Number.isInteger(precision)) {
      throw new Error('Invalid HyperLogLog precision');
    }
  }

  static withError(error = 0.023): HyperLogLog {
    return new HyperLogLog(precisionForError(error));
  }

  static withBuckets(buckets: number): HyperLogLog {
    const precision = Math.log2(buckets);
    if (precision > 16) throw new Error('Invalid HyperLogLog precision');
    return new HyperLogLog(precision);
  }

  add(value: TrinoValue, type: TrinoType): void {
    if (value !== null) this.addHash(trinoXxHash64(value, type));
  }

  addAirlift(value: TrinoValue, type: 'bigint' | 'double' | 'varchar'): void {
    if (value === null) return;
    let bytes: Buffer;
    if (type === 'varchar') {
      if (typeof value !== 'string') throw new Error('Invalid HyperLogLog string');
      bytes = Buffer.from(value, 'utf8');
    } else {
      bytes = Buffer.allocUnsafe(8);
      if (type === 'bigint') {
        if (typeof value !== 'bigint') throw new Error('Invalid HyperLogLog integer');
        bytes.writeBigInt64LE(value);
      } else {
        if (typeof value !== 'number') throw new Error('Invalid HyperLogLog double');
        if (Number.isNaN(value)) bytes.writeBigUInt64LE(0x7ff8000000000000n);
        else bytes.writeDoubleLE(value);
      }
    }
    const hash = murmur3Hash128(bytes);
    this.addHash(Buffer.from(hash.buffer, hash.byteOffset, hash.byteLength).readBigUInt64LE(0));
  }

  addHash(hash: bigint): void {
    const prefix = Number(hash >> BigInt(64 - prefixBits));
    const zeros = leadingZeros(((hash << BigInt(prefixBits)) & mask) | (1n << BigInt(prefixBits - 1)));
    if (this.registers !== undefined) {
      this.insertPrefix(this.registers, prefix, zeros);
      return;
    }
    this.sparse.set(prefix, Math.max(this.sparse.get(prefix) ?? -1, zeros));
    this.makeDenseIfNeeded();
  }

  private makeDenseIfNeeded(): void {
    const thresholds = [2, 2, 12, 12, 32, 62, 132, 252, 512, 1022, 2052, 4092, 8192];
    const threshold = this.precision < 4 ? 2 : thresholds[this.precision - 4] ?? Infinity;
    if (this.sparse.size >= threshold) this.makeDense();
  }

  private makeDense(): void {
    if (this.registers !== undefined) return;
    if (this.precision > 16) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Invalid dense HyperLogLog precision');
    const registers = new Uint8Array(1 << this.precision);
    for (const [prefix, zeros] of this.sparse) this.insertPrefix(registers, prefix, zeros);
    this.sparse.clear();
    this.registers = registers;
  }

  private insertPrefix(registers: Uint8Array, prefix: number, suffixZeros: number): void {
    const remaining = prefixBits - this.precision;
    const index = prefix >>> remaining;
    const suffix = prefix & ((1 << remaining) - 1);
    const rank = suffix === 0 ? remaining + suffixZeros + 1 : Math.clz32(suffix) - (32 - remaining) + 1;
    if (rank > registers[index]!) registers[index] = rank;
  }

  merge(other: HyperLogLog): void {
    if (this.registers === undefined && other.registers === undefined) {
      for (const [prefix, zeros] of other.sparse) {
        this.sparse.set(prefix, Math.max(this.sparse.get(prefix) ?? -1, zeros));
      }
      this.makeDenseIfNeeded();
      return;
    }
    if (this.precision !== other.precision) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'HyperLogLog precisions must match');
    }
    this.makeDense();
    const registers = this.registers!;
    if (other.registers === undefined) {
      for (const [prefix, zeros] of other.sparse) this.insertPrefix(registers, prefix, zeros);
    } else {
      for (let index = 0; index < registers.length; index++) {
        if (other.registers[index]! > registers[index]!) registers[index] = other.registers[index]!;
      }
    }
  }

  cardinality(): bigint {
    if (this.registers === undefined) {
      const buckets = 1 << prefixBits;
      return BigInt(Math.round(buckets * Math.log(buckets / (buckets - this.sparse.size))));
    }
    const buckets = this.registers.length;
    let empty = 0;
    let sum = 0;
    for (const rank of this.registers) {
      if (rank === 0) empty++;
      sum += 2 ** -rank;
    }
    if (empty > 0.4 * buckets) return BigInt(Math.round(buckets * Math.log(buckets / empty)));
    const alpha = this.precision === 4 ? 0.673 : this.precision === 5 ? 0.697
      : this.precision === 6 ? 0.709 : 0.7213 / (1 + 1.079 / buckets);
    const estimate = alpha * buckets * buckets / sum;
    return BigInt(Math.round(correctBias(estimate, this.precision)));
  }

  serialize(): Uint8Array {
    if (this.registers !== undefined) {
      return Uint8Array.from(Buffer.concat([Buffer.from([this.precision, 1]), this.registers]));
    }
    const output = Buffer.allocUnsafe(2 + this.sparse.size * 5);
    output[0] = this.precision;
    output[1] = 0;
    let offset = 2;
    for (const [prefix, zeros] of this.sparse) {
      output.writeUInt32LE(prefix, offset);
      output[offset + 4] = zeros;
      offset += 5;
    }
    return Uint8Array.from(output);
  }

  serializeTrino(forceDense = false): Uint8Array {
    if (forceDense) this.makeDense();
    if (this.registers === undefined) {
      const entries = [...this.sparse].sort(([left], [right]) => left - right);
      const output = Buffer.allocUnsafe(4 + 4 * entries.length);
      output[0] = 2;
      output[1] = this.precision;
      output.writeUInt16LE(entries.length, 2);
      entries.forEach(([prefix, zeros], index) => output.writeUInt32LE(prefix * 64 + zeros, 4 + index * 4));
      return Uint8Array.from(output);
    }
    const registers = this.registers;
    let baseline = 255;
    for (const rank of registers) baseline = Math.min(baseline, rank);
    const overflows: [number, number][] = [];
    const deltas = Buffer.alloc(registers.length / 2);
    for (let index = 0; index < registers.length; index++) {
      const delta = registers[index]! - baseline;
      if (delta > 15) overflows.push([index, delta - 15]);
      const slot = index >>> 1;
      deltas[slot] = deltas[slot]! | (Math.min(delta, 15) << (index % 2 === 0 ? 4 : 0));
    }
    const output = Buffer.allocUnsafe(5 + deltas.length + overflows.length * 3);
    output[0] = 3;
    output[1] = this.precision;
    output[2] = baseline;
    deltas.copy(output, 3);
    output.writeUInt16LE(overflows.length, 3 + deltas.length);
    const start = 5 + deltas.length;
    overflows.forEach(([index, value], offset) => {
      output.writeUInt16LE(index, start + offset * 2);
      output[start + overflows.length * 2 + offset] = value;
    });
    return Uint8Array.from(output);
  }

  static deserializeTrino(bytes: Uint8Array): HyperLogLog {
    try {
      const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const format = input[0];
      if (format !== 1 && format !== 2 && format !== 3) throw new Error('Invalid format');
      const result = new HyperLogLog(input[1]!);
      if (format === 2) {
        const count = input.readUInt16LE(2);
        if (count > 32767 || input.length !== 4 + count * 4) throw new Error('Invalid sparse length');
        for (let index = 0; index < count; index++) {
          const entry = input.readUInt32LE(4 + index * 4);
          result.sparse.set(entry >>> 6, entry & 63);
        }
        return result;
      }
      if (result.precision > 16) throw new Error('Invalid dense precision');
      const count = 1 << result.precision;
      const baseline = input[2]!;
      const deltaEnd = 3 + count / 2;
      if (input.length < deltaEnd + (format === 1 ? 3 : 2)) throw new Error('Invalid dense length');
      const registers = new Uint8Array(count);
      for (let index = 0; index < count; index++) {
        const delta = (input[3 + (index >>> 1)]! >>> (index % 2 === 0 ? 4 : 0)) & 15;
        registers[index] = baseline + delta;
      }
      if (format === 1) {
        const index = input.readInt16LE(deltaEnd);
        const overflow = input[deltaEnd + 2]!;
        if (input.length !== deltaEnd + 3 || index >= count) throw new Error('Invalid dense overflow');
        if (index >= 0 && overflow > 0) registers[index] = registers[index]! + overflow;
      } else {
        const overflows = input.readUInt16LE(deltaEnd);
        if (overflows > count || input.length !== deltaEnd + 2 + overflows * 3) throw new Error('Invalid dense overflow');
        for (let index = 0; index < overflows; index++) {
          const bucket = input.readUInt16LE(deltaEnd + 2 + index * 2);
          const value = input[deltaEnd + 2 + overflows * 2 + index]!;
          if (bucket >= count || value === 0) throw new Error('Invalid dense overflow');
          registers[bucket] = registers[bucket]! + value;
        }
      }
      result.registers = registers;
      return result;
    } catch (error) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', error instanceof Error ? error.message : 'Invalid HyperLogLog');
    }
  }

  static deserialize(bytes: Uint8Array): HyperLogLog {
    const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (input.length < 2) throw new Error('Invalid HyperLogLog state');
    const result = new HyperLogLog(input[0]!);
    if (input[1] === 1) {
      if (input.length !== 2 + (1 << result.precision)) throw new Error('Invalid HyperLogLog registers');
      result.registers = Uint8Array.from(input.subarray(2));
    } else if (input[1] === 0 && (input.length - 2) % 5 === 0) {
      for (let offset = 2; offset < input.length; offset += 5) {
        const prefix = input.readUInt32LE(offset);
        const zeros = input[offset + 4]!;
        if (prefix >= 1 << prefixBits || zeros > 64 - prefixBits) throw new Error('Invalid HyperLogLog entry');
        result.sparse.set(prefix, zeros);
      }
      result.makeDenseIfNeeded();
    } else throw new Error('Invalid HyperLogLog state');
    return result;
  }
}

function correctBias(estimate: number, precision: number): number {
  const estimates = RAW_ESTIMATES[precision - 4]!;
  const biases = BIAS[precision - 4]!;
  if (estimate < estimates[0]! || estimate > estimates[estimates.length - 1]!) return estimate;
  let lower = 0;
  let upper = estimates.length - 1;
  while (lower <= upper) {
    const middle = (lower + upper) >>> 1;
    if (estimates[middle]! === estimate) return estimate - biases[middle]!;
    if (estimates[middle]! < estimate) lower = middle + 1;
    else upper = middle - 1;
  }
  const x0 = estimates[upper]!;
  const x1 = estimates[lower]!;
  const y0 = biases[upper]!;
  const y1 = biases[lower]!;
  return estimate - (y0 + (estimate - x0) * (y1 - y0) / (x1 - x0));
}
