import { TrinoSqlError } from './errors.js';
import type { IntegerTrinoType } from '../types.js';

const integerLimits: Record<IntegerTrinoType, readonly [bigint, bigint]> = {
  tinyint: [-128n, 127n],
  smallint: [-32768n, 32767n],
  integer: [-2147483648n, 2147483647n],
  bigint: [-(1n << 63n), (1n << 63n) - 1n],
};

export function checkedInteger(value: bigint, type: IntegerTrinoType): bigint {
  const [minimum, maximum] = integerLimits[type];
  if (value < minimum || value > maximum) {
    throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Value is out of range for ' + type);
  }
  return value;
}

export function normalizeUuid(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(normalized)) {
    throw new Error('Invalid UUID value: ' + value);
  }
  return normalized;
}

export function uuidFromBytes(value: Uint8Array): string {
  if (value.byteLength !== 16) throw new Error('UUID binary value must contain exactly 16 bytes');
  const hex = Buffer.from(value).toString('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16)
    + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

export function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index++) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return left.byteLength - right.byteLength;
}

export function binaryKey(value: Uint8Array): string {
  return Buffer.from(value).toString('base64');
}
