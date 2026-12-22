import type { VariantValue } from '../types.js';
import { decodeVariant, type VariantNode } from './variant-codec.js';

export function canonicalVariantDecimal(value: bigint, scale: number): readonly [string, number] {
  while (scale > 0 && value % 10n === 0n) {
    value /= 10n;
    scale--;
  }
  return [value.toString(), scale];
}

export function exactVariantFloat(value: number): readonly [string, number] | undefined {
  if (!Number.isFinite(value)) return undefined;
  if (value === 0) return ['0', 0];
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeDoubleLE(Math.abs(value));
  const bits = bytes.readBigUInt64LE();
  const exponent = Number((bits >> 52n) & 2047n);
  let significand = bits & ((1n << 52n) - 1n);
  if (exponent !== 0) significand |= 1n << 52n;
  let shift = exponent === 0 ? -1074 : exponent - 1075;
  while (shift < 0 && significand % 2n === 0n) {
    significand >>= 1n;
    shift++;
  }
  const scale = Math.max(0, -shift);
  if (scale > 38 || Math.abs(value) >= 1e38) return undefined;
  let unscaled = shift < 0 ? significand * 5n ** BigInt(scale) : significand << BigInt(shift);
  if (value < 0) unscaled = -unscaled;
  if ((unscaled < 0n ? -unscaled : unscaled) >= (1n << 127n)) return undefined;
  return canonicalVariantDecimal(unscaled, scale);
}

function nodeKey(node: VariantNode): unknown {
  switch (node.kind) {
    case 'integer': return ['number', ...canonicalVariantDecimal(node.value, 0)];
    case 'decimal': return ['number', ...canonicalVariantDecimal(node.value, node.scale)];
    case 'float': {
      const exact = exactVariantFloat(node.value);
      return exact === undefined ? ['float', String(node.value)] : ['number', ...exact];
    }
    case 'timestampMicros': return ['timestamp', (node.value * 1000n).toString()];
    case 'timestampNanos': return ['timestamp', node.value.toString()];
    case 'timestampUtcMicros': return ['timestampUtc', (node.value * 1000n).toString()];
    case 'timestampUtcNanos': return ['timestampUtc', node.value.toString()];
    case 'array': return ['array', node.values.map(nodeKey)];
    case 'object': return ['object', node.entries.map(([name, value]) => [name, nodeKey(value)])];
    case 'null': return ['null'];
    default: return [node.kind, node.value.toString()];
  }
}

function hasNaN(node: VariantNode): boolean {
  if (node.kind === 'float') return Number.isNaN(node.value);
  if (node.kind === 'array') return node.values.some(hasNaN);
  if (node.kind === 'object') return node.entries.some(([, value]) => hasNaN(value));
  return false;
}

export function variantKey(value: VariantValue): string {
  return JSON.stringify(nodeKey(decodeVariant(value)));
}

export function variantContainsNaN(value: VariantValue): boolean {
  return hasNaN(decodeVariant(value));
}

export function variantEquals(left: VariantValue, right: VariantValue): boolean {
  const a = decodeVariant(left), b = decodeVariant(right);
  return !hasNaN(a) && !hasNaN(b) && JSON.stringify(nodeKey(a)) === JSON.stringify(nodeKey(b));
}
