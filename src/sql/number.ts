import { TrinoSqlError } from './errors.js';
import type { NumberSpecialValue, NumberValue } from '../types.js';

export const MAX_NUMBER_PRECISION = 200;
export const MIN_NUMBER_SCALE = -16_384;
export const MAX_NUMBER_SCALE = 16_383;

export type NumberOperator = '+' | '-' | '*' | '/' | '%';

export function numberFromString(input: string): NumberValue {
  const value = input.trim();
  if (/^nan$/i.test(value)) return numberSpecial('NaN');
  if (/^\+?infinity$/i.test(value)) return numberSpecial('Infinity');
  if (/^-infinity$/i.test(value)) return numberSpecial('-Infinity');

  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(value);
  if (match === null) throw new Error(`Invalid NUMBER value ${input}`);
  const integerPart = match[2] ?? '0';
  const fractionPart = match[3] ?? match[4] ?? '';
  const exponent = Number(match[5] ?? '0');
  if (!Number.isSafeInteger(exponent)) throw new Error('NUMBER scale is out of range');
  const digits = `${integerPart}${fractionPart}`.replace(/^0+/, '') || '0';
  let unscaled = BigInt(digits);
  if (match[1] === '-') unscaled = -unscaled;
  return numberFromParts(unscaled, fractionPart.length - exponent);
}

export function numberFromParts(unscaled: bigint, scale: number): NumberValue {
  if (!Number.isSafeInteger(scale)) throw new Error('NUMBER scale is out of range');
  if (unscaled === 0n) return { kind: 'number', unscaled: 0n, scale: 0 };

  let normalized = unscaled;
  let normalizedScale = scale;
  while (normalized % 10n === 0n) {
    normalized /= 10n;
    normalizedScale--;
  }

  const precision = numberDigits(normalized);
  if (precision > MAX_NUMBER_PRECISION) {
    const droppedDigits = precision - MAX_NUMBER_PRECISION;
    normalized = roundUnscaled(normalized, droppedDigits);
    normalizedScale -= droppedDigits;
    if (normalized === 0n) return { kind: 'number', unscaled: 0n, scale: 0 };
    while (normalized % 10n === 0n) {
      normalized /= 10n;
      normalizedScale--;
    }
  }

  if (normalizedScale < MIN_NUMBER_SCALE || normalizedScale > MAX_NUMBER_SCALE) {
    throw new Error('NUMBER scale is out of range');
  }
  return { kind: 'number', unscaled: normalized, scale: normalizedScale };
}

export function numberSpecial(special: NumberSpecialValue): NumberValue {
  return { kind: 'number', special };
}

export function numberToString(value: NumberValue): string {
  if ('special' in value) return value.special;
  if (value.unscaled === 0n) return '0';

  const negative = value.unscaled < 0n;
  const digits = (negative ? -value.unscaled : value.unscaled).toString();
  const sign = negative ? '-' : '';
  const exponent = digits.length - value.scale - 1;
  if (value.scale >= 0 && exponent >= -6) {
    if (value.scale === 0) return `${sign}${digits}`;
    if (value.scale >= digits.length) {
      return `${sign}0.${'0'.repeat(value.scale - digits.length)}${digits}`;
    }
    const split = digits.length - value.scale;
    return `${sign}${digits.slice(0, split)}.${digits.slice(split)}`;
  }

  const mantissa = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
  return `${sign}${mantissa}E${exponent >= 0 ? `+${exponent}` : exponent}`;
}

export function numberCanonicalString(value: NumberValue): string {
  if ('special' in value) return value.special;
  if (value.unscaled === 0n) return '0';
  const negative = value.unscaled < 0n;
  const digits = (negative ? -value.unscaled : value.unscaled).toString();
  const sign = negative ? '-' : '';
  if (value.scale <= 0) return `${sign}${digits}${'0'.repeat(-value.scale)}`;
  if (value.scale >= digits.length) {
    return `${sign}0.${'0'.repeat(value.scale - digits.length)}${digits}`;
  }
  const split = digits.length - value.scale;
  return `${sign}${digits.slice(0, split)}.${digits.slice(split)}`;
}

export function numberCompare(left: NumberValue, right: NumberValue): number {
  if (!isFiniteNumber(left) || !isFiniteNumber(right)) {
    const leftOrder = isFiniteNumber(left) ? 1 : specialOrder(left.special);
    const rightOrder = isFiniteNumber(right) ? 1 : specialOrder(right.special);
    return leftOrder < rightOrder ? -1 : leftOrder > rightOrder ? 1 : 0;
  }

  const leftUnscaled = left.unscaled;
  const rightUnscaled = right.unscaled;
  if (leftUnscaled === 0n) return rightUnscaled === 0n ? 0 : rightUnscaled < 0n ? 1 : -1;
  if (rightUnscaled === 0n) return leftUnscaled < 0n ? -1 : 1;
  if ((leftUnscaled < 0n) !== (rightUnscaled < 0n)) return leftUnscaled < 0n ? -1 : 1;

  const leftMagnitude = leftUnscaled < 0n ? -leftUnscaled : leftUnscaled;
  const rightMagnitude = rightUnscaled < 0n ? -rightUnscaled : rightUnscaled;
  const leftExponent = numberDigits(leftMagnitude) - left.scale;
  const rightExponent = numberDigits(rightMagnitude) - right.scale;
  if (leftExponent !== rightExponent) {
    const magnitudeOrder = leftExponent < rightExponent ? -1 : 1;
    return leftUnscaled < 0n ? -magnitudeOrder : magnitudeOrder;
  }

  const scale = Math.max(left.scale, right.scale);
  const a = leftMagnitude * powerOfTen(scale - left.scale);
  const b = rightMagnitude * powerOfTen(scale - right.scale);
  const magnitudeOrder = a < b ? -1 : a > b ? 1 : 0;
  return leftUnscaled < 0n ? -magnitudeOrder : magnitudeOrder;
}

export function numberEquals(left: NumberValue, right: NumberValue): boolean {
  if (('special' in left && left.special === 'NaN') || ('special' in right && right.special === 'NaN')) return false;
  return numberCompare(left, right) === 0;
}

export function numberArithmetic(operator: NumberOperator, left: NumberValue, right: NumberValue): NumberValue {
  if (operator === '-') return numberAdd(left, numberNegate(right));
  if (operator === '+') return numberAdd(left, right);
  if (operator === '*') return numberMultiply(left, right);
  if (operator === '/') return numberDivide(left, right);
  return numberModulo(left, right);
}

export function numberNegate(value: NumberValue): NumberValue {
  if (!('special' in value)) return numberFromParts(-value.unscaled, value.scale);
  if (value.special === 'NaN') return value;
  return numberSpecial(value.special === 'Infinity' ? '-Infinity' : 'Infinity');
}

export function numberAbs(value: NumberValue): NumberValue {
  if ('special' in value) return value.special === '-Infinity' ? numberSpecial('Infinity') : value;
  return value.unscaled < 0n ? numberFromParts(-value.unscaled, value.scale) : value;
}

export function numberRound(value: NumberValue, scale: number): NumberValue {
  if (!Number.isSafeInteger(scale)) throw new Error('round requires an integer scale');
  if ('special' in value || value.scale <= scale) return value;
  const droppedDigits = value.scale - scale;
  return numberFromParts(roundUnscaled(value.unscaled, droppedDigits), scale);
}

export function numberToDouble(value: NumberValue): number {
  if ('special' in value) {
    if (value.special === 'NaN') return Number.NaN;
    return value.special === 'Infinity' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  }
  return Number(numberToString(value));
}

export function numberToBigInt(value: NumberValue): bigint {
  if ('special' in value) throw new Error(`Cannot cast NUMBER '${numberToString(value)}' to BIGINT`);
  if (value.scale <= 0) return value.unscaled * powerOfTen(-value.scale);
  return roundUnscaled(value.unscaled, value.scale);
}

function numberAdd(left: NumberValue, right: NumberValue): NumberValue {
  if ('special' in left) {
    if (left.special === 'NaN') return left;
    if ('special' in right) {
      if (right.special === 'NaN') return right;
      if (right.special === left.special) return left;
      return numberSpecial('NaN');
    }
    return left;
  }
  if ('special' in right) return right;

  const scale = Math.max(left.scale, right.scale);
  const a = left.unscaled * powerOfTen(scale - left.scale);
  const b = right.unscaled * powerOfTen(scale - right.scale);
  return numberFromParts(a + b, scale);
}

function numberMultiply(left: NumberValue, right: NumberValue): NumberValue {
  if ('special' in left && left.special === 'NaN') return left;
  if ('special' in right && right.special === 'NaN') return right;
  const leftInfinity = infinitySign(left);
  const rightInfinity = infinitySign(right);
  if (leftInfinity !== undefined || rightInfinity !== undefined) {
    if (leftInfinity !== undefined && rightInfinity !== undefined) {
      return numberSpecial(leftInfinity !== rightInfinity ? '-Infinity' : 'Infinity');
    }
    if (leftInfinity !== undefined) {
      if (!isFiniteNumber(right)) return numberSpecial('NaN');
      if (right.unscaled === 0n) return numberSpecial('NaN');
      return numberSpecial(leftInfinity !== (right.unscaled < 0n) ? '-Infinity' : 'Infinity');
    }
    if (!isFiniteNumber(left) || rightInfinity === undefined) return numberSpecial('NaN');
    if (left.unscaled === 0n) return numberSpecial('NaN');
    const negative = (left.unscaled < 0n) !== rightInfinity;
    return numberSpecial(negative ? '-Infinity' : 'Infinity');
  }
  if (!isFiniteNumber(left) || !isFiniteNumber(right)) return numberSpecial('NaN');
  return numberFromParts(left.unscaled * right.unscaled, left.scale + right.scale);
}

function numberDivide(left: NumberValue, right: NumberValue): NumberValue {
  if ('special' in left && left.special === 'NaN') return left;
  if ('special' in right && right.special === 'NaN') return right;
  const leftInfinity = infinitySign(left);
  const rightInfinity = infinitySign(right);
  if (leftInfinity !== undefined) {
    if (rightInfinity !== undefined) return numberSpecial('NaN');
    const rightNegative = !('special' in right) && right.unscaled < 0n;
    return numberSpecial(leftInfinity !== rightNegative ? '-Infinity' : 'Infinity');
  }
  if (rightInfinity !== undefined) return numberFromParts(0n, 0);
  if (!isFiniteNumber(left) || !isFiniteNumber(right)) return numberSpecial('NaN');
  if (right.unscaled === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');

  const resultScale = Math.max(left.scale + numberDigits(right.unscaled) + 1, 6);
  const shift = resultScale - left.scale + right.scale;
  const numerator = shift >= 0 ? left.unscaled * powerOfTen(shift) : left.unscaled;
  const denominator = shift >= 0 ? right.unscaled : right.unscaled * powerOfTen(-shift);
  return numberFromParts(divideRoundHalfUp(numerator, denominator), resultScale);
}

function numberModulo(left: NumberValue, right: NumberValue): NumberValue {
  if ('special' in left && left.special === 'NaN') return left;
  if (infinitySign(left) !== undefined) return numberSpecial('NaN');
  if ('special' in right && right.special === 'NaN') return right;
  if (infinitySign(right) !== undefined) return left;
  if (!isFiniteNumber(left) || !isFiniteNumber(right)) return numberSpecial('NaN');
  if (right.unscaled === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');

  const scale = Math.max(left.scale, right.scale);
  const dividend = left.unscaled * powerOfTen(scale - left.scale);
  const divisor = right.unscaled * powerOfTen(scale - right.scale);
  return numberFromParts(dividend % divisor, scale);
}

function infinitySign(value: NumberValue): boolean | undefined {
  if (!('special' in value)) return undefined;
  if (value.special === 'Infinity') return false;
  if (value.special === '-Infinity') return true;
  return undefined;
}

function isFiniteNumber(value: NumberValue): value is Extract<NumberValue, { readonly unscaled: bigint }> {
  return 'unscaled' in value;
}

function specialOrder(value: NumberSpecialValue): number {
  switch (value) {
    case '-Infinity': return 0;
    case 'Infinity': return 2;
    case 'NaN': return 3;
  }
}

function numberDigits(value: bigint): number {
  return (value < 0n ? -value : value).toString().length;
}

function powerOfTen(exponent: number): bigint {
  if (!Number.isSafeInteger(exponent) || exponent < 0) throw new Error('NUMBER scale is out of range');
  return 10n ** BigInt(exponent);
}

function roundUnscaled(unscaled: bigint, droppedDigits: number): bigint {
  if (droppedDigits <= 0) return unscaled * powerOfTen(-droppedDigits);
  const divisor = powerOfTen(droppedDigits);
  const quotient = unscaled / divisor;
  const remainder = unscaled % divisor;
  const absoluteRemainder = remainder < 0n ? -remainder : remainder;
  if (absoluteRemainder * 2n < divisor) return quotient;
  return quotient + (unscaled < 0n ? -1n : 1n);
}

function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const absoluteRemainder = remainder < 0n ? -remainder : remainder;
  const absoluteDenominator = denominator < 0n ? -denominator : denominator;
  if (absoluteRemainder * 2n < absoluteDenominator) return quotient;
  const negative = (numerator < 0n) !== (denominator < 0n);
  return quotient + (negative ? -1n : 1n);
}
