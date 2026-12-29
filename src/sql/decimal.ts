import { TrinoSqlError } from './errors.js';
import type { DecimalTrinoType, DecimalTypeParameters, DecimalValue } from '../types.js';
import { decimalType } from '../types.js';

export const MAX_DECIMAL_PRECISION = 38;

export function createDecimalValue(unscaled: bigint, precision: number, scale: number): DecimalValue {
  validateDecimalType(precision, scale);
  if (decimalDigits(unscaled) > precision) throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Decimal value is out of range');
  return { kind: 'decimal', unscaled, precision, scale };
}

export function decimalFromString(
  input: string,
  precision?: number,
  scale?: number,
  allowExponent = false,
): DecimalValue {
  const value = input.trim();
  const expression = allowExponent
    ? /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/
    : /^([+-]?)(\d*)(?:\.(\d*))?$/;
  const match = expression.exec(value);
  if (match === null || ((match[2] ?? '') + (match[3] ?? '')).length === 0) {
    throw new Error(`Invalid decimal value ${input}`);
  }
  const integerPart = match[2] ?? '';
  const fractionPart = match[3] ?? '';
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_DECIMAL_PRECISION) {
    throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Decimal value is out of range');
  }
  const digits = `${integerPart}${fractionPart}`;
  let unscaled = BigInt(digits);
  if (match[1] === '-') unscaled = -unscaled;
  let inferredScale = fractionPart.length - exponent;
  if (inferredScale < 0) {
    unscaled *= powerOfTen(-inferredScale);
    inferredScale = 0;
  }
  const inferredPrecision = Math.max(
    1,
    inferredScale,
    digits.length + Math.max(0, exponent - fractionPart.length),
  );
  if (precision === undefined && scale === undefined) {
    return createDecimalValue(unscaled, inferredPrecision, inferredScale);
  }
  const targetPrecision = precision ?? inferredPrecision;
  const targetScale = scale ?? 0;
  const rescaled = rescaleUnscaled(unscaled, inferredScale, targetScale, 'round');
  return createDecimalValue(rescaled, targetPrecision, targetScale);
}

export function decimalFromNumericLiteral(input: string): DecimalValue {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(input);
  if (match === null) throw new Error(`Invalid decimal literal ${input}`);
  const integerPart = (match[2] ?? '').replace(/^0+/, '') || '0';
  const normalized = `${match[1] ?? ''}${integerPart}${match[3] === undefined ? '' : `.${match[3]}`}`;
  const value = decimalFromString(normalized);
  const integerDigits = integerPart === '0' ? 0 : integerPart.length;
  const precision = Math.max(1, value.scale, integerDigits + value.scale);
  return createDecimalValue(value.unscaled, precision, value.scale);
}

export function decimalFromBigInt(value: bigint, precision = 19): DecimalValue {
  return createDecimalValue(value, precision, 0);
}

export function decimalToString(value: DecimalValue): string {
  const negative = value.unscaled < 0n;
  const digits = (negative ? -value.unscaled : value.unscaled).toString().padStart(value.scale + 1, '0');
  const formatted = value.scale === 0
    ? digits
    : `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`;
  return negative ? `-${formatted}` : formatted;
}

export function decimalKey(value: DecimalValue): string {
  let unscaled = value.unscaled;
  let scale = value.scale;
  while (scale > 0 && unscaled % 10n === 0n) {
    unscaled /= 10n;
    scale--;
  }
  return `${unscaled}:${scale}`;
}

export function decimalCanonicalString(value: DecimalValue): string {
  let unscaled = value.unscaled;
  let scale = value.scale;
  while (scale > 0 && unscaled % 10n === 0n) {
    unscaled /= 10n;
    scale--;
  }
  return decimalToString({
    kind: 'decimal',
    unscaled,
    precision: Math.max(1, (unscaled < 0n ? -unscaled : unscaled).toString().length),
    scale,
  });
}

export function decimalRescale(
  value: DecimalValue,
  precision: number,
  scale: number,
  mode: 'round' | 'exact' = 'round',
): DecimalValue {
  validateDecimalType(precision, scale);
  let unscaled = value.unscaled;
  if (scale > value.scale) {
    unscaled *= powerOfTen(scale - value.scale);
  } else if (scale < value.scale) {
    unscaled = rescaleUnscaled(unscaled, value.scale, scale, mode);
  }
  return createDecimalValue(unscaled, precision, scale);
}

export function decimalCompare(left: DecimalValue, right: DecimalValue): number {
  const scale = Math.max(left.scale, right.scale);
  const a = left.unscaled * powerOfTen(scale - left.scale);
  const b = right.unscaled * powerOfTen(scale - right.scale);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function decimalArithmeticType(
  operator: '+' | '-' | '*' | '/' | '%',
  left: DecimalTypeParameters,
  right: DecimalTypeParameters,
): DecimalTrinoType {
  let precision: number;
  let scale: number;
  if (operator === '+' || operator === '-') {
    const rawScale = Math.max(left.scale, right.scale);
    const integerDigits = Math.max(left.precision - left.scale, right.precision - right.scale);
    const rawPrecision = rawScale + integerDigits + 1;
    precision = Math.min(MAX_DECIMAL_PRECISION, rawPrecision);
    scale = Math.min(rawScale, precision - integerDigits);
  } else if (operator === '*') {
    const rawPrecision = left.precision + right.precision;
    const rawScale = left.scale + right.scale;
    const integerDigits = rawPrecision - rawScale;
    precision = Math.min(MAX_DECIMAL_PRECISION, rawPrecision);
    scale = Math.min(rawScale, integerDigits > 32 ? 6 : MAX_DECIMAL_PRECISION - integerDigits);
  } else if (operator === '/') {
    const rawScale = Math.max(6, left.scale + right.precision + 1);
    const integerDigits = left.precision - left.scale + right.scale;
    const rawPrecision = integerDigits + rawScale;
    precision = Math.min(MAX_DECIMAL_PRECISION, rawPrecision);
    scale = Math.min(rawScale, integerDigits > 32 ? 6 : MAX_DECIMAL_PRECISION - integerDigits);
  } else {
    scale = Math.max(left.scale, right.scale);
    precision = Math.min(left.precision - left.scale, right.precision - right.scale) + scale;
  }
  return decimalType(precision, scale);
}

export function decimalCommonType(
  left: DecimalTypeParameters,
  right: DecimalTypeParameters,
): DecimalTrinoType {
  const scale = Math.max(left.scale, right.scale);
  const integerDigits = Math.max(left.precision - left.scale, right.precision - right.scale);
  return decimalType(Math.min(MAX_DECIMAL_PRECISION, integerDigits + scale), scale);
}

export function decimalArithmetic(
  operator: '+' | '-' | '*' | '/' | '%',
  left: DecimalValue,
  right: DecimalValue,
): DecimalValue {
  const resultType = decimalArithmeticType(operator, left, right);
  const [precision, scale] = resultTypeParameters(resultType);
  if (operator === '+' || operator === '-') {
    const commonScale = Math.max(left.scale, right.scale);
    const a = left.unscaled * powerOfTen(commonScale - left.scale);
    const b = right.unscaled * powerOfTen(commonScale - right.scale);
    const result = operator === '+' ? a + b : a - b;
    return createDecimalValue(rescaleUnscaled(result, commonScale, scale, 'round'), precision, scale);
  }
  if (operator === '*') {
    const unscaled = rescaleUnscaled(
      left.unscaled * right.unscaled,
      left.scale + right.scale,
      scale,
      'round',
    );
    return createDecimalValue(unscaled, precision, scale);
  }
  if (operator === '%') {
    if (right.unscaled === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');
    const commonScale = Math.max(left.scale, right.scale);
    const dividend = left.unscaled * powerOfTen(commonScale - left.scale);
    const divisor = right.unscaled * powerOfTen(commonScale - right.scale);
    return createDecimalValue(dividend % divisor, precision, scale);
  }
  if (right.unscaled === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');
  const shift = right.scale + scale - left.scale;
  const numerator = shift >= 0 ? left.unscaled * powerOfTen(shift) : left.unscaled;
  const denominator = shift >= 0 ? right.unscaled : right.unscaled * powerOfTen(-shift);
  const quotient = divideRoundHalfUp(numerator, denominator);
  return createDecimalValue(quotient, precision, scale);
}

export function decimalAverage(value: Pick<DecimalValue, 'unscaled' | 'precision' | 'scale'>, count: bigint): DecimalValue {
  if (count <= 0n) throw new Error('Average count must be positive');
  return createDecimalValue(divideRoundHalfUp(value.unscaled, count), value.precision, value.scale);
}

export function decimalRoundToInteger(value: DecimalValue, precision: number): DecimalValue {
  const rounded = divideRoundHalfUp(value.unscaled, powerOfTen(value.scale));
  return createDecimalValue(rounded, precision, 0);
}

export function decimalNegate(value: DecimalValue): DecimalValue {
  return createDecimalValue(-value.unscaled, value.precision, value.scale);
}

export function decimalRound(
  value: DecimalValue,
  decimals: number,
  precision = Math.min(MAX_DECIMAL_PRECISION, value.precision + 1),
): DecimalValue {
  if (!Number.isSafeInteger(decimals)) throw new Error('round requires an integer scale');
  if (decimals >= value.scale) return createDecimalValue(value.unscaled, precision, value.scale);
  const digits = decimalDigits(value.unscaled);
  if (decimals < -digits) return createDecimalValue(0n, precision, value.scale);
  const divisor = powerOfTen(value.scale - decimals);
  const rounded = divideRoundHalfUp(value.unscaled, divisor) * divisor;
  return createDecimalValue(rounded, precision, value.scale);
}

function resultTypeParameters(type: DecimalTrinoType): readonly [number, number] {
  const match = /^decimal\((\d+),(\d+)\)$/.exec(type);
  if (match === null) throw new Error(`Invalid decimal type ${type}`);
  return [Number(match[1]), Number(match[2])];
}

function validateDecimalType(precision: number, scale: number): void {
  if (!Number.isSafeInteger(precision) || precision < 1 || precision > MAX_DECIMAL_PRECISION) {
    throw new Error('Decimal precision must be between 1 and 38');
  }
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > precision) {
    throw new Error('Decimal scale must be between 0 and precision');
  }
}

function decimalDigits(value: bigint): number {
  return (value < 0n ? -value : value).toString().length;
}

function powerOfTen(exponent: number): bigint {
  return 10n ** BigInt(exponent);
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

function rescaleUnscaled(
  unscaled: bigint,
  sourceScale: number,
  targetScale: number,
  mode: 'round' | 'exact',
): bigint {
  if (targetScale >= sourceScale) return unscaled * powerOfTen(targetScale - sourceScale);
  const divisor = powerOfTen(sourceScale - targetScale);
  const quotient = unscaled / divisor;
  const remainder = unscaled % divisor;
  if (mode === 'exact' && remainder !== 0n) throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', 'Decimal value is out of range');
  const absoluteRemainder = remainder < 0n ? -remainder : remainder;
  if (mode === 'round' && absoluteRemainder * 2n >= divisor) {
    return quotient + (unscaled < 0n ? -1n : 1n);
  }
  return quotient;
}
