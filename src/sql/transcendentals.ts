// Fixed-point arithmetic handles difficult rounding and large-angle reduction.
const PRECISION = 192n;
const UNIT = 1n << PRECISION;
const BITS = new DataView(new ArrayBuffer(8));

function atanh(value: bigint): bigint {
  const square = value * value / UNIT;
  let term = value;
  let sum = value;
  for (let divisor = 3n; term !== 0n; divisor += 2n) {
    term = term * square / UNIT;
    sum += term / divisor;
  }
  return sum * 2n;
}

const LN_TWO = atanh(UNIT / 3n);
const LN_TEN = atanh(UNIT / 9n) + 3n * LN_TWO;

function scaledNumber(value: number, precision: bigint): bigint {
  BITS.setFloat64(0, Math.abs(value));
  const bits = BITS.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const significand = exponent === 0 ? fraction : fraction | (1n << 52n);
  const shift = (exponent === 0 ? -1074 : exponent - 1075) + Number(precision);
  const magnitude = shift >= 0 ? significand << BigInt(shift) : significand >> BigInt(-shift);
  return value < 0 ? -magnitude : magnitude;
}

function toNumber(value: bigint, precision: bigint, exponent = 0): number {
  const negative = value < 0n;
  let magnitude = negative ? -value : value;
  if (magnitude === 0n) return negative ? -0 : 0;
  const bits = magnitude.toString(2).length;
  const binaryExponent = bits - 1 + exponent - Number(precision);
  if (binaryExponent > 1023) return negative ? -Infinity : Infinity;
  const shift = binaryExponent < -1022 ? Number(precision) - exponent - 1074 : bits - 53;
  if (shift > 0) {
    const divisor = 1n << BigInt(shift);
    const remainder = magnitude % divisor;
    magnitude /= divisor;
    if (remainder * 2n > divisor || (remainder * 2n === divisor && magnitude % 2n !== 0n)) magnitude++;
  } else {
    magnitude <<= BigInt(-shift);
  }
  const result = binaryExponent < -1022
    ? Number(magnitude) * Number.MIN_VALUE
    : Number(magnitude) * 2 ** (shift + exponent - Number(precision));
  return negative ? -result : result;
}

function logarithm(value: number): bigint {
  BITS.setFloat64(0, value);
  const bits = BITS.getBigUint64(0);
  const encodedExponent = Number((bits >> 52n) & 0x7ffn);
  let significand = bits & ((1n << 52n) - 1n);
  let exponent: number;
  if (encodedExponent === 0) {
    const length = significand.toString(2).length;
    significand <<= BigInt(53 - length);
    exponent = length - 1075;
  } else {
    significand |= 1n << 52n;
    exponent = encodedExponent - 1023;
  }
  let unit = 1n << 52n;
  if (Number(significand) / Number(unit) > Math.SQRT2) {
    unit *= 2n;
    exponent++;
  }
  const ratio = (significand - unit) * UNIT / (significand + unit);
  return BigInt(exponent) * LN_TWO + atanh(ratio);
}

export function trinoLog(value: number): number {
  if (value <= 0 || !Number.isFinite(value)) return Math.log(value);
  const fast = roundedDoubleDouble(fastLog(value), 1e-28);
  if (fast !== undefined) return fast;
  return toNumber(logarithm(value), PRECISION);
}

export function trinoLog10(value: number): number {
  if (value <= 0 || !Number.isFinite(value)) return Math.log10(value);
  const fast = roundedDoubleDouble(ddDivide(fastLog(value), ddConstants().lnTen), 1e-28);
  if (fast !== undefined) return fast;
  return toNumber(logarithm(value) * UNIT / LN_TEN, PRECISION);
}

export function trinoExp(value: number): number {
  if (!Number.isFinite(value) || value > 710 || value < -750) return Math.exp(value);
  if (value === 0) return 1;
  if (Math.abs(value) <= 700) {
    const exponent = Math.round(value / Math.LN2);
    const remainder = ddAdd([value, 0], ddNegate(ddMultiply([exponent, 0], ddConstants().lnTwo)));
    let sum = ddConstants().expCoefficients[20]!;
    for (let index = 19; index >= 0; index--) {
      sum = ddAdd(ddConstants().expCoefficients[index]!, ddMultiply(sum, remainder));
    }
    const fast = roundedDoubleDouble(sum, 1e-28);
    if (fast !== undefined) return fast * 2 ** exponent;
  }
  const exponent = Math.round(value / Math.LN2);
  const remainder = scaledNumber(value, PRECISION) - BigInt(exponent) * LN_TWO;
  let term = UNIT;
  let sum = UNIT;
  for (let divisor = 1n; term !== 0n; divisor++) {
    term = term * remainder / UNIT / divisor;
    sum += term;
  }
  return toNumber(sum, PRECISION, exponent);
}

function arctangentReciprocal(divisor: bigint, unit: bigint): bigint {
  const value = unit / divisor;
  const square = value * value / unit;
  let term = value;
  let sum = value;
  let subtract = true;
  for (let denominator = 3n; term !== 0n; denominator += 2n) {
    term = term * square / unit;
    sum += (subtract ? -term : term) / denominator;
    subtract = !subtract;
  }
  return sum;
}

const PI = 16n * arctangentReciprocal(5n, UNIT) - 4n * arctangentReciprocal(239n, UNIT);
let widePi: bigint | undefined;
const WIDE_PRECISION = 1280n;

function sinCos(value: number): readonly [bigint, bigint] {
  let remainder: bigint;
  let quadrant: number;
  if (Math.abs(value) <= 2 ** 60) {
    const halfPi = PI / 2n;
    const scaled = scaledNumber(value, PRECISION);
    const turns = (scaled + (scaled < 0n ? -halfPi / 2n : halfPi / 2n)) / halfPi;
    remainder = scaled - turns * halfPi;
    quadrant = Number((turns % 4n + 4n) % 4n);
  } else {
    widePi ??= 16n * arctangentReciprocal(5n, 1n << WIDE_PRECISION)
      - 4n * arctangentReciprocal(239n, 1n << WIDE_PRECISION);
    const halfPi = widePi / 2n;
    const scaled = scaledNumber(value, WIDE_PRECISION);
    const turns = (scaled + (scaled < 0n ? -halfPi / 2n : halfPi / 2n)) / halfPi;
    remainder = (scaled - turns * halfPi) / (1n << (WIDE_PRECISION - PRECISION));
    quadrant = Number((turns % 4n + 4n) % 4n);
  }
  const square = remainder * remainder / UNIT;
  let sineTerm = remainder;
  let sine = remainder;
  let cosineTerm = UNIT;
  let cosine = UNIT;
  for (let index = 2n; sineTerm !== 0n || cosineTerm !== 0n; index += 2n) {
    sineTerm = -sineTerm * square / UNIT / (index * (index + 1n));
    cosineTerm = -cosineTerm * square / UNIT / ((index - 1n) * index);
    sine += sineTerm;
    cosine += cosineTerm;
  }
  if (quadrant === 0) return [sine, cosine];
  if (quadrant === 1) return [cosine, -sine];
  if (quadrant === 2) return [-sine, -cosine];
  return [-cosine, sine];
}

export function trinoSin(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) < 2 ** -27) return Math.sin(value);
  const fast = fastTrig(value, 0);
  if (fast !== undefined) return fast;
  return toNumber(sinCos(value)[0], PRECISION);
}

export function trinoCos(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) < 2 ** -27) return Math.cos(value);
  const fast = fastTrig(value, 1);
  if (fast !== undefined) return fast;
  return toNumber(sinCos(value)[1], PRECISION);
}

export function trinoTan(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) < 2 ** -27) return Math.tan(value);
  const fast = fastTrig(value, 2);
  if (fast !== undefined) return fast;
  const [sine, cosine] = sinCos(value);
  if (cosine === 0n) return Math.tan(value);
  return toNumber(sine * UNIT / cosine, PRECISION);
}

// The low component retains precision lost by the high component.
type DoubleDouble = readonly [number, number];

function ddNormalize(high: number, low: number): DoubleDouble {
  const sum = high + low;
  return [sum, low - (sum - high)];
}

function ddAdd(left: DoubleDouble, right: DoubleDouble): DoubleDouble {
  const sum = left[0] + right[0];
  const part = sum - left[0];
  const error = (left[0] - (sum - part)) + (right[0] - part) + left[1] + right[1];
  return ddNormalize(sum, error);
}

function ddNegate(value: DoubleDouble): DoubleDouble {
  return [-value[0], -value[1]];
}

function ddMultiply(left: DoubleDouble, right: DoubleDouble): DoubleDouble {
  const product = left[0] * right[0];
  const leftSplit = 134_217_729 * left[0];
  const rightSplit = 134_217_729 * right[0];
  const leftHigh = leftSplit - (leftSplit - left[0]);
  const rightHigh = rightSplit - (rightSplit - right[0]);
  const leftLow = left[0] - leftHigh;
  const rightLow = right[0] - rightHigh;
  const error = (((leftHigh * rightHigh - product) + leftHigh * rightLow) + leftLow * rightHigh)
    + leftLow * rightLow + left[0] * right[1] + left[1] * right[0];
  return ddNormalize(product, error);
}

function ddDivide(left: DoubleDouble, right: DoubleDouble): DoubleDouble {
  const quotient = left[0] / right[0];
  const remainder = ddAdd(left, ddNegate(ddMultiply([quotient, 0], right)));
  return ddNormalize(quotient, (remainder[0] + remainder[1]) / right[0]);
}

function fixedDoubleDouble(value: bigint): DoubleDouble {
  const high = toNumber(value, PRECISION);
  return [high, toNumber(value - scaledNumber(high, PRECISION), PRECISION)];
}

interface DoubleDoubleConstants {
  readonly lnTwo: DoubleDouble;
  readonly lnTen: DoubleDouble;
  readonly halfPi: DoubleDouble;
  readonly expCoefficients: readonly DoubleDouble[];
  readonly logCoefficients: readonly DoubleDouble[];
  readonly sineCoefficients: readonly DoubleDouble[];
  readonly cosineCoefficients: readonly DoubleDouble[];
}

let constants: DoubleDoubleConstants | undefined;
let logarithmTable: readonly DoubleDouble[] | undefined;

function ddConstants(): DoubleDoubleConstants {
  if (constants !== undefined) return constants;
  const expCoefficients: DoubleDouble[] = [[1, 0]];
  const logCoefficients: DoubleDouble[] = [];
  const sineCoefficients: DoubleDouble[] = [[1, 0]];
  const cosineCoefficients: DoubleDouble[] = [[1, 0]];
  for (let index = 1; index <= 20; index++) {
    expCoefficients.push(ddDivide(expCoefficients[index - 1]!, [index, 0]));
    if (index <= 14) {
      sineCoefficients.push(ddDivide(ddNegate(sineCoefficients[index - 1]!), [2 * index * (2 * index + 1), 0]));
      cosineCoefficients.push(ddDivide(ddNegate(cosineCoefficients[index - 1]!), [2 * index * (2 * index - 1), 0]));
    }
  }
  for (let index = 0; index < 8; index++) logCoefficients.push(ddDivide([1, 0], [2 * index + 1, 0]));
  constants = {
    lnTwo: fixedDoubleDouble(LN_TWO),
    lnTen: fixedDoubleDouble(LN_TEN),
    halfPi: fixedDoubleDouble(PI / 2n),
    expCoefficients,
    logCoefficients,
    sineCoefficients,
    cosineCoefficients,
  };
  return constants;
}

function fastLog(value: number): DoubleDouble {
  if (logarithmTable === undefined) {
    logarithmTable = Array.from({ length: 129 }, (_, index) => fixedDoubleDouble(logarithm(1 + index / 128)));
  }
  BITS.setFloat64(0, value);
  const encodedExponent = (BITS.getUint32(0) >>> 20) & 0x7ff;
  let mantissa: number;
  let exponent: number;
  if (encodedExponent === 0) {
    const significand = BITS.getBigUint64(0) & ((1n << 52n) - 1n);
    const length = significand.toString(2).length;
    mantissa = Number(significand) / 2 ** (length - 1);
    exponent = length - 1075;
  } else {
    exponent = encodedExponent - 1023;
    mantissa = value / 2 ** exponent;
  }
  const index = Math.round((mantissa - 1) * 128);
  const center = 1 + index / 128;
  const ratio = ddDivide([mantissa - center, 0], ddAdd([mantissa, 0], [center, 0]));
  const square = ddMultiply(ratio, ratio);
  const coefficients = ddConstants().logCoefficients;
  let series = coefficients[7]!;
  for (let divisor = 13; divisor >= 1; divisor -= 2) {
    series = ddAdd(coefficients[(divisor - 1) / 2]!, ddMultiply(series, square));
  }
  return ddAdd(
    ddAdd(logarithmTable[index]!, ddMultiply([exponent, 0], ddConstants().lnTwo)),
    ddMultiply([2, 0], ddMultiply(ratio, series)),
  );
}

function fastTrig(value: number, operation: 0 | 1 | 2): number | undefined {
  if (Math.abs(value) > 2 ** 20) return undefined;
  const constants = ddConstants();
  const turns = Math.round(value / (Math.PI / 2));
  const quadrant = ((turns % 4) + 4) % 4;
  const needSine = operation === 2 || (operation === 0 ? quadrant % 2 === 0 : quadrant % 2 !== 0);
  const needCosine = operation === 2 || !needSine;
  const remainder = ddAdd([value, 0], ddNegate(ddMultiply([turns, 0], constants.halfPi)));
  const square = ddMultiply(remainder, remainder);
  let sine = constants.sineCoefficients[14]!;
  let cosine = constants.cosineCoefficients[14]!;
  for (let index = 13; index >= 0; index--) {
    if (needSine) sine = ddAdd(constants.sineCoefficients[index]!, ddMultiply(sine, square));
    if (needCosine) cosine = ddAdd(constants.cosineCoefficients[index]!, ddMultiply(cosine, square));
  }
  if (needSine) sine = ddMultiply(sine, remainder);
  const [s, c] = quadrant === 0 ? [sine, cosine]
    : quadrant === 1 ? [cosine, ddNegate(sine)]
      : quadrant === 2 ? [ddNegate(sine), ddNegate(cosine)] : [ddNegate(cosine), sine];
  if ((operation !== 1 && Math.abs(s![0]) < 1e-7) || (operation !== 0 && Math.abs(c![0]) < 1e-7)) return undefined;
  const result = operation === 0 ? s! : operation === 1 ? c! : ddDivide(s!, c!);
  return roundedDoubleDouble(result, (1 + Math.abs(value)) * 2e-31 / (operation === 2 ? c![0] ** 2 : 1));
}

function roundedDoubleDouble(value: DoubleDouble, error: number): number | undefined {
  const high = value[0];
  if (!Number.isFinite(high) || high === 0) return undefined;
  BITS.setFloat64(0, Math.abs(high));
  const bits = BITS.getUint32(0);
  const exponent = ((bits >>> 20) & 0x7ff) - 1023;
  if (exponent <= -1022) return undefined;
  let spacing = 2 ** (exponent - 52);
  if ((bits & 0xfffff) === 0 && BITS.getUint32(4) === 0 && Math.sign(high) !== Math.sign(value[1])) spacing /= 2;
  // Recompute near a rounding boundary with fixed-point arithmetic.
  if (Math.abs(Math.abs(value[1]) - spacing / 2) <= error) return undefined;
  return high + value[1];
}
