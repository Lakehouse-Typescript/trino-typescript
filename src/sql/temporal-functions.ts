import type { IntervalValue, TemporalValue, TrinoValue } from '../types.js';
import { isDecimalValue, isNumberValue, isTemporalValue } from '../types.js';
import { intervalTypeFromParts, temporalIntervalArithmetic } from './interval.js';
import { decimalToString } from './decimal.js';
import { numberToDouble } from './number.js';
import { TrinoSqlError } from './errors.js';
import {
  commonTemporalType,
  temporalAtTimeZone,
  temporalComparisonKey,
  temporalLocalValue,
  temporalTimeZoneOffset,
  temporalType,
  temporalTypeParameters,
  temporalValue,
} from './temporal.js';

const picosPerMillisecond = 1_000_000_000n;
const picosPerSecond = 1_000_000_000_000n;
const picosPerMinute = 60n * picosPerSecond;
const picosPerHour = 60n * picosPerMinute;
const picosPerDay = 24n * picosPerHour;

export function dateTrunc(unit: string, value: TrinoValue): TemporalValue {
  if (!isTemporalValue(value)) throw new Error('date_trunc requires a DATE, TIME, or TIMESTAMP value');
  const parameters = temporalTypeParameters(value.type)!;
  const normalizedUnit = requireDateTimeUnit('date_trunc', unit, parameters.kind);
  const local = temporalLocalValue(value);
  const date = parameters.kind === 'date' ? local : parameters.kind === 'time' ? undefined : local.slice(0, 10);
  const clock = parameters.kind === 'date' ? undefined : parameters.kind === 'time' ? local : local.slice(11);
  let truncatedDate = date;
  let truncatedClock = clock;

  if (normalizedUnit === 'millisecond' && clock !== undefined) {
    truncatedClock = truncateClock(clock, parameters.precision, 'millisecond');
  } else if (normalizedUnit === 'second' && clock !== undefined) {
    truncatedClock = truncateClock(clock, parameters.precision, 'second');
  } else if (normalizedUnit === 'minute' && clock !== undefined) {
    truncatedClock = truncateClock(clock, parameters.precision, 'minute');
  } else if (normalizedUnit === 'hour' && clock !== undefined) {
    truncatedClock = truncateClock(clock, parameters.precision, 'hour');
  } else if (normalizedUnit === 'day' && date !== undefined && clock !== undefined) {
    truncatedClock = zeroClock(parameters.precision);
  } else if (date !== undefined && ['week', 'month', 'quarter', 'year'].includes(normalizedUnit)) {
    truncatedDate = truncateDate(date, normalizedUnit);
    if (clock !== undefined) truncatedClock = zeroClock(parameters.precision);
  }

  const result = truncatedDate === undefined
    ? truncatedClock!
    : truncatedClock === undefined ? truncatedDate : `${truncatedDate} ${truncatedClock}`;
  return value.timeZone === undefined
    ? temporalValue(result, value.type)
    : temporalValue(`${result} ${value.timeZone}`, value.type);
}

export function dateAdd(unit: string, amount: bigint, value: TrinoValue): TemporalValue {
  if (!isTemporalValue(value)) throw new Error('date_add requires a DATE, TIME, or TIMESTAMP value');
  const parameters = temporalTypeParameters(value.type)!;
  const normalizedUnit = requireDateTimeUnit('date_add', unit, parameters.kind);
  if (amount === 0n) return value;

  if (normalizedUnit === 'month' || normalizedUnit === 'quarter' || normalizedUnit === 'year') {
    const months = amount * (normalizedUnit === 'year' ? 12n : normalizedUnit === 'quarter' ? 3n : 1n);
    return addTemporalInterval(value, {
      kind: 'interval',
      type: intervalTypeFromParts('month', 'month', 12),
      value: months,
    });
  }

  if ((normalizedUnit === 'day' || normalizedUnit === 'week')
    && parameters.kind === 'timestamp' && parameters.withTimeZone) {
    return addLocalDays(value, amount * (normalizedUnit === 'week' ? 7n : 1n));
  }

  const scale = normalizedUnit === 'millisecond' ? picosPerMillisecond
    : normalizedUnit === 'second' ? picosPerSecond
      : normalizedUnit === 'minute' ? picosPerMinute
        : normalizedUnit === 'hour' ? picosPerHour
          : normalizedUnit === 'week' ? 7n * picosPerDay
            : picosPerDay;
  const intervalStart = normalizedUnit === 'millisecond' || normalizedUnit === 'second' ? 'second'
    : normalizedUnit === 'minute' ? 'minute'
      : normalizedUnit === 'hour' ? 'hour'
        : 'day';
  const interval: IntervalValue = {
    kind: 'interval',
    type: intervalTypeFromParts(intervalStart, intervalStart, 12,
      normalizedUnit === 'millisecond' ? 3 : normalizedUnit === 'second' ? 0 : undefined),
    value: amount * scale,
  };
  return addTemporalInterval(value, interval);
}

export function dateDiff(unit: string, firstValue: TrinoValue, secondValue: TrinoValue): bigint {
  if (!isTemporalValue(firstValue) || !isTemporalValue(secondValue)) {
    throw new Error('date_diff requires matching DATE, TIME, or TIMESTAMP values');
  }
  const common = commonTemporalType([firstValue.type, secondValue.type]);
  if (common === undefined) {
    throw new Error('date_diff requires values of the same temporal kind and time zone type');
  }
  if (firstValue.type === 'date' && common !== 'date') firstValue = temporalValue(firstValue, common);
  if (secondValue.type === 'date' && common !== 'date') secondValue = temporalValue(secondValue, common);
  const firstParameters = temporalTypeParameters(common)!;
  const normalizedUnit = requireDateTimeUnit('date_diff', unit, firstParameters.kind);

  if (firstParameters.kind === 'time') {
    const unitPicos = normalizedUnit === 'millisecond' ? picosPerMillisecond
      : normalizedUnit === 'second' ? picosPerSecond
        : normalizedUnit === 'minute' ? picosPerMinute
          : picosPerHour;
    return (temporalPicos(secondValue) - temporalPicos(firstValue)) / unitPicos;
  }

  const first = firstParameters.kind === 'timestamp' ? truncateTimestampToMilliseconds(firstValue) : firstValue;
  let second = firstParameters.kind === 'timestamp' ? truncateTimestampToMilliseconds(secondValue) : secondValue;
  if (firstParameters.kind === 'timestamp' && firstParameters.withTimeZone) {
    second = temporalAtTimeZone(second, first.timeZone ?? 'UTC');
  }

  if (firstParameters.kind === 'timestamp'
    && ['millisecond', 'second', 'minute', 'hour'].includes(normalizedUnit)) {
    const unitMillis = normalizedUnit === 'millisecond' ? 1n
      : normalizedUnit === 'second' ? 1_000n
        : normalizedUnit === 'minute' ? 60_000n
          : 3_600_000n;
    const difference = floorDiv(temporalPicos(second), picosPerMillisecond)
      - floorDiv(temporalPicos(first), picosPerMillisecond);
    return difference / unitMillis;
  }

  const order = compareTemporal(first, second);
  if (order === 0) return 0n;
  const start = order < 0 ? first : second;
  const end = order < 0 ? second : first;
  const difference = calendarUnitDifference(normalizedUnit, start, end);
  return order < 0 ? difference : -difference;
}

export function lastDayOfMonth(value: TrinoValue): TemporalValue {
  if (!isTemporalValue(value)) throw new Error('last_day_of_month requires a DATE or TIMESTAMP value');
  const parameters = temporalTypeParameters(value.type)!;
  if (parameters.kind === 'time') throw new Error('last_day_of_month requires a DATE or TIMESTAMP value');
  const { year, month } = dateParts(temporalLocalValue(value).slice(0, 10));
  const day = daysInMonth(year, month);
  return temporalValue(`${String(year).padStart(4, '0')}-${twoDigits(month)}-${twoDigits(day)}`, 'date');
}

export function fromIso8601Date(value: string): TemporalValue {
  const calendarDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (calendarDate !== null) return temporalValue(value, 'date');
  const basicDate = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (basicDate !== null) {
    return temporalValue(`${basicDate[1]}-${basicDate[2]}-${basicDate[3]}`, 'date');
  }

  const weekDate = /^(\d{4})-?W(\d{2})(?:-?([1-7]))?$/i.exec(value);
  if (weekDate !== null) {
    const year = requireIsoYear(weekDate[1]!);
    const week = Number(weekDate[2]);
    const weekday = Number(weekDate[3] ?? '1');
    const firstWeekMonday = isoWeekOneMonday(year);
    const finalWeek = (epochDay(`${String(year).padStart(4, '0')}-12-28`) - firstWeekMonday) / 7n + 1n;
    if (week < 1 || BigInt(week) > finalWeek) throw new Error(`Invalid ISO 8601 week date '${value}'`);
    return temporalValue(dateFromEpochDay(firstWeekMonday + BigInt((week - 1) * 7 + weekday - 1)), 'date');
  }

  const ordinalDate = /^(\d{4})-?(\d{3})$/.exec(value);
  if (ordinalDate !== null) {
    const year = requireIsoYear(ordinalDate[1]!);
    const dayOfYear = Number(ordinalDate[2]);
    const maximum = daysInMonth(year, 2) === 29 ? 366 : 365;
    if (dayOfYear < 1 || dayOfYear > maximum) throw new Error(`Invalid ISO 8601 ordinal date '${value}'`);
    const firstDay = epochDay(`${String(year).padStart(4, '0')}-01-01`);
    return temporalValue(dateFromEpochDay(firstDay + BigInt(dayOfYear - 1)), 'date');
  }

  throw new Error(`Invalid ISO 8601 date '${value}'`);
}

export function extractCalendarDateField(field: string, dateText: string): number {
  const { year, month } = dateParts(dateText);
  const day = epochDay(dateText);
  switch (field) {
    case 'year': return year;
    case 'month': return month;
    case 'quarter': return Math.floor((month - 1) / 3) + 1;
    case 'day':
    case 'day_of_month': return dateParts(dateText).day;
    case 'day_of_week': return weekdayMondayZero(day) + 1;
    case 'day_of_year': return Number(day - epochDayFromParts(year, 1, 1)) + 1;
    case 'week':
    case 'week_of_year': return isoWeekFields(day).week;
    case 'year_of_week':
    case 'yow': return isoWeekFields(day).year;
    default: throw new Error(`Unsupported calendar field '${field}'`);
  }
}

export function fromIso8601Timestamp(
  value: string,
  sessionTimeZone: string,
  precision = 3,
  requireTime = false,
): TemporalValue {
  const separator = value.search(/[Tt]/);
  if (requireTime && separator < 0) throw new Error(`Invalid ISO 8601 timestamp '${value}'`);
  let dateText = value;
  let timeText = '';
  let explicitZone: string | undefined;
  if (separator >= 0) {
    dateText = value.slice(0, separator);
    timeText = value.slice(separator + 1);
    const zone = /(Z|[+-]\d{2}(?::?\d{2})?)$/i.exec(timeText);
    if (zone !== null) {
      explicitZone = normalizeIsoOffset(zone[1]!);
      timeText = timeText.slice(0, -zone[1]!.length);
    }
    if (timeText === '') throw new Error(`Invalid ISO 8601 timestamp '${value}'`);
  } else if (/Z$/i.test(value)) {
    explicitZone = 'UTC';
    dateText = value.slice(0, -1);
  }

  let clock = '00:00:00';
  if (timeText !== '') {
    const match = /^(\d{2})(?::?(\d{2}))?(?::?(\d{2})(?:[.,](\d+))?)?$/.exec(timeText);
    if (match === null) throw new Error(`Invalid ISO 8601 timestamp '${value}'`);
    clock = `${match[1]}:${match[2] ?? '00'}:${match[3] ?? '00'}${match[4] === undefined ? '' : `.${match[4]}`}`;
  }

  const date = fromIso8601Date(dateText).value;
  return temporalValue(
    `${date} ${clock} ${explicitZone ?? sessionTimeZone}`,
    temporalType('timestamp', precision, true),
  );
}

export function toIso8601(value: TrinoValue): string {
  if (!isTemporalValue(value)) throw new Error('to_iso8601 requires a DATE, TIME, or TIMESTAMP value');
  const parameters = temporalTypeParameters(value.type)!;
  if (!parameters.withTimeZone) {
    return parameters.kind === 'timestamp'
      ? temporalLocalValue(value).replace(' ', 'T')
      : temporalLocalValue(value);
  }

  const localValue = temporalLocalValue(value);
  const dateTime = parameters.kind === 'timestamp' ? localValue.replace(' ', 'T') : localValue;
  const epochMillis = parameters.kind === 'time' ? 0 : timestampEpochMillis(value);
  const offset = temporalTimeZoneOffset(value.timeZone ?? 'UTC', epochMillis);
  return `${dateTime}${offset === '+00:00' ? 'Z' : offset}`;
}

export function fromUnixTime(value: TrinoValue, timeZone: string): TemporalValue {
  const unixTime = numericDouble(value, 'from_unixtime');
  const epochMillis = unixTimeToEpochMillis(unixTime);
  const instant = new Date(epochMillis);
  if (!Number.isFinite(instant.getTime())) throw new Error('from_unixtime value is outside the supported range');
  const year = instant.getUTCFullYear();
  if (year < 1 || year > 9999) throw new Error('from_unixtime value is outside the supported calendar range');
  const utc = temporalValue(`${instant.toISOString().slice(0, 23).replace('T', ' ')} UTC`, temporalType('timestamp', 3, true));
  return temporalAtTimeZone(utc, timeZone);
}

export function fromUnixTimeNanos(value: TrinoValue, timeZone: string): TemporalValue {
  const unixTimeNanos = exactNumericRoundedToBigInt(value, 'from_unixtime_nanos');
  const epochSeconds = floorDiv(unixTimeNanos, 1_000_000_000n);
  const nanosOfSecond = unixTimeNanos - epochSeconds * 1_000_000_000n;
  const instant = new Date(Number(epochSeconds) * 1000);
  if (!Number.isFinite(instant.getTime())) throw new Error('from_unixtime_nanos value is outside the supported range');
  const year = instant.getUTCFullYear();
  if (year < 1 || year > 9999) throw new Error('from_unixtime_nanos value is outside the supported calendar range');
  const utc = temporalValue(
    `${instant.toISOString().slice(0, 19).replace('T', ' ')}.${nanosOfSecond.toString().padStart(9, '0')} UTC`,
    temporalType('timestamp', 9, true),
  );
  return temporalAtTimeZone(utc, timeZone);
}

export function toUnixTime(value: TrinoValue): number {
  if (!isTemporalValue(value)) throw new Error('to_unixtime requires a TIMESTAMP WITH TIME ZONE value');
  const parameters = temporalTypeParameters(value.type)!;
  if (parameters.kind !== 'timestamp' || !parameters.withTimeZone) {
    throw new Error('to_unixtime requires a TIMESTAMP WITH TIME ZONE value');
  }
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(value.value);
  if (match === null) throw new Error(`Invalid ${value.type} value`);
  const epochMillis = Date.parse(`${match[1]!.replace(' ', 'T')}Z`);
  if (!Number.isFinite(epochMillis)) throw new Error(`Invalid ${value.type} value`);
  const epochSeconds = epochMillis / 1000;
  const picosOfSecond = Number(BigInt((match[2] ?? '').padEnd(12, '0') || '0'));
  const fraction = picosOfSecond / Number(picosPerSecond);
  const fractionError = (picosOfSecond - fraction * Number(picosPerSecond)) / Number(picosPerSecond);
  const sum = epochSeconds + fraction;
  const sumError = fraction - (sum - epochSeconds);
  return sum + (sumError + fractionError);
}

export function parseDuration(value: string): IntervalValue {
  const unitMilliseconds: Readonly<Record<string, number>> = {
    ns: 1 / 1_000_000,
    us: 1 / 1_000,
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  const invalid = () => new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Invalid duration: ${value}`);
  let magnitude: number | undefined;
  let unit: string | undefined;
  const last = value.at(-1);
  const previous = value.at(-2);
  const suffixLength = last === 's' && value.length >= 3 && previous !== undefined && 'num'.includes(previous) ? 2
    : last !== undefined && 'smhd'.includes(last) ? 1 : 0;
  if (suffixLength > 0) {
    const suffix = value.slice(-suffixLength);
    const number = javaDouble(value.slice(0, -suffixLength));
    if (unitMilliseconds[suffix] !== undefined && number !== undefined && Number.isFinite(number) && number >= 0) {
      magnitude = number;
      unit = suffix;
    }
  }
  if (magnitude === undefined) {
    const match = /^[\t\n\x0B\f\r ]*(\d+(?:\.\d+)?)[\t\n\x0B\f\r ]*([a-zA-Z]+)[\t\n\x0B\f\r ]*$/.exec(value);
    if (match === null || unitMilliseconds[match[2]!] === undefined) throw invalid();
    magnitude = Number(match[1]);
    unit = match[2];
    if (!Number.isFinite(magnitude)) throw invalid();
  }
  const rounded = Math.floor(magnitude * unitMilliseconds[unit!]! + 0.5);
  if (!Number.isFinite(rounded) || rounded > 2 ** 63) throw invalid();
  const maxLong = (1n << 63n) - 1n;
  const milliseconds = rounded >= 2 ** 63 ? maxLong : BigInt(rounded);
  if (milliseconds > maxLong / 1000n) {
    throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', `Duration exceeds interval range: ${value}`);
  }
  return {
    kind: 'interval',
    type: intervalTypeFromParts('day', 'second', 9, 6),
    value: milliseconds * picosPerMillisecond,
  };
}

function javaDouble(value: string): number | undefined {
  const text = value.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[dDfF]?$/.test(text)) {
    return Number(text.replace(/[dDfF]$/, ''));
  }
  const hex = /^([+-]?)0[xX]([\da-fA-F]+(?:\.[\da-fA-F]*)?|\.[\da-fA-F]+)[pP]([+-]?\d+)[dDfF]?$/.exec(text);
  if (hex === null) return undefined;
  const [whole, fraction = ''] = hex[2]!.split('.');
  const significand = BigInt('0x' + (whole! + fraction || '0'));
  if (significand === 0n) return hex[1] === '-' ? -0 : 0;
  const shift = Math.max(0, significand.toString(2).length - 53);
  let rounded = significand >> BigInt(shift);
  if (shift > 0) {
    const remainder = significand - (rounded << BigInt(shift));
    const half = 1n << BigInt(shift - 1);
    if (remainder > half || remainder === half && rounded % 2n !== 0n) rounded++;
  }
  const exponent = Number(hex[3]) - fraction.length * 4 + shift;
  const first = Math.max(-1022, Math.min(1023, exponent));
  const number = Number(rounded) * 2 ** first * 2 ** (exponent - first);
  return hex[1] === '-' ? -number : number;
}

export function humanReadableSeconds(value: TrinoValue): string {
  const inputSeconds = numericDouble(value, 'human_readable_seconds');
  if (!Number.isFinite(inputSeconds)) throw new Error(`Invalid argument found: ${inputSeconds}`);

  const roundedSeconds = Math.floor(Math.abs(inputSeconds) + 0.5);
  const maximumSeconds = (1n << 63n) - 1n;
  let seconds = BigInt(roundedSeconds);
  if (seconds > maximumSeconds) seconds = maximumSeconds;

  const weeks = seconds / 604_800n;
  seconds %= 604_800n;
  const days = seconds / 86_400n;
  seconds %= 86_400n;
  const hours = seconds / 3_600n;
  seconds %= 3_600n;
  const minutes = seconds / 60n;
  seconds %= 60n;
  const periods = [
    renderDurationPeriod(weeks, 'week'),
    renderDurationPeriod(days, 'day'),
    renderDurationPeriod(hours, 'hour'),
    renderDurationPeriod(minutes, 'minute'),
    renderDurationPeriod(seconds, 'second'),
  ].filter((period): period is string => period !== undefined);
  return periods.length === 0 ? '0 seconds' : periods.join(', ');
}

function renderDurationPeriod(value: bigint, unit: string): string | undefined {
  if (value === 0n) return undefined;
  return `${value} ${unit}${value === 1n ? '' : 's'}`;
}

function numericDouble(value: TrinoValue, functionName: string): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (isDecimalValue(value)) return Number(decimalToString(value));
  if (isNumberValue(value)) return numberToDouble(value);
  throw new Error(`${functionName} requires a numeric argument`);
}

function exactNumericRoundedToBigInt(value: TrinoValue, functionName: string): bigint {
  if (typeof value === 'bigint') return value;
  if (isDecimalValue(value)) return roundScaledInteger(value.unscaled, value.scale);
  if (isNumberValue(value) && !('special' in value)) return roundScaledInteger(value.unscaled, value.scale);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(`${functionName} requires an exact numeric argument`);
}

function roundScaledInteger(unscaled: bigint, scale: number): bigint {
  if (scale <= 0) return unscaled * 10n ** BigInt(-scale);
  const divisor = 10n ** BigInt(scale);
  const quotient = unscaled / divisor;
  const remainder = unscaled % divisor;
  if ((remainder < 0n ? -remainder : remainder) * 2n < divisor) return quotient;
  return quotient + (unscaled < 0n ? -1n : 1n);
}

function unixTimeToEpochMillis(unixTime: number): number {
  const millis = unixTime * 1000;
  if (!Number.isFinite(millis)) throw new Error('from_unixtime value is outside the supported range');
  if (Math.abs(millis) >= 2 ** 52) return Math.trunc(millis);

  const floor = Math.floor(millis);
  const fraction = millis - floor;
  const ulp = millis === 0 ? Number.MIN_VALUE : 2 ** (Math.floor(Math.log2(Math.abs(millis))) - 52);
  if (Math.abs(fraction - 0.5) > 2 * ulp) return Math.round(millis);

  const lowerMillis = floor;
  const halfMillisecond = (2 * lowerMillis + 1) / 2000;
  if (unixTime > halfMillisecond || (unixTime === halfMillisecond && unixTime > 0)) return lowerMillis + 1;
  return lowerMillis;
}

function addTemporalInterval(value: TemporalValue, interval: IntervalValue): TemporalValue {
  const result = temporalIntervalArithmetic('+', value, interval);
  if (!isTemporalValue(result)) throw new Error('date_add could not apply the interval');
  return temporalValue(result, value.type);
}

function addLocalDays(value: TemporalValue, days: bigint): TemporalValue {
  const local = temporalLocalValue(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})(.*)$/.exec(local);
  if (match === null) throw new Error(`Invalid ${value.type} value`);
  const date = new Date(0);
  date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setUTCHours(0, 0, 0, 0);
  const targetMillis = BigInt(date.getTime()) + days * 86_400_000n;
  if (targetMillis < -8_640_000_000_000_000n || targetMillis > 8_640_000_000_000_000n) {
    throw new Error('Date arithmetic is outside the supported calendar range');
  }
  const target = new Date(Number(targetMillis));
  const year = target.getUTCFullYear();
  if (year < 1 || year > 9999) throw new Error('Date arithmetic is outside the supported calendar range');
  const targetDate = `${String(year).padStart(4, '0')}-${twoDigits(target.getUTCMonth() + 1)}-${twoDigits(target.getUTCDate())}`;
  return temporalValue(`${targetDate}${match[4]} ${value.timeZone ?? 'UTC'}`, value.type);
}

function requireDateTimeUnit(
  functionName: 'date_add' | 'date_diff' | 'date_trunc',
  unit: string,
  kind: 'date' | 'time' | 'timestamp',
): string {
  const normalized = unit.toLowerCase();
  const valid = kind === 'date'
    ? ['day', 'week', 'month', 'quarter', 'year']
    : kind === 'time'
      ? ['millisecond', 'second', 'minute', 'hour']
      : ['millisecond', 'second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year'];
  if (!valid.includes(normalized)) throw new Error(`Invalid ${kind.toUpperCase()} unit '${unit}' for ${functionName}`);
  return normalized;
}

function calendarUnitDifference(unit: string, start: TemporalValue, end: TemporalValue): bigint {
  const startDate = temporalLocalValue(start).slice(0, 10);
  const endDate = temporalLocalValue(end).slice(0, 10);
  const dayDifference = epochDay(endDate) - epochDay(startDate);
  let estimate: bigint;
  if (unit === 'day') {
    estimate = dayDifference;
  } else if (unit === 'week') {
    estimate = dayDifference / 7n;
  } else {
    const startParts = dateParts(startDate);
    const endParts = dateParts(endDate);
    const startMonthIndex = BigInt(startParts.year) * 12n + BigInt(startParts.month - 1);
    const endMonthIndex = BigInt(endParts.year) * 12n + BigInt(endParts.month - 1);
    estimate = unit === 'month' ? endMonthIndex - startMonthIndex
      : unit === 'quarter' ? endMonthIndex / 3n - startMonthIndex / 3n
        : BigInt(endParts.year - startParts.year);
  }

  const candidate = dateAdd(unit, estimate, start);
  return compareTemporal(candidate, end) > 0 ? estimate - 1n : estimate;
}

function compareTemporal(left: TemporalValue, right: TemporalValue): number {
  const leftKey = temporalComparisonKey(left);
  const rightKey = temporalComparisonKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function truncateTimestampToMilliseconds(value: TemporalValue): TemporalValue {
  const parameters = temporalTypeParameters(value.type)!;
  if (parameters.kind !== 'timestamp' || parameters.precision <= 3) return value;
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/.exec(value.value);
  if (match === null) throw new Error(`Invalid ${value.type} value`);
  const localText = `${match[1]}.${(match[2] ?? '').slice(0, 3).padEnd(3, '0')}`;
  const type = temporalType('timestamp', 3, parameters.withTimeZone);
  if (value.timeZone === undefined) return temporalValue(localText, type);
  const utcValue = temporalValue(`${localText}Z`, type);
  return temporalAtTimeZone(utcValue, value.timeZone);
}

function temporalPicos(value: TemporalValue): bigint {
  const parameters = temporalTypeParameters(value.type)!;
  const text = value.value.replace(/Z$/, '');
  let dateText: string | undefined;
  let clockText: string;
  if (parameters.kind === 'date') {
    dateText = text;
    clockText = '00:00:00';
  } else if (parameters.kind === 'time') {
    clockText = text;
  } else {
    const match = /^(\d{4}-\d{2}-\d{2}) (.*)$/.exec(text);
    if (match === null) throw new Error(`Invalid ${value.type} value`);
    dateText = match[1];
    clockText = match[2]!;
  }
  const clock = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(clockText);
  if (clock === null) {
    if (parameters.kind === 'date') return BigInt(epochDay(dateText!)) * picosPerDay;
    throw new Error(`Invalid ${value.type} value`);
  }
  const clockPicos = BigInt(clock[1]!) * picosPerHour
    + BigInt(clock[2]!) * picosPerMinute
    + BigInt(clock[3]!) * picosPerSecond
    + BigInt((clock[4] ?? '').padEnd(12, '0').slice(0, 12));
  return (dateText === undefined ? 0n : BigInt(epochDay(dateText)) * picosPerDay) + clockPicos;
}

function dateParts(dateText: string): { readonly year: number; readonly month: number; readonly day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText);
  if (match === null) throw new Error('Invalid date value');
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function epochDay(dateText: string): bigint {
  const { year, month, day } = dateParts(dateText);
  return epochDayFromParts(year, month, day);
}

function epochDayFromParts(year: number, month: number, day: number): bigint {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return BigInt(Math.floor(date.getTime() / 86_400_000));
}

function daysInMonth(year: number, month: number): number {
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

function requireIsoYear(value: string): number {
  const year = Number(value);
  if (year < 1 || year > 9999) throw new Error(`Invalid ISO 8601 year '${value}'`);
  return year;
}

function isoWeekOneMonday(year: number): bigint {
  const januaryFourth = epochDay(`${String(year).padStart(4, '0')}-01-04`);
  const weekday = weekdayMondayZero(januaryFourth);
  return januaryFourth - BigInt(weekday);
}

function weekdayMondayZero(day: bigint): number {
  const date = new Date(Number(day * 86_400_000n));
  return (date.getUTCDay() + 6) % 7;
}

function isoWeekFields(day: bigint): { readonly year: number; readonly week: number } {
  const weekday = weekdayMondayZero(day);
  const thursday = day + BigInt(3 - weekday);
  const year = new Date(Number(thursday * 86_400_000n)).getUTCFullYear();
  const januaryFourth = epochDayFromParts(year, 1, 4);
  const firstWeekMonday = januaryFourth - BigInt(weekdayMondayZero(januaryFourth));
  return { year, week: Number((day - firstWeekMonday) / 7n) + 1 };
}

function dateFromEpochDay(day: bigint): string {
  const millis = day * 86_400_000n;
  if (millis < -8_640_000_000_000_000n || millis > 8_640_000_000_000_000n) {
    throw new Error('ISO 8601 date is outside the supported calendar range');
  }
  const date = new Date(Number(millis));
  const year = date.getUTCFullYear();
  if (year < 1 || year > 9999) throw new Error('ISO 8601 date is outside the supported calendar range');
  return `${String(year).padStart(4, '0')}-${twoDigits(date.getUTCMonth() + 1)}-${twoDigits(date.getUTCDate())}`;
}

function floorDiv(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function normalizeIsoOffset(value: string): string {
  if (/^Z$/i.test(value)) return 'UTC';
  if (/^([+-])\d{2}$/.test(value)) return `${value}:00`;
  const compact = /^([+-]\d{2})(\d{2})$/.exec(value);
  return compact === null ? value : `${compact[1]}:${compact[2]}`;
}

export function timestampEpochMillis(value: TemporalValue): number {
  const utcText = value.value.replace(/Z$/, '').replace(' ', 'T') + 'Z';
  const epochMillis = Date.parse(utcText);
  if (!Number.isFinite(epochMillis)) throw new Error(`Invalid ${value.type} value`);
  return epochMillis;
}

function truncateClock(
  clock: string,
  precision: number,
  unit: 'millisecond' | 'second' | 'minute' | 'hour',
): string {
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(clock);
  if (match === null) throw new Error('Invalid time value');
  const hour = match[1]!;
  const minute = unit === 'hour' ? '00' : match[2]!;
  const second = unit === 'hour' || unit === 'minute' ? '00' : match[3]!;
  let result = `${hour}:${minute}:${second}`;
  if (precision === 0) return result;
  const retainedFractionDigits = unit === 'millisecond' ? Math.min(precision, 3) : 0;
  const truncated = (match[4] ?? '').slice(0, retainedFractionDigits).padEnd(retainedFractionDigits, '0');
  result += `.${truncated.padEnd(precision, '0')}`;
  return result;
}

function zeroClock(precision: number): string {
  return precision === 0 ? '00:00:00' : `00:00:00.${'0'.repeat(precision)}`;
}

function truncateDate(dateText: string, unit: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText);
  if (match === null) throw new Error('Invalid date value');
  let year = Number(match[1]);
  let month = Number(match[2]);
  let day = Number(match[3]);
  if (unit === 'week') {
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(0, 0, 0, 0);
    day -= (date.getUTCDay() + 6) % 7;
    date.setUTCDate(day);
    year = date.getUTCFullYear();
    month = date.getUTCMonth() + 1;
    day = date.getUTCDate();
  } else if (unit === 'quarter') {
    month = Math.floor((month - 1) / 3) * 3 + 1;
    day = 1;
  } else if (unit === 'month') {
    day = 1;
  } else {
    month = 1;
    day = 1;
  }
  return `${String(year).padStart(4, '0')}-${twoDigits(month)}-${twoDigits(day)}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
