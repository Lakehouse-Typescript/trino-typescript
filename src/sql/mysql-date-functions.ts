import type { TemporalValue, TrinoValue } from '../types.js';
import { isTemporalValue } from '../types.js';
import { roundedParts } from './joda-datetime-functions.js';
import { fromIso8601Date } from './temporal-functions.js';
import { temporalType, temporalTypeParameters, temporalValue } from './temporal.js';

const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longMonths = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const shortWeekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const longWeekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const unsupportedSpecifiers = new Set(['D', 'U', 'u', 'V', 'w', 'X']);

interface DateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly millisecond: number;
  readonly weekday: number;
  readonly dayOfYear: number;
  readonly week: number;
  readonly weekYear: number;
}

export function dateFormat(value: TrinoValue, format: string): string {
  if (!isTemporalValue(value)) throw new Error('date_format requires a TIMESTAMP value');
  const parameters = temporalTypeParameters(value.type)!;
  if (parameters.kind !== 'timestamp') {
    throw new Error('date_format requires a TIMESTAMP value');
  }
  const rounded = roundedParts(value);
  const parts: DateTimeParts = {
    year: rounded.year,
    month: rounded.month,
    day: rounded.day,
    hour: rounded.hour,
    minute: rounded.minute,
    second: rounded.second,
    millisecond: rounded.millisecond,
    weekday: (rounded.weekday + 1) % 7,
    dayOfYear: rounded.dayOfYear,
    week: rounded.week,
    weekYear: rounded.weekYear,
  };
  return formatPattern(format, parts);
}

export function dateParse(value: string, format: string): TemporalValue {
  const { expression, fields } = parsePattern(format);
  const match = expression.exec(value);
  if (match === null) throw new Error(`Value '${value}' does not match date format '${format}'`);
  const parsed: Record<string, string> = {};
  fields.forEach((field, index) => { parsed[field] = match[index + 1]!; });

  const year = parsed.year !== undefined ? Number(parsed.year)
    : parsed.twoDigitYear !== undefined ? twoDigitYear(Number(parsed.twoDigitYear)) : 1970;
  let date: string;
  if (parsed.dayOfYear !== undefined) {
    date = fromIso8601Date(`${String(year).padStart(4, '0')}-${String(Number(parsed.dayOfYear)).padStart(3, '0')}`).value;
  } else if (parsed.week !== undefined) {
    const weekYear = Number(parsed.weekYear ?? year);
    date = fromIso8601Date(`${String(weekYear).padStart(4, '0')}-W${String(Number(parsed.week)).padStart(2, '0')}-1`).value;
  } else {
    const month = parsed.monthName === undefined ? Number(parsed.month ?? 1) : monthNumber(parsed.monthName);
    const day = Number(parsed.day ?? 1);
    date = `${String(year).padStart(4, '0')}-${twoDigits(month)}-${twoDigits(day)}`;
  }

  let hour = Number(parsed.hour24 ?? parsed.hour12 ?? 0);
  if (parsed.hour12 !== undefined) {
    hour %= 12;
    if (parsed.meridian?.toUpperCase() === 'PM') hour += 12;
  }
  const minute = Number(parsed.minute ?? 0);
  const second = Number(parsed.second ?? 0);
  const millisecond = Number((parsed.fraction ?? '').slice(0, 3).padEnd(3, '0'));
  return temporalValue(
    `${date} ${twoDigits(hour)}:${twoDigits(minute)}:${twoDigits(second)}.${String(millisecond).padStart(3, '0')}`,
    temporalType('timestamp', 3),
  );
}

function formatPattern(format: string, value: DateTimeParts): string {
  let output = '';
  for (let index = 0; index < format.length; index++) {
    const character = format[index]!;
    if (character !== '%') {
      output += character;
      continue;
    }
    const specifier = format[++index];
    if (specifier === undefined) break;
    if (unsupportedSpecifiers.has(specifier)) throw new Error(`%${specifier} is not supported in date format string`);
    output += formatSpecifier(specifier, value);
  }
  return output;
}

function formatSpecifier(specifier: string, value: DateTimeParts): string {
  const hour12 = value.hour % 12 || 12;
  switch (specifier) {
    case 'a': return shortWeekdays[value.weekday]!;
    case 'b': return shortMonths[value.month - 1]!;
    case 'c': return String(value.month);
    case 'd': return twoDigits(value.day);
    case 'e': return String(value.day);
    case 'f': return String(value.millisecond * 1000).padStart(6, '0');
    case 'H': return twoDigits(value.hour);
    case 'h':
    case 'I': return twoDigits(hour12);
    case 'i': return twoDigits(value.minute);
    case 'j': return String(value.dayOfYear).padStart(3, '0');
    case 'k': return String(value.hour);
    case 'l': return String(hour12);
    case 'M': return longMonths[value.month - 1]!;
    case 'm': return twoDigits(value.month);
    case 'p': return value.hour < 12 ? 'AM' : 'PM';
    case 'r': return `${twoDigits(hour12)}:${twoDigits(value.minute)}:${twoDigits(value.second)} ${value.hour < 12 ? 'AM' : 'PM'}`;
    case 'S':
    case 's': return twoDigits(value.second);
    case 'T': return `${twoDigits(value.hour)}:${twoDigits(value.minute)}:${twoDigits(value.second)}`;
    case 'v': return twoDigits(value.week);
    case 'x': return String(value.weekYear).padStart(4, '0');
    case 'W': return longWeekdays[value.weekday]!;
    case 'Y': return String(value.year).padStart(4, '0');
    case 'y': return String(value.year % 100).padStart(2, '0');
    case '%': return '%';
    default: return specifier;
  }
}

function parsePattern(format: string): { readonly expression: RegExp; readonly fields: readonly string[] } {
  const source: string[] = [];
  const fields: string[] = [];
  const capture = (field: string, pattern: string): void => {
    source.push(`(${pattern})`);
    fields.push(field);
  };
  const literal = (value: string): void => {
    source.push(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  };

  for (let index = 0; index < format.length; index++) {
    const character = format[index]!;
    if (character !== '%') {
      literal(character);
      continue;
    }
    const specifier = format[++index];
    if (specifier === undefined) break;
    if (unsupportedSpecifiers.has(specifier)) throw new Error(`%${specifier} is not supported in date format string`);
    switch (specifier) {
      case 'a': capture('weekdayName', alternatives(shortWeekdays)); break;
      case 'b': capture('monthName', alternatives(shortMonths)); break;
      case 'c': capture('month', '\\d{1,2}'); break;
      case 'd':
      case 'e': capture('day', '\\d{1,2}'); break;
      case 'f': capture('fraction', '\\d{1,9}'); break;
      case 'H':
      case 'k': capture('hour24', '\\d{1,2}'); break;
      case 'h':
      case 'I':
      case 'l': capture('hour12', '\\d{1,2}'); break;
      case 'i': capture('minute', '\\d{1,2}'); break;
      case 'j': capture('dayOfYear', '\\d{1,3}'); break;
      case 'M': capture('monthName', alternatives(longMonths)); break;
      case 'm': capture('month', '\\d{1,2}'); break;
      case 'p': capture('meridian', 'AM|PM'); break;
      case 'r':
        capture('hour12', '\\d{1,2}'); literal(':');
        capture('minute', '\\d{2}'); literal(':');
        capture('second', '\\d{2}'); source.push('\\s+');
        capture('meridian', 'AM|PM');
        break;
      case 'S':
      case 's': capture('second', '\\d{1,2}'); break;
      case 'T':
        capture('hour24', '\\d{1,2}'); literal(':');
        capture('minute', '\\d{2}'); literal(':');
        capture('second', '\\d{2}');
        break;
      case 'v': capture('week', '\\d{1,2}'); break;
      case 'x': capture('weekYear', '\\d{4}'); break;
      case 'W': capture('weekdayName', alternatives(longWeekdays)); break;
      case 'Y': capture('year', '\\d{4}'); break;
      case 'y': capture('twoDigitYear', '\\d{2}'); break;
      case '%': literal('%'); break;
      default: literal(specifier); break;
    }
  }
  return { expression: new RegExp(`^${source.join('')}$`, 'i'), fields };
}

function alternatives(values: readonly string[]): string {
  return values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
}

function monthNumber(value: string): number {
  const normalized = value.toLowerCase();
  const index = [...longMonths, ...shortMonths].findIndex((month) => month.toLowerCase() === normalized);
  if (index < 0) throw new Error(`Invalid month name '${value}'`);
  return index < 12 ? index + 1 : index - 11;
}

function twoDigitYear(value: number): number {
  return value >= 70 ? value + 1900 : value + 2000;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
