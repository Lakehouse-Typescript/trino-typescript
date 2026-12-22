export function formatFloatingPoint(value: number, real: boolean): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return Object.is(value, -0) ? '-0E0' : '0E0';
  let scientific: string;
  if (real) {
    const float = Math.fround(value);
    let precision = 2;
    scientific = roundedFloatScientific(Math.abs(float), precision);
    while (precision < 9 && Math.fround(Number(scientific)) !== Math.abs(float)) {
      scientific = roundedFloatScientific(Math.abs(float), ++precision);
    }
    if (float < 0) scientific = '-' + scientific;
  } else {
    scientific = value.toExponential();
    if (!scientific.split('e')[0]!.includes('.')) scientific = value.toExponential(1);
  }
  const [mantissa, exponent] = scientific.split('e');
  return mantissa + 'E' + String(Number(exponent));
}

export function formatFloatingPointKey(value: number, real: boolean): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const scientific = formatFloatingPoint(value, real);
  const [mantissa, rawExponent] = scientific.split('E');
  const exponent = Number(rawExponent);
  if (exponent < -3 || exponent >= 7) return scientific;
  const negative = mantissa!.startsWith('-');
  const digits = mantissa!.replace(/[-.]/g, '');
  const point = exponent + 1;
  let plain = point <= 0
    ? '0.' + '0'.repeat(-point) + digits
    : point >= digits.length
      ? digits.padEnd(point, '0') + '.0'
      : digits.slice(0, point) + '.' + digits.slice(point);
  plain = plain.replace(/0+$/, '').replace(/\.$/, '.0');
  return (negative ? '-' : '') + plain;
}

function roundedFloatScientific(value: number, precision: number): string {
  const [mantissa, rawExponent] = value.toExponential(precision - 1).split('e');
  const exponent = Number(rawExponent);
  let coefficient = BigInt(mantissa!.replace('.', ''));
  if (coefficient % 2n !== 0n
    && compareBinaryToDecimal(value, (2n * coefficient - 1n) * 5n, exponent - precision) === 0) {
    coefficient--;
  }
  const digits = coefficient.toString();
  return digits[0] + '.' + digits.slice(1) + 'e' + exponent;
}

export function formatFloatingPointCast(value: number, real: boolean): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return Object.is(value, -0) ? '-0E0' : '0E0';
  if (real) {
    const [mantissa, exponent] = formatFloatingPoint(value, true).split('E');
    return roundScientific(mantissa!, Number(exponent), 7, Math.abs(Number(mantissa + 'e' + exponent)));
  }
  return formatDoubleCast(value);
}

function roundScientific(mantissa: string, exponent: number, precision: number, binaryValue: number): string {
  const negative = mantissa.startsWith('-');
  const digits = mantissa.replace(/[-.]/g, '');
  let coefficient = BigInt(digits);
  if (digits.length > precision) {
    const divisor = 10n ** BigInt(digits.length - precision);
    const remainder = coefficient % divisor;
    coefficient /= divisor;
    const midpoint = remainder * 2n === divisor
      ? compareBinaryToDecimal(binaryValue, BigInt(digits), exponent - digits.length + 1) : 0;
    const integralFastPath = Number.isInteger(binaryValue) && binaryValue < 2 ** 63;
    if (remainder * 2n > divisor || (remainder * 2n === divisor
      && (midpoint > 0 || (midpoint === 0 && (integralFastPath || coefficient % 2n !== 0n))))) coefficient++;
    if (coefficient.toString().length > precision) {
      coefficient /= 10n;
      exponent++;
    }
  }
  return scientificDigits(coefficient.toString(), exponent, negative);
}

function compareBinaryToDecimal(value: number, coefficient: bigint, exponent: number): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const encodedExponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const significand = encodedExponent === 0 ? fraction : fraction | (1n << 52n);
  const shift = encodedExponent === 0 ? -1074 : encodedExponent - 1075;
  let binary = significand;
  let decimal = coefficient;
  if (shift >= 0) binary <<= BigInt(shift);
  else decimal <<= BigInt(-shift);
  if (exponent >= 0) decimal *= 10n ** BigInt(exponent);
  else binary *= 10n ** BigInt(-exponent);
  return binary < decimal ? -1 : binary > decimal ? 1 : 0;
}

function scientificDigits(digits: string, exponent: number, negative: boolean): string {
  const fraction = digits.slice(1).replace(/0+$/, '') || '0';
  return (negative ? '-' : '') + digits[0] + '.' + fraction + 'E' + exponent;
}

function formatDoubleCast(value: number): string {
  const negative = value < 0;
  const absolute = Math.abs(value);
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, absolute);
  const bits = view.getBigUint64(0);
  const encodedExponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const significand = encodedExponent === 0 ? fraction : fraction | (1n << 52n);
  const significantBits = significand.toString(2).length;
  const binaryExponent = encodedExponent === 0 ? significantBits - 1075 : encodedExponent - 1023;
  const shift = binaryExponent - significantBits + 1;

  // Integral values in this range use the same decimal rounding as Trino's Java formatter.
  let reduced = significand;
  while ((reduced & 1n) === 0n) reduced >>= 1n;
  if (binaryExponent >= -21 && binaryExponent <= 62 && shift + (significand.toString(2).length - reduced.toString(2).length) >= 0) {
    let integer = shift >= 0 ? significand << BigInt(shift) : significand >> BigInt(-shift);
    const discardedBits = binaryExponent - 54;
    const discardedDigits = discardedBits > 1 ? Math.floor(discardedBits * Math.LOG10E * Math.LN2) : 0;
    if (discardedDigits > 0) {
      const divisor = 10n ** BigInt(discardedDigits);
      integer = (integer + divisor / 2n) / divisor * divisor;
    }
    const digits = integer.toString();
    return scientificDigits(digits, digits.length - 1, negative);
  }

  const marginShift = binaryExponent - significantBits - (reduced === 1n ? 1 : 0);
  const commonShift = Math.min(shift, marginShift, 0);
  let numerator = significand << BigInt(shift - commonShift);
  let denominator = 1n << BigInt(-commonShift);
  let margin = 1n << BigInt(marginShift - commonShift);
  const normalized = Number(significand) / 2 ** (significantBits - 1);
  const logEstimate = Math.log10(1.5) + (normalized - 1.5) / (1.5 * Math.LN10)
    + binaryExponent * Math.LOG10E * Math.LN2;
  let exponent = Math.floor(logEstimate);
  if (exponent >= 0) denominator *= 10n ** BigInt(exponent);
  else {
    const scale = 10n ** BigInt(-exponent);
    numerator *= scale;
    margin *= scale;
  }
  while (numerator * 10n < denominator) {
    numerator *= 10n;
    margin *= 10n;
    exponent--;
  }
  while (numerator >= denominator * 10n) {
    denominator *= 10n;
    exponent++;
  }
  const commonFactor = greatestCommonDivisor(greatestCommonDivisor(numerator, denominator), margin);
  numerator /= commonFactor;
  denominator /= commonFactor;
  margin /= commonFactor;
  const numeratorBits = numerator.toString(2).length;
  const denominatorBits = (denominator * 10n).toString(2).length;
  const arithmeticBits = numeratorBits < 32 && denominatorBits < 32 ? 32
    : numeratorBits < 64 && denominatorBits < 64 ? 64 : undefined;
  const wrap = (number: bigint): bigint => arithmeticBits === undefined ? number : BigInt.asIntN(arithmeticBits, number);
  const digits: number[] = [];
  for (;;) {
    const digit = Number(numerator / denominator);
    numerator = (numerator % denominator) * 10n;
    margin = wrap(margin * 10n);
    const exhausted = arithmeticBits !== undefined && digits.length > 1 && margin <= 0n;
    const low = exhausted || numerator < margin;
    const high = exhausted || (arithmeticBits === undefined
      ? numerator + margin >= denominator * 10n : wrap(numerator + margin) > denominator * 10n);
    if (digit === 0 && digits.length === 0 && !high) {
      exponent--;
      continue;
    }
    digits.push(digit);
    if (digits.length === 1 && (exponent < -3 || exponent >= 8)) continue;
    if (!low && !high) continue;
    const difference = wrap(numerator * 2n - denominator * 10n);
    if (high && (!low || difference > 0n
      || (difference === 0n && digits[digits.length - 1]! % 2 !== 0))) {
      let index = digits.length - 1;
      while (index >= 0 && digits[index] === 9) digits[index--] = 0;
      if (index < 0) {
        digits.unshift(1);
        exponent++;
      } else digits[index] = digits[index]! + 1;
    }
    return scientificDigits(digits.join(''), exponent, negative);
  }
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  while (right !== 0n) [left, right] = [right, left % right];
  return left;
}
