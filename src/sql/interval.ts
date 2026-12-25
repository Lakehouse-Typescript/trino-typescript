import { TrinoSqlError } from './errors.js';
import type { IntervalTrinoType, IntervalValue, TemporalValue, TrinoType, TrinoValue } from '../types.js';
import { isDecimalValue, isIntervalValue, isNumberValue, isTemporalValue } from '../types.js';
import { decimalToString } from './decimal.js';
import { numberToString } from './number.js';
import { temporalLocalValue, temporalType, temporalTypeParameters, temporalValue } from './temporal.js';

export type IntervalFamily = 'yearMonth' | 'dayTime';
export type IntervalUnit = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second';

export interface IntervalTypeParameters {
  readonly family: IntervalFamily;
  readonly startUnit: IntervalUnit;
  readonly endUnit: IntervalUnit;
  readonly leadingPrecision: number;
  readonly fractionalSecondPrecision: number;
  readonly explicitLeadingPrecision: boolean;
  readonly explicitFractionalSecondPrecision: boolean;
}

const maximumPrecision = 12;
const picosPerSecond = 1_000_000_000_000n;
const picosPerMillisecond = 1_000_000_000n;
const picosPerMicrosecond = 1_000_000n;
const picosPerMinute = 60n * picosPerSecond;
const picosPerHour = 60n * picosPerMinute;
const picosPerDay = 24n * picosPerHour;
const unitOrder: readonly IntervalUnit[] = ['year', 'month', 'day', 'hour', 'minute', 'second'];

export function intervalTypeFromParts(
  startUnit: IntervalUnit,
  endUnit: IntervalUnit = startUnit,
  leadingPrecision?: number,
  fractionalSecondPrecision?: number,
): IntervalTrinoType {
  validateQualifier(startUnit, endUnit);
  if (leadingPrecision !== undefined) validateLeadingPrecision(startUnit, leadingPrecision);
  if (fractionalSecondPrecision !== undefined) validateFractionalPrecision(fractionalSecondPrecision);
  let type = 'interval ' + startUnit;
  if (startUnit === 'second') {
    if (leadingPrecision !== undefined || fractionalSecondPrecision !== undefined) {
      type += '(' + (leadingPrecision ?? 2) + ',' + (fractionalSecondPrecision ?? 6) + ')';
    }
  } else if (leadingPrecision !== undefined) {
    type += '(' + leadingPrecision + ')';
  }
  if (endUnit !== startUnit) {
    type += ' to ' + endUnit;
    if (endUnit === 'second' && fractionalSecondPrecision !== undefined) {
      type += '(' + fractionalSecondPrecision + ')';
    }
  }
  return type as IntervalTrinoType;
}

export function intervalTypeParameters(type: string | TrinoType): IntervalTypeParameters | undefined {
  const match = /^interval\s+(year|month|day|hour|minute|second)(?:\((\d+)(?:\s*,\s*(\d+))?\))?(?:\s+to\s+(month|hour|minute|second)(?:\((\d+)\))?)?$/i.exec(type);
  if (match === null) return undefined;
  const startUnit = match[1]!.toLowerCase() as IntervalUnit;
  const endUnit = (match[4]?.toLowerCase() ?? startUnit) as IntervalUnit;
  try {
    validateQualifier(startUnit, endUnit);
  } catch {
    return undefined;
  }
  const firstPrecision = match[2] === undefined ? undefined : Number(match[2]);
  const secondPrecision = match[3] === undefined ? undefined : Number(match[3]);
  const endingPrecision = match[5] === undefined ? undefined : Number(match[5]);
  if (match[4] !== undefined && startUnit === endUnit) return undefined;
  if (secondPrecision !== undefined && startUnit !== 'second') return undefined;
  if (endingPrecision !== undefined && endUnit !== 'second') return undefined;
  if (firstPrecision !== undefined
    && (!Number.isSafeInteger(firstPrecision) || firstPrecision > leadingPrecisionLimit(startUnit))) return undefined;
  if (secondPrecision !== undefined
    && (!Number.isSafeInteger(secondPrecision) || secondPrecision > maximumPrecision)) return undefined;
  if (endingPrecision !== undefined
    && (!Number.isSafeInteger(endingPrecision) || endingPrecision > maximumPrecision)) return undefined;
  const explicitLeadingPrecision = firstPrecision !== undefined;
  const explicitFractionalSecondPrecision = startUnit === 'second'
    ? secondPrecision !== undefined
    : endUnit === 'second' && endingPrecision !== undefined;
  const leadingPrecision = firstPrecision ?? 2;
  const fractionalSecondPrecision = startUnit === 'second'
    ? secondPrecision ?? 6
    : endUnit === 'second' ? endingPrecision ?? 6 : 0;
  if (leadingPrecision < 1) return undefined;
  return {
    family: startUnit === 'year' || startUnit === 'month' ? 'yearMonth' : 'dayTime',
    startUnit,
    endUnit,
    leadingPrecision,
    fractionalSecondPrecision,
    explicitLeadingPrecision,
    explicitFractionalSecondPrecision,
  };
}

export function isIntervalType(type: TrinoType): type is IntervalTrinoType {
  return intervalTypeParameters(type) !== undefined;
}

export function intervalFamilyType(family: IntervalFamily): IntervalTrinoType {
  return family === 'yearMonth' ? 'interval year to month' : 'interval day to second';
}

export function commonIntervalType(types: readonly TrinoType[]): IntervalTrinoType | undefined {
  if (types.length === 0) return undefined;
  const parameters = types.map(intervalTypeParameters);
  if (parameters.some((value) => value === undefined)) return undefined;
  const first = parameters[0]!;
  if (parameters.some((value) => value!.family !== first.family)) return undefined;
  if (types.every((type) => type === types[0])) return types[0] as IntervalTrinoType;
  const startUnit = parameters.reduce((current, value) =>
    unitOrder.indexOf(value!.startUnit) < unitOrder.indexOf(current) ? value!.startUnit : current, first.startUnit);
  const endUnit = parameters.reduce((current, value) =>
    unitOrder.indexOf(value!.endUnit) > unitOrder.indexOf(current) ? value!.endUnit : current, first.endUnit);
  const targetUnit = startUnit === 'year' ? 12n : startUnit === 'month' ? 1n : unitPicos(startUnit);
  const leadingPrecision = Math.max(1, ...parameters.map((value) => {
    const maximum = maximumIntervalMagnitude(value!);
    return (maximum / targetUnit).toString().length;
  }));
  const fractionalPrecision = endUnit === 'second'
    ? Math.max(...parameters.map((value) => value!.fractionalSecondPrecision))
    : undefined;
  return intervalTypeFromParts(startUnit, endUnit, leadingPrecision, fractionalPrecision);
}

export function derivedIntervalType(
  startUnit: IntervalUnit,
  endUnit: IntervalUnit,
  fractionalSecondPrecision = 0,
): IntervalTrinoType {
  const fieldMaximumPrecision: Readonly<Record<IntervalUnit, number>> = {
    year: 9,
    month: 10,
    day: 9,
    hour: 10,
    minute: 12,
    second: 13,
  };
  return intervalTypeFromParts(
    startUnit,
    endUnit,
    fieldMaximumPrecision[startUnit],
    endUnit === 'second' ? fractionalSecondPrecision : undefined,
  );
}

export function parseIntervalLiteral(value: string, type: IntervalTrinoType): IntervalValue {
  const parameters = intervalTypeParameters(type);
  if (parameters === undefined) throw new Error('Unsupported interval type ' + type);
  const text = value.trim();
  const sign = text.startsWith('-') ? -1n : 1n;
  const unsignedText = /^[+-]/.test(text) ? text.slice(1) : text;
  const fraction = /\.(\d+)/.exec(unsignedText)?.[1];
  const fractionDigits = fraction?.length ?? 0;
  const magnitude = parameters.family === 'yearMonth'
    ? parseYearMonth(unsignedText, parameters)
    : parseDayTime(unsignedText, parameters);
  const literalSecond = parameters.startUnit === 'second' && parameters.endUnit === 'second';
  const fractionalPrecision = parameters.explicitFractionalSecondPrecision
    ? parameters.fractionalSecondPrecision
    : literalSecond ? Math.min(maximumPrecision, fractionDigits) : parameters.fractionalSecondPrecision;
  const signedMagnitude = sign * magnitude;
  const rounded = parameters.family === 'dayTime' && parameters.endUnit === 'second'
    ? roundParsedInterval(signedMagnitude, fractionalPrecision, fraction)
    : signedMagnitude;
  const inferredLeading = parameters.explicitLeadingPrecision
    ? parameters.leadingPrecision
    : Math.min(leadingPrecisionLimit(parameters.startUnit), Math.max(1, leadingFieldMagnitude(rounded, parameters).toString().length));
  const inferredFraction = parameters.explicitFractionalSecondPrecision
    ? parameters.fractionalSecondPrecision
    : literalSecond ? Math.min(maximumPrecision, fractionDigits)
      : parameters.endUnit === 'second' ? parameters.fractionalSecondPrecision : undefined;
  const inferredType = intervalTypeFromParts(
    parameters.startUnit,
    parameters.endUnit,
    inferredLeading,
    inferredFraction,
  );
  return fitInterval(rounded, inferredType, false);
}

export function castInterval(value: IntervalValue | string, targetType: IntervalTrinoType): IntervalValue {
  const target = intervalTypeParameters(targetType);
  if (target === undefined) throw new Error('Unsupported interval type ' + targetType);
  if (typeof value === 'string') {
    const parsed = parseIntervalLiteral(value, targetType);
    return fitInterval(parsed.value, targetType, true);
  }
  const source = intervalTypeParameters(value.type)!;
  if (source.family !== target.family) throw new Error('Cannot cast ' + value.type + ' to ' + targetType);
  return fitInterval(value.value, targetType, true);
}

function fitInterval(value: bigint, targetType: IntervalTrinoType, cast: boolean): IntervalValue {
  const parameters = intervalTypeParameters(targetType)!;
  let fitted = value;
  if (parameters.family === 'yearMonth' && parameters.endUnit === 'year') fitted = (fitted / 12n) * 12n;
  if (parameters.family === 'dayTime') {
    const endingUnit = unitPicos(parameters.endUnit);
    if (parameters.endUnit !== 'second' && endingUnit > 0n) fitted = (fitted / endingUnit) * endingUnit;
    if (parameters.endUnit === 'second') {
      fitted = roundPicos(fitted, parameters.fractionalSecondPrecision);
    }
  }
  validateIntervalRange(fitted, parameters);
  const leading = leadingFieldMagnitude(fitted, parameters);
  const limit = 10n ** BigInt(parameters.leadingPrecision);
  if ((cast || parameters.explicitLeadingPrecision) && leading >= limit) {
    throw new Error('Interval field value exceeds leading precision ' + parameters.leadingPrecision);
  }
  return { kind: 'interval', type: targetType, value: fitted };
}

function validateIntervalRange(value: bigint, parameters: IntervalTypeParameters): void {
  const minimumLong = -(1n << 63n);
  const maximumLong = (1n << 63n) - 1n;
  if (parameters.family === 'yearMonth') {
    if (value < minimumLong || value > maximumLong) {
      throw new RangeError('Year-month interval value is outside the supported range');
    }
    return;
  }
  const minimum = minimumLong * picosPerMicrosecond;
  const fractionalTail = parameters.fractionalSecondPrecision > 6
    ? picosPerMicrosecond - 10n ** BigInt(maximumPrecision - parameters.fractionalSecondPrecision)
    : 0n;
  const maximum = maximumLong * picosPerMicrosecond + fractionalTail;
  if (value < minimum || value > maximum) {
    throw new RangeError('Day-time interval value is outside the supported range');
  }
}

export function intervalToString(value: IntervalValue): string {
  const parameters = intervalTypeParameters(value.type)!;
  validateIntervalRange(value.value, parameters);
  const leading = leadingFieldMagnitude(value.value, parameters);
  if (leading >= 10n ** BigInt(parameters.leadingPrecision)) {
    throw new Error('Interval field value exceeds leading precision ' + parameters.leadingPrecision);
  }
  const negative = value.value < 0n;
  const magnitude = negative ? -value.value : value.value;
  let result: string;
  if (parameters.family === 'yearMonth') result = formatYearMonth(magnitude, parameters);
  else result = formatDayTime(magnitude, parameters);
  return negative && magnitude !== 0n ? '-' + result : result;
}

export function intervalCompare(left: IntervalValue, right: IntervalValue): number {
  const leftParameters = intervalTypeParameters(left.type)!;
  const rightParameters = intervalTypeParameters(right.type)!;
  if (leftParameters.family !== rightParameters.family) {
    throw new Error('Cannot compare values with different interval types');
  }
  return left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
}

export function validateIntervalField(type: IntervalTrinoType, field: string): void {
  const parameters = intervalTypeParameters(type);
  if (parameters === undefined) throw new Error('Unsupported interval type ' + type);
  const normalizedField = field.toLowerCase() === 'day_of_month' ? 'day' : field.toLowerCase();
  const fieldIndex = unitOrder.indexOf(normalizedField as IntervalUnit);
  if (fieldIndex < 0
    || fieldIndex < unitOrder.indexOf(parameters.startUnit)
    || fieldIndex > unitOrder.indexOf(parameters.endUnit)) {
    throw new Error('Field ' + field.toUpperCase() + ' is not present in interval type ' + type);
  }
}

export function intervalFieldValue(value: IntervalValue, field: string): bigint {
  validateIntervalField(value.type, field);
  const parameters = intervalTypeParameters(value.type)!;
  const normalizedField = field.toLowerCase() === 'day_of_month' ? 'day' : field.toLowerCase() as IntervalUnit;
  const negative = value.value < 0n;
  const magnitude = negative ? -value.value : value.value;
  let component: bigint;

  if (parameters.family === 'yearMonth') {
    if (normalizedField === 'year') component = magnitude / 12n;
    else component = parameters.startUnit === 'month' ? magnitude : magnitude % 12n;
  } else {
    const unit = unitPicos(normalizedField);
    component = magnitude / unit;
    if (normalizedField === 'hour' && parameters.startUnit === 'day') component %= 24n;
    else if (normalizedField === 'minute'
      && (parameters.startUnit === 'day' || parameters.startUnit === 'hour')) component %= 60n;
    else if (normalizedField === 'second' && parameters.startUnit !== 'second') component %= 60n;
  }

  return negative ? -component : component;
}

export function intervalToMilliseconds(value: IntervalValue): bigint {
  const parameters = intervalTypeParameters(value.type)!;
  if (parameters.family !== 'dayTime') throw new Error('to_milliseconds requires a day-time interval');
  return value.value / picosPerMillisecond;
}

export function intervalArithmetic(
  operator: '+' | '-' | '*' | '/' | '%',
  left: TrinoValue,
  right: TrinoValue,
): IntervalValue | undefined {
  const leftInterval = isIntervalValue(left);
  const rightInterval = isIntervalValue(right);
  if (!leftInterval && !rightInterval) return undefined;
  if (leftInterval && rightInterval) {
    const leftParameters = intervalTypeParameters(left.type)!;
    const rightParameters = intervalTypeParameters(right.type)!;
    if (operator !== '+' && operator !== '-') throw new Error('Operator ' + operator + ' cannot be applied to interval values');
    if (leftParameters.family !== rightParameters.family) {
      throw new Error('Cannot combine ' + left.type + ' and ' + right.type);
    }
    const startUnit = leftParameters.family === 'yearMonth' ? 'year' : 'day';
    const endUnit = leftParameters.family === 'yearMonth' ? 'month' : 'second';
    const fractionalPrecision = leftParameters.family === 'dayTime'
      ? Math.max(leftParameters.fractionalSecondPrecision, rightParameters.fractionalSecondPrecision)
      : 0;
    const type = derivedIntervalType(startUnit, endUnit, fractionalPrecision);
    return fitInterval(operator === '+' ? left.value + right.value : left.value - right.value, type, false);
  }
  const interval = leftInterval ? left as IntervalValue : right as IntervalValue;
  const numeric = leftInterval ? right : left;
  const { startUnit, endUnit, fractionalSecondPrecision } = intervalTypeParameters(interval.type)!;
  const resultType = derivedIntervalType(startUnit, endUnit, fractionalSecondPrecision);
  if (!isNumeric(numeric)) throw new Error('Interval arithmetic requires a numeric value');
  if (operator === '%' || (operator === '/' && leftInterval === false)) {
    throw new Error('Operator ' + operator + ' cannot be applied to interval values');
  }
  const [numerator, denominator] = numericRatio(numeric);
  if (operator === '/') {
    if (numerator === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');
    return fitInterval(roundRatio(interval.value * denominator, numerator), resultType, false);
  }
  if (operator === '*') {
    return fitInterval(roundRatio(interval.value * numerator, denominator), resultType, false);
  }
  throw new Error('Operator ' + operator + ' cannot be applied to interval values');
}

export function temporalIntervalArithmetic(
  operator: '+' | '-' | '*' | '/' | '%',
  left: TrinoValue,
  right: TrinoValue,
): TrinoValue | undefined {
  if (isTemporalValue(left) && isTemporalValue(right)) {
    if (operator !== '-') return undefined;
    const leftParameters = temporalTypeParameters(left.type)!;
    const rightParameters = temporalTypeParameters(right.type)!;
    const dateTimestampPair = !leftParameters.withTimeZone
      && !rightParameters.withTimeZone
      && (leftParameters.kind === 'date' && rightParameters.kind === 'timestamp'
        || leftParameters.kind === 'timestamp' && rightParameters.kind === 'date');
    if ((!dateTimestampPair && leftParameters.kind !== rightParameters.kind)
      || leftParameters.withTimeZone !== rightParameters.withTimeZone) {
      throw new Error('Cannot subtract temporal values with different types');
    }
    const precision = Math.max(6, leftParameters.precision, rightParameters.precision);
    const type = derivedIntervalType('day', 'second', precision);
    return fitInterval(temporalToPicos(left) - temporalToPicos(right), type, false);
  }
  const temporal = isTemporalValue(left) ? left : isTemporalValue(right) ? right : undefined;
  const interval = isIntervalValue(left) ? left : isIntervalValue(right) ? right : undefined;
  if (temporal === undefined || interval === undefined) return undefined;
  if (operator !== '+' && operator !== '-') {
    throw new Error('Operator ' + operator + ' cannot be applied to temporal and interval values');
  }
  if (isTemporalValue(left) && isIntervalValue(right)) {
    return addIntervalToTemporal(temporal, interval, operator === '-' ? -1n : 1n);
  }
  if (operator === '+') return addIntervalToTemporal(temporal, interval, 1n);
  throw new Error('Cannot subtract a temporal value from an interval');
}

function addIntervalToTemporal(temporal: TemporalValue, interval: IntervalValue, direction: bigint): TemporalValue {
  const temporalParameters = temporalTypeParameters(temporal.type)!;
  const intervalParameters = intervalTypeParameters(interval.type)!;
  const amount = interval.value * direction;
  if (intervalParameters.family === 'yearMonth') {
    if (temporalParameters.kind === 'time') throw new Error('Cannot apply a year-month interval to TIME');
    return addMonths(temporal, amount);
  }
  if (temporalParameters.kind === 'date') {
    if (amount % picosPerDay !== 0n) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'DATE arithmetic requires a whole number of days');
    }
  }
  const resultType = temporalParameters.kind === 'date'
    ? temporal.type
    : temporalType(
      temporalParameters.kind,
      Math.max(temporalParameters.precision, intervalParameters.fractionalSecondPrecision, 3),
      temporalParameters.withTimeZone,
    );
  return picosToTemporal(resultType, temporalToPicos(temporal) + amount, temporal.timeZone);
}

function addMonths(value: TemporalValue, months: bigint): TemporalValue {
  const match = /^(\d{4})-(\d{2})-(\d{2})(.*)$/.exec(temporalLocalValue(value));
  if (match === null) throw new Error('Invalid ' + value.type + ' value');
  const year = BigInt(match[1]!);
  const month = BigInt(match[2]!);
  const day = Number(match[3]);
  const index = year * 12n + month - 1n + months;
  const targetYear = floorDiv(index, 12n);
  const targetMonth = Number(index - targetYear * 12n) + 1;
  if (targetYear < 1n || targetYear > 9999n) throw new Error('Date arithmetic is outside the supported calendar range');
  const leap = targetYear % 4n === 0n && (targetYear % 100n !== 0n || targetYear % 400n === 0n);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][targetMonth - 1]!;
  const targetDay = Math.min(day, daysInMonth);
  const date = String(targetYear).padStart(4, '0') + '-' + twoDigits(targetMonth) + '-' + twoDigits(targetDay);
  const suffix = match[4] ?? '';
  const localValue = date + suffix;
  const parameters = temporalTypeParameters(value.type)!;
  if (!parameters.withTimeZone) return temporalValue(localValue, value.type);
  return temporalValue(`${localValue} ${value.timeZone ?? 'UTC'}`, value.type);
}

function temporalToPicos(value: TemporalValue): bigint {
  const parameters = temporalTypeParameters(value.type)!;
  let year = 1970;
  let month = 1;
  let day = 1;
  let clock = value.value;
  if (parameters.kind !== 'time') {
    const match = /^(\d{4})-(\d{2})-(\d{2})(?: (.*))?$/.exec(value.value);
    if (match === null) throw new Error('Invalid ' + value.type + ' value');
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
    clock = match[4] ?? '00:00:00';
  }
  const timeMatch = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z)?$/.exec(clock);
  if (timeMatch === null) throw new Error('Invalid ' + value.type + ' value');
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(Number(timeMatch[1]), Number(timeMatch[2]), Number(timeMatch[3]), 0);
  const fraction = BigInt((timeMatch[4] ?? '').padEnd(12, '0'));
  return BigInt(date.getTime()) * 1_000_000_000n + fraction;
}

function picosToTemporal(type: TemporalValue['type'], picos: bigint, timeZone?: string): TemporalValue {
  const parameters = temporalTypeParameters(type)!;
  const day = floorDiv(picos, picosPerDay);
  const withinDay = picos - day * picosPerDay;
  if (parameters.kind === 'date' && withinDay !== 0n) throw new Error('DATE arithmetic requires a whole number of days');
  let normalizedDay = day;
  let timeOfDay = withinDay;
  if (parameters.kind === 'time') {
    normalizedDay = 0n;
  }
  const milliseconds = normalizedDay * 86_400_000n;
  if (milliseconds < -8_640_000_000_000_000n || milliseconds > 8_640_000_000_000_000n) {
    throw new Error('Date arithmetic is outside the supported calendar range');
  }
  const date = new Date(Number(milliseconds));
  if (Number.isNaN(date.getTime())) throw new Error('Date arithmetic is outside the supported calendar range');
  const dateText = String(date.getUTCFullYear()).padStart(4, '0')
    + '-' + twoDigits(date.getUTCMonth() + 1) + '-' + twoDigits(date.getUTCDate());
  if (parameters.kind === 'date') return temporalValue(dateText, type);
  if (parameters.kind === 'time') timeOfDay = ((picos % picosPerDay) + picosPerDay) % picosPerDay;
  const seconds = timeOfDay / picosPerSecond;
  const fraction = (timeOfDay % picosPerSecond).toString().padStart(12, '0');
  const hour = seconds / 3600n;
  const minute = seconds % 3600n / 60n;
  const second = seconds % 60n;
  const clock = twoDigits(Number(hour)) + ':' + twoDigits(Number(minute)) + ':' + twoDigits(Number(second)) + '.' + fraction
    + (parameters.withTimeZone ? 'Z' : '');
  const result = temporalValue(parameters.kind === 'time' ? clock : dateText + ' ' + clock, type);
  return parameters.withTimeZone ? { ...result, timeZone: timeZone ?? 'UTC' } : result;
}

function parseYearMonth(text: string, parameters: IntervalTypeParameters): bigint {
  let years = 0n;
  let months = 0n;
  if (parameters.startUnit === 'year' && parameters.endUnit === 'month') {
    const match = /^(\d+)-(\d{1,2})$/.exec(text);
    if (match === null) throw new Error('Invalid YEAR TO MONTH interval value');
    years = BigInt(match[1]!);
    months = BigInt(match[2]!);
    if (months >= 12n) throw new Error('Month field must be between 0 and 11');
  } else if (parameters.startUnit === 'year') {
    if (!/^\d+$/.test(text)) throw new Error('Invalid YEAR interval value');
    years = BigInt(text);
  } else {
    if (!/^\d+$/.test(text)) throw new Error('Invalid MONTH interval value');
    months = BigInt(text);
  }
  return years * 12n + months;
}

function parseDayTime(text: string, parameters: IntervalTypeParameters): bigint {
  const { startUnit, endUnit } = parameters;
  if (startUnit === endUnit) {
    if (startUnit === 'second') {
      const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
      if (match === null) throw new Error('Invalid SECOND interval value');
      return BigInt(match[1]!) * picosPerSecond + fractionPicos(match[2]);
    }
    if (!/^\d+$/.test(text)) throw new Error('Invalid ' + startUnit.toUpperCase() + ' interval value');
    return BigInt(text) * unitPicos(startUnit);
  }
  if (startUnit === 'day') {
    const match = /^(\d+)\s+(\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/.exec(text);
    if (match === null) throw new Error('Invalid ' + startUnit.toUpperCase() + ' TO ' + endUnit.toUpperCase() + ' interval value');
    const hours = Number(match[2]);
    const minutes = match[3] === undefined ? 0 : Number(match[3]);
    const seconds = match[4] === undefined ? 0 : Number(match[4]);
    if (hours > 23 || minutes > 59 || seconds > 59) throw new Error('Interval field is outside its valid range');
    if (endUnit === 'hour' && (match[3] !== undefined || match[4] !== undefined)) throw new Error('Invalid DAY TO HOUR interval value');
    if (endUnit === 'minute' && match[3] === undefined) throw new Error('Invalid DAY TO MINUTE interval value');
    if (endUnit === 'minute' && match[4] !== undefined) throw new Error('Invalid DAY TO MINUTE interval value');
    if (endUnit === 'second' && match[4] === undefined) throw new Error('Invalid DAY TO SECOND interval value');
    return BigInt(match[1]!) * picosPerDay + BigInt(hours) * picosPerHour
      + BigInt(minutes) * picosPerMinute + BigInt(seconds) * picosPerSecond + fractionPicos(match[5]);
  }
  if (startUnit === 'hour') {
    const match = /^(\d+):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/.exec(text);
    if (match === null) throw new Error('Invalid HOUR TO ' + endUnit.toUpperCase() + ' interval value');
    const minutes = Number(match[2]);
    const seconds = match[3] === undefined ? 0 : Number(match[3]);
    if (minutes > 59 || seconds > 59) throw new Error('Interval field is outside its valid range');
    if (endUnit === 'minute' && match[3] !== undefined) throw new Error('Invalid HOUR TO MINUTE interval value');
    if (endUnit === 'second' && match[3] === undefined) throw new Error('Invalid HOUR TO SECOND interval value');
    return BigInt(match[1]!) * picosPerHour + BigInt(minutes) * picosPerMinute
      + BigInt(seconds) * picosPerSecond + fractionPicos(match[4]);
  }
  if (startUnit === 'minute') {
    const match = /^(\d+):(\d{2})(?:\.(\d+))?$/.exec(text);
    if (match === null) throw new Error('Invalid MINUTE TO SECOND interval value');
    const seconds = Number(match[2]);
    if (seconds > 59) throw new Error('Interval field is outside its valid range');
    return BigInt(match[1]!) * picosPerMinute + BigInt(seconds) * picosPerSecond + fractionPicos(match[3]);
  }
  throw new Error('Unsupported day-time interval qualifier');
}

function formatYearMonth(magnitude: bigint, parameters: IntervalTypeParameters): string {
  if (parameters.startUnit === 'month') return magnitude.toString();
  const years = magnitude / 12n;
  if (parameters.endUnit === 'year') return years.toString();
  return years.toString() + '-' + (magnitude % 12n).toString();
}

function formatDayTime(magnitude: bigint, parameters: IntervalTypeParameters): string {
  const start = parameters.startUnit;
  const end = parameters.endUnit;
  let leading: bigint;
  let remainder: bigint;
  if (start === 'day') {
    leading = magnitude / picosPerDay;
    remainder = magnitude % picosPerDay;
    if (end === 'day') return leading.toString();
    const hours = remainder / picosPerHour;
    remainder %= picosPerHour;
    if (end === 'hour') return leading.toString() + ' ' + twoDigits(Number(hours));
    const minutes = remainder / picosPerMinute;
    remainder %= picosPerMinute;
    if (end === 'minute') return leading.toString() + ' ' + twoDigits(Number(hours)) + ':' + twoDigits(Number(minutes));
    return leading.toString() + ' ' + twoDigits(Number(hours)) + ':' + twoDigits(Number(minutes))
      + ':' + formatSeconds(remainder, parameters.fractionalSecondPrecision, true);
  }
  if (start === 'hour') {
    leading = magnitude / picosPerHour;
    remainder = magnitude % picosPerHour;
    if (end === 'hour') return leading.toString();
    const minutes = remainder / picosPerMinute;
    remainder %= picosPerMinute;
    if (end === 'minute') return leading.toString() + ':' + twoDigits(Number(minutes));
    return leading.toString() + ':' + twoDigits(Number(minutes)) + ':' + formatSeconds(remainder, parameters.fractionalSecondPrecision, true);
  }
  if (start === 'minute') {
    leading = magnitude / picosPerMinute;
    remainder = magnitude % picosPerMinute;
    if (end === 'minute') return leading.toString();
    return leading.toString() + ':' + formatSeconds(remainder, parameters.fractionalSecondPrecision, true);
  }
  return formatSeconds(magnitude, parameters.fractionalSecondPrecision);
}

function formatSeconds(picos: bigint, precision: number, fixedWidth = false): string {
  const seconds = picos / picosPerSecond;
  const whole = fixedWidth ? seconds.toString().padStart(2, '0') : seconds.toString();
  if (precision === 0) return whole;
  const fraction = (picos % picosPerSecond).toString().padStart(12, '0').slice(0, precision);
  return whole + '.' + fraction;
}

function leadingFieldMagnitude(value: bigint, parameters: IntervalTypeParameters): bigint {
  const magnitude = value < 0n ? -value : value;
  if (parameters.family === 'yearMonth') {
    return parameters.startUnit === 'year' ? magnitude / 12n : magnitude;
  }
  return magnitude / unitPicos(parameters.startUnit);
}

function unitPicos(unit: IntervalUnit): bigint {
  switch (unit) {
    case 'day': return picosPerDay;
    case 'hour': return picosPerHour;
    case 'minute': return picosPerMinute;
    case 'second': return picosPerSecond;
    default: return 0n;
  }
}

function fractionPicos(fraction: string | undefined): bigint {
  if (fraction === undefined || fraction === '') return 0n;
  return BigInt(fraction.slice(0, maximumPrecision).padEnd(maximumPrecision, '0'));
}

function roundPicos(value: bigint, precision: number): bigint {
  if (precision >= maximumPrecision) return value;
  const quantum = 10n ** BigInt(maximumPrecision - precision);
  const quotient = value / quantum;
  const remainder = value % quantum;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  if (twice > quantum) return (quotient + (remainder > 0n ? 1n : -1n)) * quantum;
  if (twice === quantum && remainder > 0n) return (quotient + 1n) * quantum;
  return quotient * quantum;
}

function roundParsedInterval(value: bigint, precision: number, fraction: string | undefined): bigint {
  const rounded = roundPicos(value, precision);
  if (fraction === undefined || fraction.length <= maximumPrecision) return rounded;
  const excess = fraction.slice(maximumPrecision);
  if (!/[1-9]/.test(excess)) return rounded;
  if (precision < maximumPrecision) {
    const quantum = 10n ** BigInt(maximumPrecision - precision);
    const remainder = value % quantum;
    const magnitude = remainder < 0n ? -remainder : remainder;
    if (magnitude * 2n === quantum) {
      const quotient = value / quantum;
      return (quotient + (value < 0n ? -1n : 1n)) * quantum;
    }
    return rounded;
  }
  const first = excess[0] ?? '0';
  const restHasValue = /[1-9]/.test(excess.slice(1));
  if (first > '5' || first === '5' && restHasValue) return value + (value < 0n ? -1n : 1n);
  if (first === '5' && value >= 0n) return value + 1n;
  return value;
}

function numericRatio(value: TrinoValue): readonly [bigint, bigint] {
  let text: string;
  if (isDecimalValue(value)) text = decimalToString(value);
  else if (isNumberValue(value)) text = numberToString(value);
  else if (typeof value === 'number' || typeof value === 'bigint') text = String(value);
  else throw new Error('Interval arithmetic requires a numeric value');
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) throw new Error('Interval arithmetic requires a finite numeric value');
  const sign = match[1] === '-' ? -1n : 1n;
  const fraction = match[3] ?? '';
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) throw new Error('Numeric scale is outside the supported range');
  let numerator = BigInt((match[2]! + fraction) || '0') * sign;
  let denominator = 10n ** BigInt(fraction.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  return [numerator, denominator];
}

function isNumeric(value: TrinoValue): boolean {
  return typeof value === 'number' || typeof value === 'bigint' || isDecimalValue(value) || isNumberValue(value);
}

function roundRatio(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');
  if (denominator < 0n) return roundRatio(-numerator, -denominator);
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  if (twice > denominator) return quotient + (remainder > 0n ? 1n : -1n);
  if (twice === denominator && remainder > 0n) return quotient + 1n;
  return quotient;
}

function validateQualifier(start: IntervalUnit, end: IntervalUnit): void {
  const startIndex = unitOrder.indexOf(start);
  const endIndex = unitOrder.indexOf(end);
  const validYearMonth = startIndex <= 1 && endIndex <= 1 && startIndex <= endIndex;
  const validDayTime = startIndex >= 2 && endIndex >= 2 && startIndex <= endIndex;
  if (!validYearMonth && !validDayTime) throw new Error('Invalid interval qualifier');
}

function validateLeadingPrecision(startUnit: IntervalUnit, value: number): void {
  const maximum = leadingPrecisionLimit(startUnit);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError('Interval leading precision must be between 1 and ' + maximum);
  }
}

function leadingPrecisionLimit(startUnit: IntervalUnit): number {
  return startUnit === 'second' ? maximumPrecision + 1 : maximumPrecision;
}

function maximumIntervalMagnitude(parameters: IntervalTypeParameters): bigint {
  const leadingMaximum = 10n ** BigInt(parameters.leadingPrecision) - 1n;
  if (parameters.family === 'yearMonth') {
    if (parameters.startUnit === 'year') {
      return leadingMaximum * 12n + (parameters.endUnit === 'month' ? 11n : 0n);
    }
    return leadingMaximum;
  }
  const leadingUnit = unitPicos(parameters.startUnit);
  const leadingValue = leadingMaximum * leadingUnit;
  if (parameters.endUnit === parameters.startUnit) {
    if (parameters.startUnit !== 'second' || parameters.fractionalSecondPrecision === 0) return leadingValue;
    const quantum = 10n ** BigInt(maximumPrecision - parameters.fractionalSecondPrecision);
    return leadingValue + leadingUnit - quantum;
  }
  const trailingQuantum = parameters.endUnit === 'second'
    ? 10n ** BigInt(maximumPrecision - parameters.fractionalSecondPrecision)
    : unitPicos(parameters.endUnit);
  return leadingValue + leadingUnit - trailingQuantum;
}

function validateFractionalPrecision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximumPrecision) {
    throw new RangeError('Interval fractional precision must be between 0 and ' + maximumPrecision);
  }
}

function floorDiv(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  const remainder = value % divisor;
  return remainder < 0n ? quotient - 1n : quotient;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
