import type { TemporalValue, TrinoValue } from '../types.js';
import { isTemporalValue } from '../types.js';
import { extractCalendarDateField, fromIso8601Date } from './temporal-functions.js';
import {
  temporalAtTimeZone,
  temporalLocalValue,
  temporalTimeZoneOffset,
  temporalType,
  temporalTypeParameters,
  temporalValue,
} from './temporal.js';

const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longMonths = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const shortWeekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const longWeekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const supportedPatternFields = new Set('GCYxwWeEcydDMHkKhmsSaZz'.split(''));

interface PatternToken {
  readonly kind: 'field' | 'literal';
  readonly text: string;
  readonly count?: number;
}

export interface DateTimeParts {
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
  readonly weekOfMonth: number;
  readonly epochMillis: number;
  readonly timeZone?: string;
  readonly offset?: string;
}

export function formatDateTime(value: TrinoValue, pattern: string): string {
  if (!isTemporalValue(value)) throw new Error('format_datetime requires a TIMESTAMP value');
  const parameters = temporalTypeParameters(value.type)!;
  if (parameters.kind !== 'timestamp') throw new Error('format_datetime requires a TIMESTAMP value');
  const tokens = tokenizePattern(pattern);
  if (!parameters.withTimeZone && tokens.some((token) => token.kind === 'field' && ['z', 'Z'].includes(token.text))) {
    throw new Error("format_datetime for TIMESTAMP type, cannot use 'Z' nor 'z' in format, as this type does not contain TZ information");
  }
  return formatTokens(tokens, roundedParts(value));
}

export function parseDateTime(value: string, pattern: string, sessionTimeZone: string, pivotYear: number): TemporalValue {
  const tokens = tokenizePattern(pattern);
  const { expression, fields } = parseTokens(tokens);
  const match = expression.exec(value);
  if (match === null) throw new Error(`Value '${value}' does not match datetime format '${pattern}'`);

  const parsed: Record<string, string> = {};
  fields.forEach((field, index) => { parsed[field] = match[index + 1]!; });
  const parsedYear = parsed.year === undefined
    ? parsed.twoDigitYear === undefined ? undefined : resolveTwoDigitYear(Number(parsed.twoDigitYear), pivotYear)
    : Number(parsed.year);
  const year = parsedYear === undefined
    ? parsed.century === undefined ? undefined : (Number(parsed.century) - 1) * 100 + 1
    : parsed.century === undefined ? parsedYear : (Number(parsed.century) - 1) * 100 + parsedYear % 100;
  if (parsed.era !== undefined && !/^AD$/i.test(parsed.era)) throw new Error('Datetime values before year 1 are not supported');
  const weekYear = parsed.weekYear === undefined
    ? parsed.twoDigitWeekYear === undefined ? undefined : resolveTwoDigitYear(Number(parsed.twoDigitWeekYear), pivotYear)
    : Number(parsed.weekYear);
  const hasMonthOrDay = parsed.month !== undefined || parsed.monthName !== undefined || parsed.day !== undefined;
  const calendarYear = year ?? (hasMonthOrDay ? 2000 : 1970);
  const date = parsed.dayOfYear !== undefined
    ? fromIso8601Date(`${yearText(calendarYear)}-${String(Number(parsed.dayOfYear)).padStart(3, '0')}`).value
    : parsed.week !== undefined || weekYear !== undefined
      ? fromIso8601Date(
        `${yearText(weekYear ?? calendarYear)}-W${String(Number(parsed.week ?? 1)).padStart(2, '0')}-${String(Number(parsed.weekday ?? 1))}`,
      ).value
      : calendarDate(calendarYear, parsed);

  let hour = Number(parsed.hour24 ?? parsed.clockHour24 ?? parsed.hour12 ?? parsed.hourHalfday ?? 0);
  if (parsed.hour12 !== undefined) {
    hour %= 12;
    if (parsed.meridian?.toUpperCase() === 'PM') hour += 12;
  } else if (parsed.hourHalfday !== undefined && parsed.meridian?.toUpperCase() === 'PM') {
    hour += 12;
  }
  if (parsed.clockHour24 !== undefined && hour === 24) hour = 0;
  const minute = Number(parsed.minute ?? 0);
  const second = Number(parsed.second ?? 0);
  const fractionText = parsed.fraction ?? '';
  const fractionMillis = fractionText.padEnd(3, '0').slice(0, 3);
  const explicitOffset = parsed.offset ?? parsed.offsetColon;
  const zone = parsed.timeZone === undefined
    ? explicitOffset === undefined ? sessionTimeZone : normalizePatternOffset(explicitOffset)
    : parsed.timeZone;

  return temporalValue(
    `${date} ${twoDigits(hour)}:${twoDigits(minute)}:${twoDigits(second)}.${fractionMillis} ${zone}`,
    temporalType('timestamp', 3, true),
  );
}

export function roundedParts(value: TemporalValue): DateTimeParts {
  const parameters = temporalTypeParameters(value.type)!;
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/.exec(value.value);
  if (match === null) throw new Error(`Invalid ${value.type} value`);
  const epochSecondMillis = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
  const fraction = match[5] ?? '';
  const millis = Number(fraction.slice(0, 3).padEnd(3, '0'))
    + (fraction[3] !== undefined && fraction[3] >= '5' ? 1 : 0);
  const instantMillis = epochSecondMillis + millis;
  const instant = new Date(instantMillis);
  if (!Number.isFinite(instant.getTime())) throw new Error(`Invalid ${value.type} value`);
  const year = instant.getUTCFullYear();
  if (year < 1 || year > 9999) throw new Error(`${value.type} value is outside the supported calendar range`);

  let roundedValue = temporalValue(`${instant.toISOString().slice(0, 23).replace('T', ' ')} UTC`, temporalType('timestamp', 3, true));
  if (parameters.withTimeZone) roundedValue = temporalAtTimeZone(roundedValue, value.timeZone ?? 'UTC');
  const localText = temporalLocalValue(parameters.withTimeZone ? roundedValue : temporalValue(
    instant.toISOString().slice(0, 23).replace('T', ' '),
    temporalType('timestamp', 3),
  ));
  const local = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(localText);
  if (local === null) throw new Error(`Invalid ${value.type} value`);
  const dateText = `${local[1]}-${local[2]}-${local[3]}`;
  const weekday = extractCalendarDateField('day_of_week', dateText) - 1;
  const month = Number(local[2]);
  const day = Number(local[3]);
  const yearOfMonthStart = `${local[1]}-${local[2]}-01`;
  const dayOfWeekOfMonthStart = extractCalendarDateField('day_of_week', yearOfMonthStart) - 1;
  const timeZone = parameters.withTimeZone ? value.timeZone ?? 'UTC' : undefined;
  const offset = timeZone === undefined ? undefined : temporalTimeZoneOffset(timeZone, instantMillis);
  const fields = {
    year: Number(local[1]),
    month,
    day,
    hour: Number(local[4]),
    minute: Number(local[5]),
    second: Number(local[6]),
    millisecond: Number((local[7] ?? '').padEnd(3, '0').slice(0, 3)),
    weekday,
    dayOfYear: extractCalendarDateField('day_of_year', dateText),
    week: extractCalendarDateField('week', dateText),
    weekYear: extractCalendarDateField('year_of_week', dateText),
    weekOfMonth: Math.floor((day + dayOfWeekOfMonthStart - 1) / 7) + 1,
    epochMillis: instantMillis,
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(offset === undefined ? {} : { offset }),
  };
  return fields;
}

function formatTokens(tokens: readonly PatternToken[], value: DateTimeParts): string {
  return tokens.map((token) => token.kind === 'literal' ? token.text : formatField(token, value)).join('');
}

function formatField(token: PatternToken, value: DateTimeParts): string {
  const count = token.count!;
  const hour12 = value.hour % 12 || 12;
  switch (token.text) {
    case 'G': return 'AD';
    case 'C': return String(Math.floor((value.year - 1) / 100) + 1).padStart(count, '0');
    case 'Y':
    case 'y': return formatYear(value.year, count);
    case 'x': return formatYear(value.weekYear, count);
    case 'w': return String(value.week).padStart(count, '0');
    case 'W': return String(value.weekOfMonth).padStart(count, '0');
    case 'e':
    case 'c': return String(value.weekday + 1).padStart(count, '0');
    case 'E': return count >= 4 ? longWeekdays[value.weekday]! : shortWeekdays[value.weekday]!;
    case 'M':
      if (count >= 4) return longMonths[value.month - 1]!;
      if (count === 3) return shortMonths[value.month - 1]!;
      return String(value.month).padStart(count, '0');
    case 'd': return String(value.day).padStart(count, '0');
    case 'D': return String(value.dayOfYear).padStart(count, '0');
    case 'H': return String(value.hour).padStart(count, '0');
    case 'k': return String(value.hour === 0 ? 24 : value.hour).padStart(count, '0');
    case 'K': return String(value.hour % 12).padStart(count, '0');
    case 'h': return String(hour12).padStart(count, '0');
    case 'm': return String(value.minute).padStart(count, '0');
    case 's': return String(value.second).padStart(count, '0');
    case 'S': return String(value.millisecond).padStart(3, '0').slice(0, count).padEnd(count, '0');
    case 'a': return value.hour < 12 ? 'AM' : 'PM';
    case 'z': return formatTimeZoneName(value.timeZone ?? 'UTC', value.offset, count, value);
    case 'Z': return formatTimeZone(token, value);
    default: throw new Error(`Unsupported Joda time pattern field '${token.text}'`);
  }
}

function formatYear(year: number, count: number): string {
  return count === 2 ? String(year % 100).padStart(2, '0') : String(year).padStart(count, '0');
}

function formatTimeZone(token: PatternToken, value: DateTimeParts): string {
  const zone = value.timeZone ?? 'UTC';
  if (token.count! >= 3) return zone;
  const offset = value.offset ?? '+00:00';
  return token.count === 1 ? offset.replace(':', '') : offset;
}

function formatTimeZoneName(zone: string, offset: string | undefined, count: number, value: DateTimeParts): string {
  if (/^[+-]/.test(zone)) return `GMT${offset ?? zone}`;
  try {
    const name = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: count >= 4 ? 'long' : 'short',
    }).formatToParts(new Date(value.epochMillis))
      .find((part) => part.type === 'timeZoneName')?.value;
    if (name !== undefined) return name;
  } catch {
    // Fall back to the identifier when the runtime has no display name.
  }
  return zone;
}

function tokenizePattern(pattern: string): PatternToken[] {
  const tokens: PatternToken[] = [];
  for (let index = 0; index < pattern.length;) {
    const character = pattern[index]!;
    if (character === "'") {
      if (pattern[index + 1] === "'") {
        tokens.push({ kind: 'literal', text: "'" });
        index += 2;
        continue;
      }
      index++;
      let literal = '';
      let closed = false;
      while (index < pattern.length) {
        const quoted = pattern[index]!;
        if (quoted === "'") {
          if (pattern[index + 1] === "'") {
            literal += "'";
            index += 2;
            continue;
          }
          index++;
          closed = true;
          break;
        }
        literal += quoted;
        index++;
      }
      if (!closed) throw new Error('Unmatched quote in datetime format pattern');
      tokens.push({ kind: 'literal', text: literal });
      continue;
    }
    if (/[a-zA-Z]/.test(character)) {
      let end = index + 1;
      while (pattern[end] === character) end++;
      if (!supportedPatternFields.has(character)) throw new Error(`Unsupported Joda time pattern field '${character}'`);
      tokens.push({ kind: 'field', text: character, count: end - index });
      index = end;
      continue;
    }
    let end = index + 1;
    while (end < pattern.length && pattern[end] !== "'" && !/[a-zA-Z]/.test(pattern[end]!)) end++;
    tokens.push({ kind: 'literal', text: pattern.slice(index, end) });
    index = end;
  }
  return tokens;
}

function parseTokens(tokens: readonly PatternToken[]): { readonly expression: RegExp; readonly fields: readonly string[] } {
  const source: string[] = [];
  const fields: string[] = [];
  const capture = (field: string, pattern: string): void => {
    source.push(`(${pattern})`);
    fields.push(field);
  };
  for (const token of tokens) {
    if (token.kind === 'literal') {
      source.push(escapeRegExp(token.text));
      continue;
    }
    const count = token.count!;
    switch (token.text) {
      case 'G': capture('era', 'AD|BC|BCE?'); break;
      case 'C': capture('century', count === 1 ? '\\d{1,2}' : `\\d{${count}}`); break;
      case 'y':
      case 'Y': capture(count === 2 ? 'twoDigitYear' : 'year', count === 2 ? '\\d{2}' : yearPattern(count)); break;
      case 'x': capture(count === 2 ? 'twoDigitWeekYear' : 'weekYear', count === 2 ? '\\d{2}' : yearPattern(count)); break;
      case 'w': capture('week', numericPattern(count)); break;
      case 'W': capture('weekOfMonth', numericPattern(count)); break;
      case 'e':
      case 'c': capture('weekday', numericPattern(count)); break;
      case 'E': capture('weekdayName', alternatives(count >= 4 ? longWeekdays : shortWeekdays)); break;
      case 'M':
        if (count >= 4) capture('monthName', alternatives(longMonths));
        else if (count === 3) capture('monthName', alternatives(shortMonths));
        else capture('month', numericPattern(count));
        break;
      case 'd': capture('day', numericPattern(count)); break;
      case 'D': capture('dayOfYear', numericPattern(count)); break;
      case 'H': capture('hour24', numericPattern(count)); break;
      case 'k': capture('clockHour24', numericPattern(count)); break;
      case 'K': capture('hourHalfday', numericPattern(count)); break;
      case 'h': capture('hour12', numericPattern(count)); break;
      case 'm': capture('minute', numericPattern(count)); break;
      case 's': capture('second', numericPattern(count)); break;
      case 'S': capture('fraction', `\\d{${count}}`); break;
      case 'a': capture('meridian', 'AM|PM'); break;
      case 'z': capture('timeZone', '[A-Za-z][A-Za-z0-9._+-]*(?:/[A-Za-z0-9._+-]+)*|UTC|GMT|UT'); break;
      case 'Z': capture(count === 1 ? 'offset' : count === 2 ? 'offsetColon' : 'timeZone',
        count === 1 ? 'Z|[+-]\\d{4}' : count === 2 ? 'Z|[+-]\\d{2}:\\d{2}' : '[A-Za-z][A-Za-z0-9._+-]*(?:/[A-Za-z0-9._+-]+)*|UTC|GMT|UT');
        break;
      default: throw new Error(`Unsupported Joda time pattern field '${token.text}'`);
    }
  }
  return { expression: new RegExp(`^${source.join('')}$`, 'i'), fields };
}

function calendarDate(year: number, parsed: Record<string, string>): string {
  const month = parsed.monthName === undefined ? Number(parsed.month ?? 1) : monthNumber(parsed.monthName);
  let day = Number(parsed.day ?? 1);
  if (parsed.weekOfMonth !== undefined && parsed.day === undefined) {
    const first = temporalValue(`${yearText(year)}-${twoDigits(month)}-01`, 'date').value;
    const firstWeekday = extractCalendarDateField('day_of_week', first);
    const weekday = Number(parsed.weekday ?? firstWeekday);
    day = 1 + ((weekday - firstWeekday + 7) % 7) + (Number(parsed.weekOfMonth) - 1) * 7;
  }
  const date = temporalValue(`${yearText(year)}-${twoDigits(month)}-${twoDigits(day)}`, 'date');
  return date.value;
}

function monthNumber(value: string): number {
  const normalized = value.toLowerCase();
  const index = [...longMonths, ...shortMonths].findIndex((month) => month.toLowerCase() === normalized);
  if (index < 0) throw new Error(`Invalid month name '${value}'`);
  return index < 12 ? index + 1 : index - 11;
}

function normalizePatternOffset(value: string): string {
  if (/^Z$/i.test(value)) return 'UTC';
  if (/^[+-]\d{4}$/.test(value)) return `${value.slice(0, 3)}:${value.slice(3)}`;
  return value;
}

function numericPattern(count: number): string {
  return count === 1 ? '\\d{1,2}' : `\\d{${count}}`;
}

function yearPattern(count: number): string {
  return count === 1 ? '\\d{1,9}' : `\\d{${count}}`;
}

function alternatives(values: readonly string[]): string {
  return values.map(escapeRegExp).join('|');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveTwoDigitYear(value: number, pivot: number): number {
  const low = pivot - 50;
  const threshold = ((low % 100) + 100) % 100;
  return value + low + (value < threshold ? 100 : 0) - threshold;
}

function yearText(year: number): string {
  if (!Number.isSafeInteger(year) || year < 1 || year > 9999) throw new Error('Datetime year is outside the supported range');
  return String(year).padStart(4, '0');
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
