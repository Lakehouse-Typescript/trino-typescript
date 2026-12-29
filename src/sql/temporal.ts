import type { TemporalTrinoType, TemporalValue, TrinoType } from '../types.js';
import { isTemporalValue } from '../types.js';
import { trinoZoneKeys } from './trino-zone-keys.js';

export type TemporalKind = 'date' | 'time' | 'timestamp';

export interface TemporalTypeParameters {
  readonly kind: TemporalKind;
  readonly precision: number;
  readonly withTimeZone: boolean;
}

const maximumPrecision = 12;
const timeZoneFormatters = new Map<string, Intl.DateTimeFormat>();

interface CanonicalTemporalValue {
  readonly value: string;
  readonly timeZone?: string;
}

export function temporalType(
  kind: TemporalKind,
  precision = 3,
  withTimeZone = false,
): TemporalTrinoType {
  if (kind === 'date') {
    if (withTimeZone) throw new RangeError('DATE cannot have a time zone');
    return 'date';
  }
  if (!Number.isSafeInteger(precision) || precision < 0 || precision > maximumPrecision) {
    throw new RangeError(`Temporal precision must be between 0 and ${maximumPrecision}`);
  }
  return `${kind}(${precision})${withTimeZone ? ' with time zone' : ''}` as TemporalTrinoType;
}

export function temporalTypeParameters(type: TrinoType): TemporalTypeParameters | undefined {
  if (type === 'date') return { kind: 'date', precision: 0, withTimeZone: false };
  const match = /^(time|timestamp)\((\d+)\)( with time zone)?$/i.exec(type);
  if (match === null) return undefined;
  const precision = Number(match[2]);
  if (!Number.isSafeInteger(precision) || precision < 0 || precision > maximumPrecision) return undefined;
  return {
    kind: match[1]!.toLowerCase() as 'time' | 'timestamp',
    precision,
    withTimeZone: match[3] !== undefined,
  };
}

export function isTemporalType(type: TrinoType): type is TemporalTrinoType {
  return temporalTypeParameters(type) !== undefined;
}

export function temporalLiteral(
  value: string,
  kind: TemporalKind,
  withTimeZone = false,
): TemporalValue {
  if (kind === 'date') return temporalValue(value, 'date');
  if (kind === 'time') {
    const time = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?\s*([+-]\d{2}:\d{2})?$/u.exec(value);
    if (time === null) throw new Error('Invalid TIME literal');
    const normalized = String(Number(time[1])).padStart(2, '0') + ':'
      + String(Number(time[2])).padStart(2, '0') + ':' + String(Number(time[3] ?? 0)).padStart(2, '0')
      + (time[4] === undefined ? '' : '.' + time[4]) + (time[5] === undefined ? '' : ' ' + time[5]);
    const precision = time[4]?.length ?? 0;
    return temporalValue(normalized, temporalType('time', precision, withTimeZone || time[5] !== undefined));
  }
  const match = /:\d{2}(?:\.(\d+))?(?:(?:\s*(?:Z|[+-]\d{2}:\d{2}|(?:UTC|GMT|UT)(?:[+-]\d{1,2}(?::?\d{2})?)?))|(?:\s+[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*))?$/i.exec(value.trim());
  const precision = match?.[1]?.length ?? 0;
  if (precision > maximumPrecision) {
    throw new Error(`Temporal literal precision cannot exceed ${maximumPrecision}`);
  }
  const hasTimeZone = /(?:Z|[+-]\d{2}:\d{2}|(?:UTC|GMT|UT)(?:[+-]\d{1,2}(?::?\d{2})?)?|[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*)$/i.test(value.trim());
  const type = temporalType(kind, precision, withTimeZone || hasTimeZone);
  if (!hasTimeZone) return temporalValue(value, type);
  const canonical = canonicalTimestamp(value.trim(), temporalTypeParameters(type)!, true);
  return { kind: 'temporal', type, value: canonical.value, timeZone: canonical.timeZone! };
}

export function temporalValue(value: string | TemporalValue, type: TemporalTrinoType): TemporalValue {
  const parameters = temporalTypeParameters(type);
  if (parameters === undefined) throw new Error(`Unsupported temporal type ${type}`);
  let source = isTemporalValue(value) ? value.value.trim() : value.trim();
  if (isTemporalValue(value)) {
    const sourceParameters = temporalTypeParameters(value.type)!;
    if (sourceParameters.kind === 'date' && parameters.kind === 'timestamp' && !parameters.withTimeZone) {
      source += ' 00:00:00';
    } else if (sourceParameters.kind !== parameters.kind) {
      throw new Error(`Cannot cast ${value.type} to ${type}`);
    }
    if (sourceParameters.withTimeZone && parameters.withTimeZone) {
      source = formatTemporalValue(value);
    } else if (!sourceParameters.withTimeZone && parameters.withTimeZone) {
      source += parameters.kind === 'time' ? 'Z' : ' UTC';
    } else if (sourceParameters.withTimeZone && !parameters.withTimeZone) {
      source = source.replace(/Z$/, '');
    }
  }
  const canonical = canonicalTemporal(source, parameters);
  const inheritedTimeZone = isTemporalValue(value) ? value.timeZone : undefined;
  if (parameters.withTimeZone) {
    const timeZone = inheritedTimeZone === undefined
      ? canonical.timeZone
      : normalizeTimeZone(inheritedTimeZone);
    if (timeZone === undefined) throw new Error(`Invalid ${type.toUpperCase()} value '${source}'`);
    if (parameters.kind === 'time' && fixedOffsetMinutes(timeZone) === undefined) {
      throw new Error('TIME WITH TIME ZONE supports fixed-offset zones');
    }
    return { kind: 'temporal', type, value: canonical.value, timeZone };
  }
  return { kind: 'temporal', type, value: canonical.value };
}

export function temporalTypeForIceberg(type: string): TemporalTrinoType | undefined {
  switch (type) {
    case 'date': return 'date';
    case 'time': return 'time(6)';
    case 'timestamp': return 'timestamp(6)';
    case 'timestamptz': return 'timestamp(6) with time zone';
    case 'timestamp_ns': return 'timestamp(9)';
    case 'timestamptz_ns': return 'timestamp(9) with time zone';
    default: return undefined;
  }
}

export function commonTemporalType(types: readonly TrinoType[]): TemporalTrinoType | undefined {
  const parameters = types.map(temporalTypeParameters);
  if (parameters.some((value) => value === undefined)) return undefined;
  const first = parameters.find((value) => value?.kind !== 'date');
  if (first === undefined) return parameters.length === 0 ? undefined : 'date';
  const acceptsDate = first.kind === 'timestamp' && !first.withTimeZone;
  if (parameters.some((value) => !(acceptsDate && value?.kind === 'date')
    && (value?.kind !== first.kind || value.withTimeZone !== first.withTimeZone))) {
    return undefined;
  }
  return temporalType(
    first.kind,
    Math.max(...parameters.map((value) => value!.precision)),
    first.withTimeZone,
  );
}

export function temporalComparisonKey(value: TemporalValue): string {
  const parameters = temporalTypeParameters(value.type)!;
  // DATE compares and hashes as local midnight, including in joins and nested values.
  if (parameters.kind === 'date') return `timestamp:${value.value} 00:00:00.${'0'.repeat(maximumPrecision)}`;
  const match = parameters.kind === 'time'
    ? /^(\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z)?$/.exec(value.value)
    : /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z)?$/.exec(value.value);
  if (match === null) return `${parameters.kind}:${value.value}`;
  const category = `${parameters.kind}${parameters.withTimeZone ? ' with time zone' : ''}`;
  return `${category}:${match[1]}.${(match[2] ?? '').padEnd(maximumPrecision, '0')}`;
}

export function temporalLocalValue(value: TemporalValue): string {
  const parameters = temporalTypeParameters(value.type)!;
  if (!parameters.withTimeZone) return value.value;
  const timeZone = value.timeZone ?? 'UTC';
  const match = parameters.kind === 'time'
    ? /^(\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/.exec(value.value)
    : /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/.exec(value.value);
  if (match === null) throw new Error(`Invalid ${value.type} value`);
  if (parameters.kind === 'time') {
    const fixedOffset = fixedOffsetMinutes(timeZone);
    if (fixedOffset === undefined) throw new Error('TIME WITH TIME ZONE supports fixed-offset zones');
    const [hour, minute, second] = match[1]!.split(':').map(Number);
    const shifted = new Date(Date.UTC(1970, 0, 1, hour!, minute!, second!) + fixedOffset * 60_000);
    return `${twoDigits(shifted.getUTCHours())}:${twoDigits(shifted.getUTCMinutes())}:${twoDigits(shifted.getUTCSeconds())}${formatFraction(match[2] ?? '', parameters.precision)}`;
  }
  const instantMatch = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/.exec(value.value);
  if (instantMatch === null) throw new Error(`Invalid ${value.type} value`);
  const instant = utcDate(Number(instantMatch[1]), Number(instantMatch[2]), Number(instantMatch[3]),
    Number(instantMatch[4]), Number(instantMatch[5]), Number(instantMatch[6]));
  const local = fixedOffsetMinutes(timeZone) === undefined
    ? zonedDateTimeParts(instant, timeZone)
    : dateTimeParts(new Date(instant.getTime() + fixedOffsetMinutes(timeZone)! * 60_000));
  return `${formatYear(local.year)}-${twoDigits(local.month)}-${twoDigits(local.day)} `
    + `${twoDigits(local.hour)}:${twoDigits(local.minute)}:${twoDigits(local.second)}`
    + formatFraction(instantMatch[7] ?? '', parameters.precision);
}

export function formatTemporalValue(value: TemporalValue): string {
  const parameters = temporalTypeParameters(value.type)!;
  if (!parameters.withTimeZone) return value.value;
  const timeZone = normalizeTimeZone(value.timeZone ?? 'UTC');
  const suffix = timeZone;
  return `${temporalLocalValue({ ...value, timeZone })} ${suffix}`;
}

export function temporalAtTimeZone(value: TemporalValue, zone: string): TemporalValue {
  const parameters = temporalTypeParameters(value.type)!;
  if (!parameters.withTimeZone) throw new Error('at_timezone requires a value with time zone');
  const timeZone = normalizeTimeZone(zone);
  if (parameters.kind === 'time' && fixedOffsetMinutes(timeZone) === undefined) {
    throw new Error('at_timezone requires a fixed-offset zone for TIME WITH TIME ZONE');
  }
  return { ...value, timeZone };
}

export function temporalWithTimeZone(value: TemporalValue, zone: string): TemporalValue {
  const parameters = temporalTypeParameters(value.type)!;
  if (parameters.kind !== 'timestamp' || parameters.withTimeZone) {
    throw new Error('with_timezone requires a TIMESTAMP without time zone');
  }
  const timeZone = normalizeTimeZone(zone);
  return temporalValue(`${value.value} ${timeZone}`, temporalType('timestamp', parameters.precision, true));
}

export function temporalTimeZone(value: TemporalValue): string {
  const parameters = temporalTypeParameters(value.type)!;
  if (!parameters.withTimeZone) throw new Error('timezone requires a value with time zone');
  return value.timeZone ?? 'UTC';
}

export function temporalTimeZoneOffset(timeZone: string, epochMillis: number): string {
  const normalized = normalizeTimeZone(timeZone);
  const minutes = fixedOffsetMinutes(normalized)
    ?? timeZoneOffsetMinutes(new Date(epochMillis), normalized);
  const absoluteMinutes = Math.abs(minutes);
  return `${minutes < 0 ? '-' : '+'}${twoDigits(Math.floor(absoluteMinutes / 60))}:${twoDigits(absoluteMinutes % 60)}`;
}

export function temporalEpochMilliseconds(value: TemporalValue, defaultTimeZone = 'UTC'): number {
  const parameters = temporalTypeParameters(value.type);
  if (parameters === undefined || parameters.kind === 'time') {
    throw new Error('Expected a DATE or TIMESTAMP for time travel');
  }
  const match = parameters.kind === 'date'
    ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.value)
    : /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z)?$/.exec(value.value);
  if (match === null) throw new Error(`Invalid ${parameters.kind.toUpperCase()} value for time travel`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = parameters.kind === 'date' ? 0 : Number(match[4]);
  const minute = parameters.kind === 'date' ? 0 : Number(match[5]);
  const second = parameters.kind === 'date' ? 0 : Number(match[6]);
  const fraction = parameters.kind === 'date' ? '' : match[7] ?? '';
  const zonedMarker = parameters.kind === 'date' ? undefined : match[8];
  if (parameters.withTimeZone !== (zonedMarker === 'Z')) {
    throw new Error(`Invalid ${value.type.toUpperCase()} value for time travel`);
  }
  const instant = parameters.withTimeZone
    ? utcDate(year, month, day, hour, minute, second)
    : resolveLocalTimestamp(year, month, day, hour, minute, second, defaultTimeZone);
  const milliseconds = Number(fraction.padEnd(3, '0').slice(0, 3));
  return instant.getTime() + milliseconds;
}

function canonicalTemporal(value: string, parameters: TemporalTypeParameters): CanonicalTemporalValue {
  if (parameters.kind === 'date') return { value: canonicalDate(value) };
  if (parameters.kind === 'time') return canonicalTime(value, parameters);
  return canonicalTimestamp(value, parameters);
}

function canonicalDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) throw new Error(`Invalid DATE value '${value}'`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  validateCalendarDate(year, month, day, value);
  return value;
}

function canonicalTime(value: string, parameters: TemporalTypeParameters): CanonicalTemporalValue {
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:\s*(Z|[+-]\d{2}:\d{2}|UTC|GMT|UT))?$/i.exec(value);
  if (match === null) throw new Error(`Invalid ${parameters.withTimeZone ? 'TIME WITH TIME ZONE' : 'TIME'} value '${value}'`);
  if (parameters.withTimeZone !== (match[5] !== undefined)) {
    throw new Error(`Invalid ${parameters.withTimeZone ? 'TIME WITH TIME ZONE' : 'TIME'} value '${value}'`);
  }
  const timeZone = match[5] === undefined ? undefined : normalizeTimeZone(match[5]);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3]);
  validateClockTime(hour, minute, second, value);
  const rounded = roundFraction(match[4] ?? '', parameters.precision);
  let time = utcDate(1970, 1, 1, hour, minute, second);
  if (rounded.carry) time = new Date(time.getTime() + 1000);
  if (parameters.withTimeZone) {
    time = applyOffset(time, timeZone!);
    const utcDay = utcDate(1970, 1, 1, 0, 0, 0).getTime();
    const dayMillis = 86_400_000;
    const timeOfDay = ((time.getTime() - utcDay) % dayMillis + dayMillis) % dayMillis;
    time = new Date(utcDay + timeOfDay);
  }
  const clock = `${twoDigits(time.getUTCHours())}:${twoDigits(time.getUTCMinutes())}:${twoDigits(time.getUTCSeconds())}`;
  return {
    value: `${clock}${formatFraction(rounded.fraction, parameters.precision)}${parameters.withTimeZone ? 'Z' : ''}`,
    ...(timeZone === undefined ? {} : { timeZone }),
  };
}

function canonicalTimestamp(value: string, parameters: TemporalTypeParameters, literal = false): CanonicalTemporalValue {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:(?:\s*(Z|[+-]\d{2}:\d{2}|(?:UTC|GMT|UT)(?:[+-]\d{1,2}(?::?\d{2})?)?))|(?:\s+([A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*)))?$/i.exec(value);
  if (match === null) {
    throw new Error(`Invalid ${parameters.withTimeZone ? 'TIMESTAMP WITH TIME ZONE' : 'TIMESTAMP'} value '${value}'`);
  }
  const zoneText = match[8] ?? match[9];
  if (parameters.withTimeZone !== (zoneText !== undefined)) {
    throw new Error(`Invalid ${parameters.withTimeZone ? 'TIMESTAMP WITH TIME ZONE' : 'TIMESTAMP'} value '${value}'`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  validateCalendarDate(year, month, day, value);
  validateClockTime(hour, minute, second, value);
  const rounded = roundFraction(match[7] ?? '', parameters.precision);
  let instant = utcDate(year, month, day, hour, minute, second);
  const timeZone = zoneText === undefined ? undefined : normalizeTimeZone(zoneText);
  if (timeZone !== undefined) {
    const offset = fixedOffsetMinutes(timeZone);
    instant = offset === undefined
      ? resolveLocalTimestamp(year, month, day, hour, minute, second, timeZone, literal)
      : new Date(instant.getTime() - offset * 60_000);
  }
  if (rounded.carry) instant = new Date(instant.getTime() + 1000);
  const timestamp = `${formatYear(instant.getUTCFullYear())}-${twoDigits(instant.getUTCMonth() + 1)}-${twoDigits(instant.getUTCDate())} `
    + `${twoDigits(instant.getUTCHours())}:${twoDigits(instant.getUTCMinutes())}:${twoDigits(instant.getUTCSeconds())}`;
  return {
    value: `${timestamp}${formatFraction(rounded.fraction, parameters.precision)}${parameters.withTimeZone ? 'Z' : ''}`,
    ...(timeZone === undefined ? {} : { timeZone }),
  };
}

function validateCalendarDate(year: number, month: number, day: number, source: string): void {
  if (year < 1 || year > 9999 || month < 1 || month > 12) throw new Error(`Invalid date value '${source}'`);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > days[month - 1]!) throw new Error(`Invalid date value '${source}'`);
}

function validateClockTime(hour: number, minute: number, second: number, source: string): void {
  if (hour > 23 || minute > 59 || second > 59) throw new Error(`Invalid time value '${source}'`);
}

function roundFraction(fraction: string, precision: number): { readonly fraction: string; readonly carry: boolean } {
  if (fraction.length > maximumPrecision) throw new Error(`Temporal literal precision cannot exceed ${maximumPrecision}`);
  if (fraction.length <= precision) return { fraction: fraction.padEnd(precision, '0'), carry: false };
  const scale = 10n ** BigInt(precision);
  let rounded = BigInt(fraction.slice(0, precision) || '0');
  if (fraction[precision]! >= '5') rounded++;
  if (rounded >= scale) return { fraction: '0'.repeat(precision), carry: true };
  return { fraction: rounded.toString().padStart(precision, '0'), carry: false };
}

function formatFraction(fraction: string, precision: number): string {
  return precision === 0 ? '' : `.${fraction.padStart(precision, '0')}`;
}

function utcDate(year: number, month: number, day: number, hour: number, minute: number, second: number): Date {
  const value = new Date(0);
  value.setUTCFullYear(year, month - 1, day);
  value.setUTCHours(hour, minute, second, 0);
  return value;
}

function applyOffset(value: Date, offset: string): Date {
  const minutes = fixedOffsetMinutes(offset);
  if (minutes === undefined) throw new Error(`Invalid time zone offset '${offset}'`);
  return new Date(value.getTime() - minutes * 60_000);
}

interface DateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function normalizeTimeZone(value: string): string {
  const zone = value.trim();
  if (/^(?:Z|UTC|GMT|UT)$/i.test(zone)) return 'UTC';
  const aliasOffset = /^(?:UTC|GMT|UT)([+-]\d{1,2}(?::?\d{2})?)$/i.exec(zone);
  const candidate = aliasOffset === null ? zone : aliasOffset[1]!;
  if (/^[+-]/.test(candidate)) return normalizeFixedOffset(candidate);
  if (Object.hasOwn(trinoZoneKeys, candidate)) return candidate;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return formatter.resolvedOptions().timeZone;
  } catch {
    throw new Error(`Invalid time zone '${value}'`);
  }
}

function normalizeFixedOffset(value: string): string {
  const match = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(value);
  if (match === null) throw new Error(`Invalid time zone offset '${value}'`);
  const hour = Number(match[2]);
  const minute = Number(match[3] ?? '0');
  if (hour > 14 || minute > 59 || (hour === 14 && minute !== 0)) {
    throw new Error(`Invalid time zone offset '${value}'`);
  }
  return `${match[1]}${twoDigits(hour)}:${twoDigits(minute)}`;
}

function fixedOffsetMinutes(value: string): number | undefined {
  if (value === 'UTC') return 0;
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(value);
  if (match === null) return undefined;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (hour > 14 || minute > 59 || (hour === 14 && minute !== 0)) {
    throw new Error(`Invalid time zone offset '${value}'`);
  }
  return (match[1] === '+' ? 1 : -1) * (hour * 60 + minute);
}

function dateTimeParts(date: Date): DateTimeParts {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

function zonedDateTimeParts(date: Date, timeZone: string): DateTimeParts {
  let formatter = timeZoneFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    timeZoneFormatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function resolveLocalTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
  rejectGap = false,
): Date {
  const wallTime = utcDate(year, month, day, hour, minute, second);
  const wallMillis = wallTime.getTime();
  const offsets = new Set<number>();
  for (let delta = -48; delta <= 48; delta += 6) {
    offsets.add(timeZoneOffsetMinutes(new Date(wallMillis + delta * 3_600_000), timeZone));
  }
  const exact: Date[] = [];
  const later: { readonly instant: Date; readonly shift: number }[] = [];
  for (const offset of offsets) {
    const instant = new Date(wallMillis - offset * 60_000);
    const local = zonedDateTimeParts(instant, timeZone);
    const localMillis = utcDate(local.year, local.month, local.day, local.hour, local.minute, local.second).getTime();
    if (localMillis === wallMillis) exact.push(instant);
    else if (localMillis > wallMillis) later.push({ instant, shift: localMillis - wallMillis });
  }
  if (exact.length > 0) return new Date(Math.min(...exact.map((candidate) => candidate.getTime())));
  if (rejectGap) throw new Error(`Invalid TIMESTAMP literal: local time does not exist in ${timeZone}`);
  later.sort((left, right) => left.shift - right.shift || left.instant.getTime() - right.instant.getTime());
  if (later[0] !== undefined) return later[0].instant;
  throw new Error(`Cannot resolve local timestamp in time zone '${timeZone}'`);
}

function timeZoneOffsetMinutes(date: Date, timeZone: string): number {
  const local = zonedDateTimeParts(date, timeZone);
  const localAsUtc = utcDate(local.year, local.month, local.day, local.hour, local.minute, local.second).getTime();
  return Math.round((localAsUtc - date.getTime()) / 60_000);
}

function formatYear(year: number): string {
  if (year < 1 || year > 9999) throw new Error('Timestamp is outside the supported calendar range');
  return String(year).padStart(4, '0');
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
