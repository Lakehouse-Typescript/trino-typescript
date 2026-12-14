import type { IntegerTrinoType, TrinoValue } from '../types.js';

const integerWidths: Readonly<Record<IntegerTrinoType, bigint>> = {
  tinyint: 8n,
  smallint: 16n,
  integer: 32n,
  bigint: 64n,
};

export type BitwiseAggregateMode = 'AND' | 'OR' | 'XOR';

export function isBitwiseAggregate(name: string): boolean {
  return name === 'bitwise_and_agg' || name === 'bitwise_or_agg' || name === 'bitwise_xor_agg';
}

export function bitwiseAggregateMode(name: string): BitwiseAggregateMode {
  switch (name) {
    case 'bitwise_and_agg': return 'AND';
    case 'bitwise_or_agg': return 'OR';
    case 'bitwise_xor_agg': return 'XOR';
    default: throw new Error(`Aggregate ${name} is not a bitwise aggregate`);
  }
}

export function combineBitwiseAggregate(
  mode: BitwiseAggregateMode,
  current: bigint | null,
  input: TrinoValue,
): bigint | null {
  if (input === null) return current;
  const value = BigInt.asIntN(64, integerValue(input, 'bitwise aggregate'));
  if (current === null) return value;
  switch (mode) {
    case 'AND': return BigInt.asIntN(64, current & value);
    case 'OR': return BigInt.asIntN(64, current | value);
    case 'XOR': return BigInt.asIntN(64, current ^ value);
  }
}

export function bitwiseAggregateValues(name: string, values: readonly TrinoValue[]): bigint | null {
  const mode = bitwiseAggregateMode(name);
  return values.reduce<bigint | null>((current, value) => combineBitwiseAggregate(mode, current, value), null);
}

export function evaluateBitwiseFunction(
  name: string,
  args: readonly TrinoValue[],
  valueType: IntegerTrinoType = 'bigint',
): TrinoValue {
  const functionName = name.toLowerCase();
  if (functionName === 'bit_count') {
    requireArity(functionName, args, 2);
    const valueArgument = args[0]!;
    const bitsArgument = args[1]!;
    if (valueArgument === null || bitsArgument === null) return null;
    const value = BigInt.asIntN(64, integerValue(valueArgument, functionName));
    const bits = integerValue(bitsArgument, functionName);
    if (bits === 64n) return BigInt(popcount(BigInt.asUintN(64, value)));
    if (bits <= 1n || bits > 64n) {
      throw new Error(`Bits specified in bit_count must be between 2 and 64, got ${bits}`);
    }
    const signBit = 1n << (bits - 1n);
    const minimum = -signBit;
    const maximum = signBit - 1n;
    if (value < minimum || value > maximum) {
      throw new Error(`Number must be representable with the bits specified. ${value} cannot be represented with ${bits} bits`);
    }
    return BigInt(popcount(BigInt.asUintN(Number(bits), value)));
  }

  if (functionName === 'bitwise_not') {
    requireArity(functionName, args, 1);
    const valueArgument = args[0]!;
    if (valueArgument === null) return null;
    return BigInt.asIntN(64, ~BigInt.asIntN(64, integerValue(valueArgument, functionName)));
  }

  if (functionName === 'bitwise_and' || functionName === 'bitwise_or' || functionName === 'bitwise_xor') {
    requireArity(functionName, args, 2);
    const leftArgument = args[0]!;
    const rightArgument = args[1]!;
    if (leftArgument === null || rightArgument === null) return null;
    const left = BigInt.asIntN(64, integerValue(leftArgument, functionName));
    const right = BigInt.asIntN(64, integerValue(rightArgument, functionName));
    if (functionName === 'bitwise_and') return BigInt.asIntN(64, left & right);
    if (functionName === 'bitwise_or') return BigInt.asIntN(64, left | right);
    return BigInt.asIntN(64, left ^ right);
  }

  requireArity(functionName, args, 2);
  const valueArgument = args[0]!;
  const shiftArgument = args[1]!;
  if (valueArgument === null || shiftArgument === null) return null;
  const width = integerWidths[valueType];
  const value = BigInt.asIntN(Number(width), integerValue(valueArgument, functionName));
  const shift = integerValue(shiftArgument, functionName);
  if (shift >= 64n) {
    if (functionName === 'bitwise_right_shift_arithmetic') return value < 0n ? -1n : 0n;
    return 0n;
  }
  const shiftCount = BigInt.asUintN(6, shift);
  if (functionName === 'bitwise_left_shift') {
    return BigInt.asIntN(Number(width), value << shiftCount);
  }
  if (functionName === 'bitwise_right_shift') {
    if (width < 64n && shift === 0n) return value;
    const unsignedValue = BigInt.asUintN(Number(width), value);
    const result = unsignedValue >> shiftCount;
    return width === 64n ? BigInt.asIntN(64, result) : result;
  }
  if (functionName === 'bitwise_right_shift_arithmetic') {
    return BigInt.asIntN(Number(width), value >> shiftCount);
  }
  throw new Error(`Function ${name} is not registered`);
}

function integerValue(value: TrinoValue, name: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(`${name} requires integer arguments`);
}

function requireArity(name: string, args: readonly TrinoValue[], arity: number): void {
  if (args.length !== arity) throw new Error(`${name} requires ${arity} argument${arity === 1 ? '' : 's'}`);
}

function popcount(value: bigint): number {
  let remaining = value;
  let count = 0;
  while (remaining !== 0n) {
    remaining &= remaining - 1n;
    count++;
  }
  return count;
}
