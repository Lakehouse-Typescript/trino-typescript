/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { createHash, createHmac } from 'node:crypto';
import { isCharacterType, isIntegerType, isNumberValue, type TrinoType, type TrinoValue } from '../types.js';
import { numberToDouble } from './number.js';
import { trimCharPadding } from './characters.js';

const MASK_64 = (1n << 64n) - 1n;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const INT32_MIN = -(1n << 31n);
const INT32_MAX = (1n << 31n) - 1n;
const MAGIC_CONSTANT = 0xdeadbeefdeadbeefn;

const binaryFunctionNames = new Set([
  'from_base64', 'to_base64', 'from_base64url', 'to_base64url',
  'from_base32', 'to_base32', 'from_hex', 'to_hex',
  'from_big_endian_32', 'to_big_endian_32', 'from_big_endian_64', 'to_big_endian_64',
  'from_ieee754_32', 'to_ieee754_32', 'from_ieee754_64', 'to_ieee754_64',
  'crc32', 'md5', 'sha1', 'sha256', 'sha512', 'murmur3', 'xxhash64',
  'spooky_hash_v2_32', 'spooky_hash_v2_64',
  'hmac_md5', 'hmac_sha1', 'hmac_sha256', 'hmac_sha512',
]);

export function isBinaryFunction(name: string): boolean {
  return binaryFunctionNames.has(name.toLowerCase());
}

export function binaryFunctionType(name: string, types: readonly TrinoType[]): TrinoType | undefined {
  const normalized = name.toLowerCase();
  const unaryBinaryResults: Readonly<Record<string, TrinoType>> = {
    to_base64: 'varchar',
    to_base64url: 'varchar',
    to_base32: 'varchar',
    to_hex: 'varchar',
    from_big_endian_32: 'integer',
    from_big_endian_64: 'bigint',
    from_ieee754_32: 'real',
    from_ieee754_64: 'double',
    crc32: 'bigint',
    md5: 'varbinary',
    sha1: 'varbinary',
    sha256: 'varbinary',
    sha512: 'varbinary',
    murmur3: 'varbinary',
    xxhash64: 'varbinary',
    spooky_hash_v2_32: 'varbinary',
    spooky_hash_v2_64: 'varbinary',
  };
  if (normalized in unaryBinaryResults) {
    requireArity(normalized, types, 1);
    requireBinaryType(normalized, types, [0]);
    return unaryBinaryResults[normalized];
  }
  if (['from_base64', 'from_base64url', 'from_base32', 'from_hex'].includes(normalized)) {
    requireArity(normalized, types, 1);
    const type = types[0] ?? 'unknown';
    if (type !== 'unknown' && type !== 'varbinary' && !isCharacterType(type)) {
      throw new Error('Function ' + normalized + ' requires a VARCHAR or VARBINARY argument');
    }
    return 'varbinary';
  }
  if (normalized === 'to_big_endian_32') {
    requireArity(normalized, types, 1);
    requireIntegerType(normalized, types, 0);
    return 'varbinary';
  }
  if (normalized === 'to_big_endian_64') {
    requireArity(normalized, types, 1);
    requireIntegerType(normalized, types, 0);
    return 'varbinary';
  }
  if (normalized === 'to_ieee754_32') {
    requireArity(normalized, types, 1);
    requireNumericType(normalized, types, 0);
    return 'varbinary';
  }
  if (normalized === 'to_ieee754_64') {
    requireArity(normalized, types, 1);
    requireNumericType(normalized, types, 0);
    return 'varbinary';
  }
  if (['hmac_md5', 'hmac_sha1', 'hmac_sha256', 'hmac_sha512'].includes(normalized)) {
    requireArity(normalized, types, 2);
    requireBinaryType(normalized, types, [0, 1]);
    return 'varbinary';
  }
  return undefined;
}

export function evaluateBinaryFunction(name: string, args: readonly TrinoValue[]): TrinoValue {
  const normalized = name.toLowerCase();
  if (args.some((argument) => argument === null)) return null;
  switch (normalized) {
    case 'to_base64':
      return Buffer.from(requireBinaryValue(normalized, args, 0)).toString('base64');
    case 'from_base64':
      return decodeBase64(normalized, args, false);
    case 'to_base64url':
      return Buffer.from(requireBinaryValue(normalized, args, 0)).toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    case 'from_base64url':
      return decodeBase64(normalized, args, true);
    case 'to_base32':
      return encodeBase32(requireBinaryValue(normalized, args, 0));
    case 'from_base32':
      return decodeBase32(requireTextValue(normalized, args, 0));
    case 'to_hex':
      return Buffer.from(requireBinaryValue(normalized, args, 0)).toString('hex').toUpperCase();
    case 'from_hex':
      return decodeHex(requireTextValue(normalized, args, 0));
    case 'to_big_endian_32': {
      const value = requireIntegerValue(normalized, args, 0);
      if (value < INT32_MIN || value > INT32_MAX) throw new Error('Value is out of range for INTEGER');
      const output = Buffer.allocUnsafe(4);
      output.writeInt32BE(Number(value));
      return new Uint8Array(output);
    }
    case 'from_big_endian_32': {
      const input = requireBinaryValue(normalized, args, 0);
      requireByteLength(normalized, input, 4);
      return BigInt(Buffer.from(input).readInt32BE());
    }
    case 'to_big_endian_64': {
      const value = requireIntegerValue(normalized, args, 0);
      if (value < INT64_MIN || value > INT64_MAX) throw new Error('Value is out of range for BIGINT');
      const output = Buffer.allocUnsafe(8);
      output.writeBigInt64BE(value);
      return new Uint8Array(output);
    }
    case 'from_big_endian_64': {
      const input = requireBinaryValue(normalized, args, 0);
      requireByteLength(normalized, input, 8);
      return Buffer.from(input).readBigInt64BE();
    }
    case 'to_ieee754_32': {
      const view = new DataView(new ArrayBuffer(4));
      view.setFloat32(0, numericValue(args[0]!), false);
      return new Uint8Array(view.buffer);
    }
    case 'from_ieee754_32': {
      const input = requireBinaryValue(normalized, args, 0);
      requireByteLength(normalized, input, 4);
      return new DataView(input.buffer, input.byteOffset, 4).getFloat32(0, false);
    }
    case 'to_ieee754_64': {
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, numericValue(args[0]!), false);
      return new Uint8Array(view.buffer);
    }
    case 'from_ieee754_64': {
      const input = requireBinaryValue(normalized, args, 0);
      requireByteLength(normalized, input, 8);
      return new DataView(input.buffer, input.byteOffset, 8).getFloat64(0, false);
    }
    case 'crc32':
      return BigInt(crc32(requireBinaryValue(normalized, args, 0)));
    case 'md5':
    case 'sha1':
    case 'sha256':
    case 'sha512':
      return digest(normalized, requireBinaryValue(normalized, args, 0));
    case 'hmac_md5':
    case 'hmac_sha1':
    case 'hmac_sha256':
    case 'hmac_sha512':
      return new Uint8Array(createHmac(normalized.slice(5), requireBinaryValue(normalized, args, 1))
        .update(requireBinaryValue(normalized, args, 0)).digest());
    case 'murmur3':
      return murmur3Hash128(requireBinaryValue(normalized, args, 0));
    case 'xxhash64':
      return unsignedIntegerToBytes(xxhash64(requireBinaryValue(normalized, args, 0)), 8, 'big');
    case 'spooky_hash_v2_32':
      return unsignedIntegerToBytes(spookyHash64(requireBinaryValue(normalized, args, 0)) & 0xffff_ffffn, 4, 'big');
    case 'spooky_hash_v2_64':
      return unsignedIntegerToBytes(spookyHash64(requireBinaryValue(normalized, args, 0)), 8, 'big');
    default:
      throw new Error('Unsupported binary function ' + name);
  }
}

export function binarySubstring(source: Uint8Array, start: bigint, length?: bigint): Uint8Array {
  const resultLength = length ?? BigInt(source.byteLength) - start + 1n;
  if (start === 0n || resultLength <= 0n || source.byteLength === 0) return new Uint8Array();
  let indexStart = start > 0n ? start - 1n : BigInt(source.byteLength) + start;
  if (indexStart < 0n || indexStart >= BigInt(source.byteLength)) return new Uint8Array();
  const indexEnd = indexStart + resultLength > BigInt(source.byteLength)
    ? BigInt(source.byteLength)
    : indexStart + resultLength;
  return Uint8Array.from(source.subarray(Number(indexStart), Number(indexEnd)));
}

export function padBinary(
  input: Uint8Array,
  targetLength: bigint,
  padding: Uint8Array,
  side: 'left' | 'right',
): Uint8Array {
  if (targetLength < 0n || targetLength > 2_147_483_647n) {
    throw new Error('Target length must be in the range [0..2147483647]');
  }
  if (padding.byteLength === 0) throw new Error('Padding bytes must not be empty');
  const target = Number(targetLength);
  if (input.byteLength === target) return Uint8Array.from(input);
  if (input.byteLength > target) return Uint8Array.from(input.subarray(0, target));

  const result = new Uint8Array(target);
  const fillLength = target - input.byteLength;
  const padOffset = side === 'left' ? 0 : input.byteLength;
  const sourceOffset = side === 'left' ? fillLength : 0;
  result.set(input, sourceOffset);
  for (let offset = 0; offset < fillLength; offset++) {
    result[padOffset + offset] = padding[offset % padding.byteLength]!;
  }
  return result;
}

export function reverseBinary(input: Uint8Array): Uint8Array {
  return Uint8Array.from(input).reverse();
}

function requireArity(name: string, types: readonly TrinoType[], arity: number): void {
  if (types.length !== arity) throw new Error(name + ' requires ' + arity + ' argument' + (arity === 1 ? '' : 's'));
}

function requireBinaryType(name: string, types: readonly TrinoType[], indexes: readonly number[]): void {
  for (const index of indexes) {
    const type = types[index] ?? 'unknown';
    if (type !== 'unknown' && type !== 'varbinary') {
      throw new Error('Function ' + name + ' requires VARBINARY arguments');
    }
  }
}

function requireIntegerType(name: string, types: readonly TrinoType[], index: number): void {
  const type = types[index] ?? 'unknown';
  if (type !== 'unknown' && !isIntegerType(type)) {
    throw new Error('Function ' + name + ' requires integer arguments');
  }
}

function requireNumericType(name: string, types: readonly TrinoType[], index: number): void {
  const type = types[index] ?? 'unknown';
  if (type !== 'unknown' && !isIntegerType(type) && type !== 'real' && type !== 'double'
    && !/^decimal\(\d+,\d+\)$/i.test(type) && type !== 'number') {
    throw new Error('Function ' + name + ' requires a numeric argument');
  }
}

function requireBinaryValue(name: string, args: readonly TrinoValue[], index: number): Uint8Array {
  const value = args[index];
  if (!(value instanceof Uint8Array)) throw new Error(name + ' requires a VARBINARY argument');
  return value;
}

function requireTextValue(name: string, args: readonly TrinoValue[], index: number): string {
  const value = args[index];
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (value !== null && typeof value === 'object' && 'kind' in value && value.kind === 'char'
    && 'value' in value && typeof value.value === 'string') {
    return trimCharPadding(value.value);
  }
  throw new Error(name + ' requires a VARCHAR or VARBINARY argument');
}

function requireIntegerValue(name: string, args: readonly TrinoValue[], index: number): bigint {
  const value = args[index];
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(name + ' requires an integer argument');
}

function numericValue(value: TrinoValue): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (isNumberValue(value)) return numberToDouble(value);
  if (value !== null && typeof value === 'object' && 'kind' in value && value.kind === 'decimal'
    && 'unscaled' in value && typeof value.unscaled === 'bigint'
    && 'scale' in value && typeof value.scale === 'number') {
    return Number(value.unscaled) / (10 ** value.scale);
  }
  throw new Error('IEEE754 conversion requires a numeric value');
}

function requireByteLength(name: string, input: Uint8Array, expected: number): void {
  if (input.byteLength !== expected) {
    throw new Error(name + ' expected ' + expected + '-byte input, but got ' + input.byteLength);
  }
}

function decodeBase64(name: string, args: readonly TrinoValue[], urlSafe: boolean): Uint8Array {
  const encoded = requireTextValue(name, args, 0);
  const alphabet = urlSafe ? /^[A-Za-z0-9_-]*={0,2}$/ : /^[A-Za-z0-9+/]*={0,2}$/;
  const paddingMatch = /=+$/.exec(encoded);
  const paddingLength = paddingMatch?.[0].length ?? 0;
  const content = paddingLength === 0 ? encoded : encoded.slice(0, -paddingLength);
  const requiredPadding = (4 - content.length % 4) % 4;
  if (!alphabet.test(encoded) || content.length % 4 === 1
    || paddingLength > 0 && (encoded.length % 4 !== 0 || paddingLength !== requiredPadding)) {
    throw new Error('Invalid base64 input');
  }
  const padded = content + '='.repeat(requiredPadding);
  const decoded = Buffer.from(padded, urlSafe ? 'base64url' : 'base64');
  return new Uint8Array(decoded);
}

function encodeBase32(input: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let accumulator = 0;
  let bits = 0;
  let result = '';
  for (const byte of input) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(accumulator >>> bits) & 31]!;
    }
  }
  if (bits > 0) result += alphabet[(accumulator << (5 - bits)) & 31]!;
  while (result.length % 8 !== 0 && input.byteLength > 0) result += '=';
  return result;
}

function decodeBase32(encoded: string): Uint8Array {
  const paddingMatch = /=+$/.exec(encoded);
  const paddingLength = paddingMatch?.[0].length ?? 0;
  const content = paddingLength === 0 ? encoded : encoded.slice(0, -paddingLength);
  const validRemainders = new Set([0, 2, 4, 5, 7]);
  const expectedPadding = [0, 0, 6, 0, 4, 3, 0, 1][content.length % 8]!;
  if (!/^[A-Za-z2-7]*={0,6}$/.test(encoded)
    || !validRemainders.has(content.length % 8)
    || paddingLength > 0 && (encoded.length % 8 !== 0 || paddingLength !== expectedPadding)) {
    throw new Error('Invalid base32 input');
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const character of content.toUpperCase()) {
    accumulator = (accumulator << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >>> bits) & 0xff);
    }
  }
  if (bits > 0 && (accumulator & ((1 << bits) - 1)) !== 0) throw new Error('Invalid base32 input');
  return Uint8Array.from(bytes);
}

function decodeHex(encoded: string): Uint8Array {
  if (encoded.length % 2 !== 0) throw new Error('Invalid hex input length ' + encoded.length);
  if (!/^[0-9a-fA-F]*$/.test(encoded)) throw new Error('Invalid hex input');
  return new Uint8Array(Buffer.from(encoded, 'hex'));
}

function digest(algorithm: string, input: Uint8Array): Uint8Array {
  return new Uint8Array(createHash(algorithm).update(input).digest());
}

function crc32(input: Uint8Array): number {
  let crc = 0xffff_ffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb8_8320 : 0);
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function unsignedIntegerToBytes(value: bigint, length: number, endian: 'big' | 'little'): Uint8Array {
  let remaining = value & MASK_64;
  const result = new Uint8Array(length);
  for (let index = 0; index < length; index++) {
    const position = endian === 'big' ? length - index - 1 : index;
    result[position] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return result;
}

function readUnsignedLittleEndian(input: Uint8Array, offset: number, length: number): bigint {
  let result = 0n;
  for (let index = 0; index < length; index++) {
    result |= BigInt(input[offset + index] ?? 0) << BigInt(index * 8);
  }
  return result;
}

function rotateLeft64(value: bigint, distance: number): bigint {
  const rotation = BigInt(distance);
  return ((value << rotation) | (value >> (64n - rotation))) & MASK_64;
}

function xxhash64(input: Uint8Array): bigint {
  const prime1 = 0x9e3779b185ebca87n;
  const prime2 = 0xc2b2ae3d27d4eb4fn;
  const prime3 = 0x165667b19e3779f9n;
  const prime4 = 0x85ebca77c2b2ae63n;
  const prime5 = 0x27d4eb2f165667c5n;
  const round = (accumulator: bigint, value: bigint): bigint =>
    (rotateLeft64((accumulator + value * prime2) & MASK_64, 31) * prime1) & MASK_64;
  const mergeRound = (accumulator: bigint, value: bigint): bigint =>
    ((accumulator ^ round(0n, value)) * prime1 + prime4) & MASK_64;
  let offset = 0;
  let hash: bigint;
  if (input.byteLength >= 32) {
    let v1 = (prime1 + prime2) & MASK_64;
    let v2 = prime2;
    let v3 = 0n;
    let v4 = (-prime1) & MASK_64;
    const limit = input.byteLength - 32;
    do {
      v1 = round(v1, readUnsignedLittleEndian(input, offset, 8));
      v2 = round(v2, readUnsignedLittleEndian(input, offset + 8, 8));
      v3 = round(v3, readUnsignedLittleEndian(input, offset + 16, 8));
      v4 = round(v4, readUnsignedLittleEndian(input, offset + 24, 8));
      offset += 32;
    } while (offset <= limit);
    hash = (rotateLeft64(v1, 1) + rotateLeft64(v2, 7)
      + rotateLeft64(v3, 12) + rotateLeft64(v4, 18)) & MASK_64;
    hash = mergeRound(hash, v1);
    hash = mergeRound(hash, v2);
    hash = mergeRound(hash, v3);
    hash = mergeRound(hash, v4);
  } else {
    hash = prime5;
  }
  hash = (hash + BigInt(input.byteLength)) & MASK_64;
  while (offset + 8 <= input.byteLength) {
    hash ^= round(0n, readUnsignedLittleEndian(input, offset, 8));
    hash = (rotateLeft64(hash, 27) * prime1 + prime4) & MASK_64;
    offset += 8;
  }
  if (offset + 4 <= input.byteLength) {
    hash ^= (readUnsignedLittleEndian(input, offset, 4) * prime1) & MASK_64;
    hash = (rotateLeft64(hash, 23) * prime2 + prime3) & MASK_64;
    offset += 4;
  }
  while (offset < input.byteLength) {
    hash ^= (BigInt(input[offset]!) * prime5) & MASK_64;
    hash = (rotateLeft64(hash, 11) * prime1) & MASK_64;
    offset++;
  }
  hash ^= hash >> 33n;
  hash = (hash * prime2) & MASK_64;
  hash ^= hash >> 29n;
  hash = (hash * prime3) & MASK_64;
  hash ^= hash >> 32n;
  return hash & MASK_64;
}

function fmix64(value: bigint): bigint {
  let result = value & MASK_64;
  result ^= result >> 33n;
  result = (result * 0xff51afd7ed558ccdn) & MASK_64;
  result ^= result >> 33n;
  result = (result * 0xc4ceb9fe1a85ec53n) & MASK_64;
  result ^= result >> 33n;
  return result & MASK_64;
}

export function murmur3Hash128(input: Uint8Array): Uint8Array {
  const c1 = 0x87c37b91114253d5n;
  const c2 = 0x4cf5ad432745937fn;
  let h1 = 0n;
  let h2 = 0n;
  let offset = 0;
  while (offset + 16 <= input.byteLength) {
    let k1 = readUnsignedLittleEndian(input, offset, 8);
    let k2 = readUnsignedLittleEndian(input, offset + 8, 8);
    k1 = (rotateLeft64((k1 * c1) & MASK_64, 31) * c2) & MASK_64;
    h1 ^= k1;
    h1 = (rotateLeft64(h1, 27) + h2) & MASK_64;
    h1 = (h1 * 5n + 0x52dce729n) & MASK_64;
    k2 = (rotateLeft64((k2 * c2) & MASK_64, 33) * c1) & MASK_64;
    h2 ^= k2;
    h2 = (rotateLeft64(h2, 31) + h1) & MASK_64;
    h2 = (h2 * 5n + 0x38495ab5n) & MASK_64;
    offset += 16;
  }
  const remaining = input.byteLength - offset;
  if (remaining > 8) {
    const k2 = readUnsignedLittleEndian(input, offset + 8, remaining - 8);
    h2 ^= (rotateLeft64((k2 * c2) & MASK_64, 33) * c1) & MASK_64;
  }
  if (remaining > 0) {
    const k1 = readUnsignedLittleEndian(input, offset, Math.min(remaining, 8));
    h1 ^= (rotateLeft64((k1 * c1) & MASK_64, 31) * c2) & MASK_64;
  }
  h1 ^= BigInt(input.byteLength);
  h2 ^= BigInt(input.byteLength);
  h1 = (h1 + h2) & MASK_64;
  h2 = (h2 + h1) & MASK_64;
  h1 = fmix64(h1);
  h2 = fmix64(h2);
  h1 = (h1 + h2) & MASK_64;
  h2 = (h2 + h1) & MASK_64;
  return Uint8Array.from([
    ...unsignedIntegerToBytes(h1, 8, 'little'),
    ...unsignedIntegerToBytes(h2, 8, 'little'),
  ]);
}

function addState(state: bigint[], index: number, value: bigint): void {
  state[index] = (state[index]! + value) & MASK_64;
}

function xorState(state: bigint[], index: number, value: bigint): void {
  state[index] = (state[index]! ^ value) & MASK_64;
}

function shortMix(state: bigint[]): void {
  state[2] = rotateLeft64(state[2]!, 50); addState(state, 2, state[3]!); xorState(state, 0, state[2]!);
  state[3] = rotateLeft64(state[3]!, 52); addState(state, 3, state[0]!); xorState(state, 1, state[3]!);
  state[0] = rotateLeft64(state[0]!, 30); addState(state, 0, state[1]!); xorState(state, 2, state[0]!);
  state[1] = rotateLeft64(state[1]!, 41); addState(state, 1, state[2]!); xorState(state, 3, state[1]!);
  state[2] = rotateLeft64(state[2]!, 54); addState(state, 2, state[3]!); xorState(state, 0, state[2]!);
  state[3] = rotateLeft64(state[3]!, 48); addState(state, 3, state[0]!); xorState(state, 1, state[3]!);
  state[0] = rotateLeft64(state[0]!, 38); addState(state, 0, state[1]!); xorState(state, 2, state[0]!);
  state[1] = rotateLeft64(state[1]!, 37); addState(state, 1, state[2]!); xorState(state, 3, state[1]!);
  state[2] = rotateLeft64(state[2]!, 62); addState(state, 2, state[3]!); xorState(state, 0, state[2]!);
  state[3] = rotateLeft64(state[3]!, 34); addState(state, 3, state[0]!); xorState(state, 1, state[3]!);
  state[0] = rotateLeft64(state[0]!, 5); addState(state, 0, state[1]!); xorState(state, 2, state[0]!);
  state[1] = rotateLeft64(state[1]!, 36); addState(state, 1, state[2]!); xorState(state, 3, state[1]!);
}

function shortEnd(state: bigint[]): void {
  xorState(state, 3, state[2]!); state[2] = rotateLeft64(state[2]!, 15); addState(state, 3, state[2]!);
  xorState(state, 0, state[3]!); state[3] = rotateLeft64(state[3]!, 52); addState(state, 0, state[3]!);
  xorState(state, 1, state[0]!); state[0] = rotateLeft64(state[0]!, 26); addState(state, 1, state[0]!);
  xorState(state, 2, state[1]!); state[1] = rotateLeft64(state[1]!, 51); addState(state, 2, state[1]!);
  xorState(state, 3, state[2]!); state[2] = rotateLeft64(state[2]!, 28); addState(state, 3, state[2]!);
  xorState(state, 0, state[3]!); state[3] = rotateLeft64(state[3]!, 9); addState(state, 0, state[3]!);
  xorState(state, 1, state[0]!); state[0] = rotateLeft64(state[0]!, 47); addState(state, 1, state[0]!);
  xorState(state, 2, state[1]!); state[1] = rotateLeft64(state[1]!, 54); addState(state, 2, state[1]!);
  xorState(state, 3, state[2]!); state[2] = rotateLeft64(state[2]!, 32); addState(state, 3, state[2]!);
  xorState(state, 0, state[3]!); state[3] = rotateLeft64(state[3]!, 25); addState(state, 0, state[3]!);
  xorState(state, 1, state[0]!); state[0] = rotateLeft64(state[0]!, 63); addState(state, 1, state[0]!);
}

function shortSpookyHash(input: Uint8Array): bigint {
  const state = [0n, 0n, MAGIC_CONSTANT, MAGIC_CONSTANT];
  let offset = 0;
  while (offset + 32 <= input.byteLength) {
    addState(state, 2, readUnsignedLittleEndian(input, offset, 8));
    addState(state, 3, readUnsignedLittleEndian(input, offset + 8, 8));
    shortMix(state);
    addState(state, 0, readUnsignedLittleEndian(input, offset + 16, 8));
    addState(state, 1, readUnsignedLittleEndian(input, offset + 24, 8));
    offset += 32;
  }
  let remaining = input.byteLength - offset;
  if (remaining >= 16) {
    addState(state, 2, readUnsignedLittleEndian(input, offset, 8));
    addState(state, 3, readUnsignedLittleEndian(input, offset + 8, 8));
    shortMix(state);
    offset += 16;
    remaining -= 16;
  }
  addState(state, 3, BigInt(input.byteLength) << 56n);
  if (remaining === 0) {
    addState(state, 2, MAGIC_CONSTANT);
    addState(state, 3, MAGIC_CONSTANT);
  } else {
    const firstLength = Math.min(remaining, 8);
    addState(state, 2, readUnsignedLittleEndian(input, offset, firstLength));
    if (remaining > 8) addState(state, 3, readUnsignedLittleEndian(input, offset + 8, remaining - 8));
  }
  shortEnd(state);
  return state[0]!;
}

function mixLongBlock(state: bigint[], input: Uint8Array, offset: number): void {
  const words = Array.from({ length: 12 }, (_value, index) => readUnsignedLittleEndian(input, offset + index * 8, 8));
  addState(state, 0, words[0]!); xorState(state, 2, state[10]!); xorState(state, 11, state[0]!);
  state[0] = rotateLeft64(state[0]!, 11); addState(state, 11, state[1]!);
  addState(state, 1, words[1]!); xorState(state, 3, state[11]!); xorState(state, 0, state[1]!);
  state[1] = rotateLeft64(state[1]!, 32); addState(state, 0, state[2]!);
  addState(state, 2, words[2]!); xorState(state, 4, state[0]!); xorState(state, 1, state[2]!);
  state[2] = rotateLeft64(state[2]!, 43); addState(state, 1, state[3]!);
  addState(state, 3, words[3]!); xorState(state, 5, state[1]!); xorState(state, 2, state[3]!);
  state[3] = rotateLeft64(state[3]!, 31); addState(state, 2, state[4]!);
  addState(state, 4, words[4]!); xorState(state, 6, state[2]!); xorState(state, 3, state[4]!);
  state[4] = rotateLeft64(state[4]!, 17); addState(state, 3, state[5]!);
  addState(state, 5, words[5]!); xorState(state, 7, state[3]!); xorState(state, 4, state[5]!);
  state[5] = rotateLeft64(state[5]!, 28); addState(state, 4, state[6]!);
  addState(state, 6, words[6]!); xorState(state, 8, state[4]!); xorState(state, 5, state[6]!);
  state[6] = rotateLeft64(state[6]!, 39); addState(state, 5, state[7]!);
  addState(state, 7, words[7]!); xorState(state, 9, state[5]!); xorState(state, 6, state[7]!);
  state[7] = rotateLeft64(state[7]!, 57); addState(state, 6, state[8]!);
  addState(state, 8, words[8]!); xorState(state, 10, state[6]!); xorState(state, 7, state[8]!);
  state[8] = rotateLeft64(state[8]!, 55); addState(state, 7, state[9]!);
  addState(state, 9, words[9]!); xorState(state, 11, state[7]!); xorState(state, 8, state[9]!);
  state[9] = rotateLeft64(state[9]!, 54); addState(state, 8, state[10]!);
  addState(state, 10, words[10]!); xorState(state, 0, state[8]!); xorState(state, 9, state[10]!);
  state[10] = rotateLeft64(state[10]!, 22); addState(state, 9, state[11]!);
  addState(state, 11, words[11]!); xorState(state, 1, state[9]!); xorState(state, 10, state[11]!);
  state[11] = rotateLeft64(state[11]!, 46); addState(state, 10, state[0]!);
}

function longEnd(state: bigint[]): void {
  for (let round = 0; round < 3; round++) {
    addState(state, 11, state[1]!); xorState(state, 2, state[11]!);
    state[1] = rotateLeft64(state[1]!, 44); addState(state, 0, state[2]!);
    xorState(state, 3, state[0]!); state[2] = rotateLeft64(state[2]!, 15); addState(state, 1, state[3]!);
    xorState(state, 4, state[1]!); state[3] = rotateLeft64(state[3]!, 34); addState(state, 2, state[4]!);
    xorState(state, 5, state[2]!); state[4] = rotateLeft64(state[4]!, 21); addState(state, 3, state[5]!);
    xorState(state, 6, state[3]!); state[5] = rotateLeft64(state[5]!, 38); addState(state, 4, state[6]!);
    xorState(state, 7, state[4]!); state[6] = rotateLeft64(state[6]!, 33); addState(state, 5, state[7]!);
    xorState(state, 8, state[5]!); state[7] = rotateLeft64(state[7]!, 10); addState(state, 6, state[8]!);
    xorState(state, 9, state[6]!); state[8] = rotateLeft64(state[8]!, 13); addState(state, 7, state[9]!);
    xorState(state, 10, state[7]!); state[9] = rotateLeft64(state[9]!, 38); addState(state, 8, state[10]!);
    xorState(state, 11, state[8]!); state[10] = rotateLeft64(state[10]!, 53); addState(state, 9, state[11]!);
    xorState(state, 0, state[9]!); state[11] = rotateLeft64(state[11]!, 42); addState(state, 10, state[0]!);
    xorState(state, 1, state[10]!); state[0] = rotateLeft64(state[0]!, 54);
  }
}

function longSpookyHash(input: Uint8Array): bigint {
  const state = [
    0n, 0n, MAGIC_CONSTANT, 0n, 0n, MAGIC_CONSTANT,
    0n, 0n, MAGIC_CONSTANT, 0n, 0n, MAGIC_CONSTANT,
  ];
  let offset = 0;
  while (offset + 96 <= input.byteLength) {
    mixLongBlock(state, input, offset);
    offset += 96;
  }
  const remaining = input.byteLength - offset;
  const sequences = Math.floor(remaining / 8);
  for (let index = 0; index < sequences; index++) {
    addState(state, index, readUnsignedLittleEndian(input, offset + index * 8, 8));
  }
  addState(state, sequences, readUnsignedLittleEndian(input, offset + sequences * 8, remaining % 8));
  addState(state, 11, BigInt(remaining) << 56n);
  longEnd(state);
  return state[0]!;
}

function spookyHash64(input: Uint8Array): bigint {
  return input.byteLength < 192 ? shortSpookyHash(input) : longSpookyHash(input);
}
