import {
  decimalTypeParameters, isCharValue, isDecimalValue, isIntegerType, isIntervalValue, isJsonValue,
  isNumberValue, isTemporalValue, isCharacterType, type TemporalValue, type TrinoType, type TrinoValue,
} from '../types.js';
import { decimalToString } from './decimal.js';
import { TrinoSqlError } from './errors.js';
import { formatFloatingPointKey } from './floating-point.js';
import { formatLocaleIndices, formatLocaleSymbols } from './format-locale-data.js';
import {
  formatCalendar, formatLocaleCandidates, formatLocaleZeroDigit, formatNumberingSystem, formatZoneName, parseFormatLocale,
} from './format-calendar.js';
import { intervalToString } from './interval.js';
import { jsonFormat } from './json.js';
import { numberToString } from './number.js';
import { temporalEpochMilliseconds, temporalLocalValue, temporalTimeZoneOffset, temporalTypeParameters } from './temporal.js';

export function formatFunctionType(name: string, types: readonly TrinoType[]): TrinoType {
  const fail = (): never => { throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for ' + name); };
  if (name === 'format_number') {
    const type = types[0];
    if (types.length !== 1 || type === undefined
      || !(type === 'unknown' || isIntegerType(type) || type === 'real' || type === 'double'
        || decimalTypeParameters(type) !== undefined)) return fail();
    return 'varchar';
  }
  const format = types[0];
  if (format === undefined || format !== 'unknown' && !isCharacterType(format)) return fail();
  if (types.slice(1).some((type) => type === 'varbinary' || /^(array|map|row)\(/u.test(type))) {
    throw new TrinoSqlError('NOT_SUPPORTED', 'Formatting this type is not supported');
  }
  return 'varchar';
}

export function formatNumber(value: TrinoValue): string | null {
  if (value === null) return null;
  const number = isDecimalValue(value) ? Number(decimalToString(value)) : Number(value);
  let count = typeof value === 'bigint' ? value : Number.isNaN(number) ? 0n
    : number >= 2 ** 63 ? (1n << 63n) - 1n
      : number <= -(2 ** 63) ? -(1n << 63n) : BigInt(Math.trunc(number));
  let fractional = Number(count);
  let unit = '';
  for (const next of ['K', 'M', 'B', 'T', 'Q']) {
    if (Math.abs(fractional) < 1000) break;
    fractional /= 1000;
    unit = next;
  }
  const digits = fractional < 10 ? 2 : fractional < 100 ? 1 : 0;
  return new Intl.NumberFormat('en-US', {
    useGrouping: false, maximumFractionDigits: digits, roundingMode: 'halfExpand',
  }).format(fractional) + unit;
}

interface FormatSpecifier {
  readonly index?: number;
  readonly flags: string;
  readonly width?: number;
  readonly precision?: number;
  readonly conversion: string;
  readonly date?: string;
}

const allowedFlags: Readonly<Record<string, string>> = {
  b: '-<', h: '-<', s: '-<', c: '-<',
  d: '-+ 0,(<', o: '-+ 0(#<', x: '-+ 0(#<',
  e: '-+ 0(#<', f: '-+ 0,(#<', g: '-+ 0,(<', a: '-+ 0#<',
  '%': '-', n: '',
};

function invalidFormat(): never {
  throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid format string');
}

export function formatSql(
  values: readonly TrinoValue[],
  types: readonly TrinoType[],
  language?: string,
): string | null {
  const source = values[0];
  if (source === null) return null;
  const pattern = isCharValue(source) ? source.value.replace(/ +$/u, '') : String(source);
  const locale = formatLocale(language);
  let result = '';
  let ordinaryIndex = 0;
  let previousIndex: number | undefined;
  for (let position = 0; position < pattern.length;) {
    if (pattern[position] !== '%') {
      result += pattern[position++];
      continue;
    }
    const match = /^%(?:(\d+)\$)?([-#+ 0,(<]*)(\d+)?(?:\.(\d+))?([A-Za-z%])([A-Za-z])?/u
      .exec(pattern.slice(position));
    if (match === null) return invalidFormat();
    const conversion = match[5]!;
    const lower = conversion.toLowerCase();
    const date = lower === 't' ? match[6] : undefined;
    const consumed = match[0].length - (lower === 't' ? 0 : (match[6]?.length ?? 0));
    position += consumed;
    const flags = match[2]!;
    const spec: FormatSpecifier = {
      flags, conversion,
      ...(match[1] === undefined ? {} : { index: Number(match[1]) - 1 }),
      ...(match[3] === undefined ? {} : { width: Number(match[3]) }),
      ...(match[4] === undefined ? {} : { precision: Number(match[4]) }),
      ...(date === undefined ? {} : { date }),
    };
    validateSpecifier(spec);
    if (lower === '%' || lower === 'n') {
      result += lower === 'n' ? '\n' : pad('%', spec.width, flags.includes('-'));
      continue;
    }
    let index: number;
    if (flags.includes('<')) {
      if (previousIndex === undefined) return invalidFormat();
      index = previousIndex;
    } else if (spec.index !== undefined) index = spec.index;
    else index = ordinaryIndex++;
    if (index < 0 || index >= values.length - 1) return invalidFormat();
    previousIndex = index;
    const value = values[index + 1] ?? null;
    const type = types[index + 1] ?? 'unknown';
    result += formatArgument(value, type, spec, locale);
  }
  return result;
}

function validateSpecifier(spec: FormatSpecifier): void {
  const { flags, width, precision, conversion, date } = spec;
  const lower = conversion.toLowerCase();
  if (!'bBhHsScCdoxXeEfgGaAtT%n'.includes(conversion)) return invalidFormat();
  const allowed = lower === 't' ? '-<' : allowedFlags[lower];
  if (allowed === undefined || lower === 't' && (date === undefined || !'HIklMSLNpzZsQBbhAaCYyjmdeRTrDFc'.includes(date))) {
    return invalidFormat();
  }
  if (new Set(flags).size !== flags.length || [...flags].some((flag) => !allowed.includes(flag))) return invalidFormat();
  if (spec.index !== undefined && (!Number.isSafeInteger(spec.index) || spec.index < 0 || spec.index > 2_147_483_646)) {
    return invalidFormat();
  }
  if (width !== undefined && (!Number.isSafeInteger(width) || width < 1 || width > 1_000_000)) return invalidFormat();
  if (precision !== undefined && (!Number.isSafeInteger(precision) || precision > 10_000)) return invalidFormat();
  if ((flags.includes('-') || flags.includes('0')) && width === undefined
    || flags.includes('-') && flags.includes('0') || flags.includes('+') && flags.includes(' ')) return invalidFormat();
  if (precision !== undefined && !'bhsefga'.includes(lower)) return invalidFormat();
  if (lower === 'n' && (width !== undefined || flags.length > 0 || precision !== undefined)
    || lower === '%' && precision !== undefined) return invalidFormat();
}

function formatArgument(value: TrinoValue, type: TrinoType, spec: FormatSpecifier, locale: string): string {
  const lower = spec.conversion.toLowerCase();
  const upper = spec.conversion !== lower;
  const left = spec.flags.includes('-');
  if (lower === 'b' || lower === 'h' || lower === 's' || lower === 'c' || lower === 't') {
    let text: string;
    if (lower === 'b') text = value === null ? 'false' : typeof value === 'boolean' ? String(value) : 'true';
    else if (value === null) text = 'null';
    else if (lower === 'h') text = javaHash(value, type).toString(16);
    else if (lower === 's') text = javaString(value, type);
    else if (lower === 't') {
      if (typeof value === 'bigint' && isIntegerType(type)) text = formatEpoch(value, spec.date!, locale);
      else if (isTemporalValue(value)) text = formatTemporal(value, spec.date!, locale);
      else return invalidFormat();
    } else return invalidFormat();
    if (spec.precision !== undefined) text = text.slice(0, spec.precision);
    if (upper) text = text.toLocaleUpperCase(parseFormatLocale(locale).toString());
    return pad(text, spec.width, left);
  }
  if (value === null) {
    const text = 'null'.slice(0, spec.precision);
    return pad(upper ? text.toUpperCase() : text, spec.width, left);
  }
  let negative = false;
  let magnitude: string;
  let prefix = '';
  if (lower === 'd' || lower === 'o' || lower === 'x') {
    if (!isIntegerType(type) || typeof value !== 'bigint' && typeof value !== 'number') return invalidFormat();
    if (lower !== 'd' && /[+ (]/u.test(spec.flags)) return invalidFormat();
    const integer = BigInt(value);
    negative = lower === 'd' && integer < 0n;
    if (lower === 'd') {
      magnitude = (negative ? -integer : integer).toString();
      if (spec.flags.includes(',')) magnitude = groupedInteger(magnitude, locale);
      else magnitude = localDigits(magnitude, locale);
    } else {
      magnitude = BigInt.asUintN(64, integer).toString(lower === 'o' ? 8 : 16);
      if (spec.flags.includes('#')) prefix = lower === 'o' ? '0' : '0x';
    }
  } else if (lower === 'e' || lower === 'f' || lower === 'g' || lower === 'a') {
    const decimal = isDecimalValue(value);
    if (!decimal && (typeof value !== 'number' || type !== 'real' && type !== 'double')) return invalidFormat();
    if (lower === 'a' && decimal) return invalidFormat();
    const number = decimal ? Number(decimalToString(value)) : value as number;
    negative = number < 0 || Object.is(number, -0) || decimal && value.unscaled < 0n;
    if (!Number.isFinite(number) && !decimal) {
      const special = Number.isNaN(number) ? 'NaN' : 'Infinity';
      if (Number.isNaN(number)) return pad(upper ? 'NAN' : special, spec.width, left);
      return numericPad(upper ? special.toUpperCase() : special, negative, '', spec, false);
    }
    if (lower === 'a') {
      const hex = hexFloat(Math.abs(number), spec.precision);
      prefix = '0x';
      magnitude = hex;
    } else {
      const decimalValue = decimal
        ? { coefficient: value.unscaled < 0n ? -value.unscaled : value.unscaled, scale: value.scale }
        : parseMagnitude(Math.abs(number));
      const precision = spec.precision ?? 6;
      magnitude = lower === 'f'
        ? fixed(decimalValue, precision, spec.flags.includes('#'))
        : lower === 'e'
          ? scientific(decimalValue, precision, spec.flags.includes('#'))
          : general(decimalValue, precision === 0 ? 1 : precision);
      if (spec.flags.includes(',') && !magnitude.includes('e')) {
        const [integer, fraction] = magnitude.split('.');
        magnitude = groupedInteger(integer!, locale)
          + (fraction === undefined ? '' : decimalSeparator(locale) + localDigits(fraction, locale));
      } else magnitude = localDigits(magnitude, locale).replace('.', decimalSeparator(locale));
    }
  } else return invalidFormat();
  if (upper) {
    magnitude = magnitude.toUpperCase();
    prefix = prefix.toUpperCase();
  }
  return numericPad(magnitude, negative, prefix, spec, true, lower === 'a' ? '0' : localeSymbols(locale)[40]!);
}

function numericPad(
  magnitude: string, negative: boolean, prefix: string, spec: FormatSpecifier, zeroPadding: boolean, zero = '0',
): string {
  const flags = spec.flags;
  const opening = negative ? flags.includes('(') ? '(' : '-' : flags.includes('+') ? '+' : flags.includes(' ') ? ' ' : '';
  const closing = negative && flags.includes('(') ? ')' : '';
  const padding = Math.max(0, (spec.width ?? 0) - opening.length - prefix.length - magnitude.length - closing.length);
  if (flags.includes('0') && zeroPadding) return opening + prefix + zero.repeat(padding) + magnitude + closing;
  const text = opening + prefix + magnitude + closing;
  return flags.includes('-') ? text + ' '.repeat(padding) : ' '.repeat(padding) + text;
}

function pad(text: string, width: number | undefined, left: boolean): string {
  const spaces = ' '.repeat(Math.max(0, (width ?? 0) - text.length));
  return left ? text + spaces : spaces + text;
}

interface Magnitude {
  readonly coefficient: bigint;
  readonly scale: number;
}

function parseMagnitude(value: number): Magnitude {
  let source = String(value).toLowerCase();
  const significant = source.split('e')[0]!.replace(/[-.]/gu, '').replace(/^0+|0+$/gu, '');
  if (value !== 0 && significant.length === 1) source = value.toExponential(1);
  const [mantissa, exponent = '0'] = source.split('e');
  const [integer, fraction = ''] = mantissa!.split('.');
  return { coefficient: BigInt(integer! + fraction), scale: fraction.length - Number(exponent) };
}

function roundedCoefficient(value: Magnitude, scale: number): bigint {
  const shift = scale - value.scale;
  if (shift >= 0) return value.coefficient * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (value.coefficient + divisor / 2n) / divisor;
}

function fixed(value: Magnitude, precision: number, decimalPoint = false): string {
  const digits = roundedCoefficient(value, precision).toString().padStart(precision + 1, '0');
  return precision === 0 ? digits + (decimalPoint ? '.' : '') : digits.slice(0, -precision) + '.' + digits.slice(-precision);
}

function decimalExponent(value: Magnitude): number {
  return value.coefficient === 0n ? 0 : value.coefficient.toString().length - value.scale - 1;
}

function scientific(value: Magnitude, precision: number, decimalPoint = false): string {
  let exponent = decimalExponent(value);
  let coefficient = roundedCoefficient(value, precision - exponent);
  if (coefficient.toString().length > precision + 1) {
    coefficient /= 10n;
    exponent++;
  }
  const digits = coefficient.toString().padStart(precision + 1, '0');
  const mantissa = digits[0]! + (precision > 0 ? '.' + digits.slice(1) : decimalPoint ? '.' : '');
  return mantissa + 'e' + (exponent < 0 ? '-' : '+') + String(Math.abs(exponent)).padStart(2, '0');
}

function general(value: Magnitude, precision: number): string {
  let exponent = decimalExponent(value);
  const coefficient = roundedCoefficient(value, precision - 1 - exponent);
  if (coefficient.toString().length > precision) exponent++;
  return exponent < -4 || exponent >= precision
    ? scientific(value, precision - 1)
    : fixed(value, Math.max(0, precision - 1 - exponent));
}

function hexFloat(value: number, precision?: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const encoded = Number(bits >> 52n & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  let exponent = encoded === 0 ? -1022 : encoded - 1023;
  let leading = encoded === 0 ? 0 : 1;
  let digits = fraction.toString(16).padStart(13, '0');
  if (precision === undefined) digits = digits.replace(/0+$/u, '') || '0';
  else {
    const places = Math.max(1, precision);
    if (encoded === 0 && fraction !== 0n) {
      const shift = 52 - (fraction.toString(2).length - 1);
      exponent -= shift;
      leading = 1;
      digits = ((fraction << BigInt(shift)) & ((1n << 52n) - 1n)).toString(16).padStart(13, '0');
    }
    if (places < 13) {
      const shift = BigInt(4 * (13 - places));
      let kept = (BigInt(leading) << BigInt(4 * places)) | (BigInt('0x' + digits) >> shift);
      const remainder = BigInt('0x' + digits) & ((1n << shift) - 1n);
      const half = 1n << (shift - 1n);
      if (remainder > half || remainder === half && kept % 2n !== 0n) kept++;
      if (kept >= 2n << BigInt(4 * places)) {
        kept >>= 1n;
        exponent++;
      }
      const text = kept.toString(16).padStart(places + 1, '0');
      leading = Number(text[0]);
      digits = text.slice(1);
    } else digits = digits.padEnd(places, '0');
  }
  if (value === 0) exponent = 0;
  return leading.toString(16) + '.' + digits + 'p' + exponent;
}

function formatLocale(language?: string): string {
  if (language === undefined || language.length === 0) return 'en-US';
  const tag = language.replaceAll('_', '-');
  if (formatLocaleIndices[tag.toLowerCase()] !== undefined) return tag;
  try { return Intl.getCanonicalLocales(tag)[0] ?? 'en-US'; }
  catch { return 'en-US'; }
}

const localeCache = new Map<string, readonly string[]>();

function localeSymbols(locale: string): readonly string[] {
  const cached = localeCache.get(locale);
  if (cached !== undefined) return cached;
  const index = formatLocaleCandidates(locale).map((candidate) => formatLocaleIndices[candidate])
    .find((value) => value !== undefined)!;
  let symbols = formatLocaleSymbols[index]!;
  const system = formatNumberingSystem(locale);
  if (system !== undefined && formatLocaleIndices[locale.toLowerCase()] === undefined) {
    const zero = formatLocaleZeroDigit(locale);
    // Java keeps the locale's separators when the requested digits are already its default.
    const usesBaseDigits = zero === symbols[40] && (zero !== '0' || system === 'latn');
    const arabicSeparators = system === 'arab' || system === 'arabext';
    if (!usesBaseDigits) {
      symbols = [...symbols.slice(0, 40), zero,
        arabicSeparators ? '\u066b' : '.', arabicSeparators ? '\u066c' : ',', symbols[43]!];
    }
  }
  if (localeCache.size >= 256) localeCache.clear();
  localeCache.set(locale, symbols);
  return symbols;
}

function localDigits(text: string, locale: string): string {
  const zero = localeSymbols(locale)[40]!.charCodeAt(0);
  return text.replace(/\d/gu, (digit) => String.fromCharCode(zero + Number(digit)));
}

function groupedInteger(text: string, locale: string): string {
  const symbols = localeSymbols(locale);
  const size = Number(symbols[43]);
  if (size < 1) return localDigits(text, locale);
  const groups: string[] = [];
  for (let end = text.length; end > 0; end -= size) groups.unshift(text.slice(Math.max(0, end - size), end));
  return localDigits(groups.join(symbols[42]!), locale);
}

function decimalSeparator(locale: string): string {
  return localeSymbols(locale)[41]!;
}

function javaString(value: TrinoValue, type: TrinoType): string {
  if (isCharValue(value)) return value.value;
  if (isDecimalValue(value)) {
    const digits = (value.unscaled < 0n ? -value.unscaled : value.unscaled).toString();
    const exponent = digits.length - value.scale - 1;
    if (exponent < -6) {
      return (value.unscaled < 0n ? '-' : '') + digits[0]
        + (digits.length > 1 ? '.' + digits.slice(1) : '') + 'E' + exponent;
    }
    return decimalToString(value);
  }
  if (isNumberValue(value)) return numberToString(value);
  if (isJsonValue(value)) return jsonFormat(value);
  if (isIntervalValue(value)) return intervalToString(value);
  if (isTemporalValue(value)) {
    const parts = temporalParts(value);
    if (parts.kind === 'date') return parts.date!;
    if (parts.kind === 'time' && parts.zoned) return temporalLocalValue(value) + ' ' + value.timeZone;
    const clock = javaClock(parts);
    if (parts.kind === 'time') return clock;
    const local = parts.date + 'T' + clock;
    if (!parts.zoned) return local;
    const offset = parts.offset === '+00:00' ? 'Z' : parts.offset!;
    const zone = value.timeZone ?? 'UTC';
    return local + offset + (/^[+-]\d\d:\d\d$/u.test(zone) ? '' : '[' + zone + ']');
  }
  if (typeof value === 'number') return formatFloatingPointKey(value, type === 'real');
  return String(value);
}

function javaHash(value: TrinoValue, type: TrinoType): number {
  if (typeof value === 'boolean') return value ? 1231 : 1237;
  if (typeof value === 'bigint') return hashLong(value);
  if (typeof value === 'number') {
    const view = new DataView(new ArrayBuffer(8));
    if (type === 'real') {
      if (Number.isNaN(value)) return 0x7fc00000;
      view.setFloat32(0, value);
      return view.getUint32(0);
    }
    if (Number.isNaN(value)) return 0x7ff80000;
    view.setFloat64(0, value);
    return hashLong(view.getBigUint64(0));
  }
  if (isDecimalValue(value)) return (31 * hashBigInteger(value.unscaled) + value.scale) >>> 0;
  if (isTemporalValue(value)) {
    const parts = temporalParts(value);
    if (parts.kind === 'time' && parts.zoned) return hashString(javaString(value, type));
    let hash = parts.date === undefined ? 0
      : (parts.year! & 0xfffff800) ^ ((parts.year! << 11) + (parts.month! << 6) + parts.day!);
    if (parts.kind !== 'date') hash ^= hashLong(parts.nanoOfDay);
    if (parts.zoned) {
      const offset = offsetSeconds(parts.offset!);
      const zone = value.timeZone ?? 'UTC';
      const zoneHash = /^[+-]\d\d:\d\d$/u.test(zone) ? offset : hashString(zone);
      hash ^= offset ^ (zoneHash << 3 | zoneHash >>> 29);
    }
    return hash >>> 0;
  }
  return hashString(javaString(value, type));
}

function hashString(text: string): number {
  let hash = 0;
  for (let index = 0; index < text.length; index++) hash = (31 * hash + text.charCodeAt(index)) | 0;
  return hash >>> 0;
}

function hashLong(value: bigint): number {
  const bits = BigInt.asUintN(64, value);
  return Number((bits ^ bits >> 32n) & 0xffffffffn);
}

function hashBigInteger(value: bigint): number {
  const negative = value < 0n;
  let magnitude = negative ? -value : value;
  const words: number[] = [];
  while (magnitude !== 0n) {
    words.push(Number(magnitude & 0xffffffffn));
    magnitude >>= 32n;
  }
  let hash = 0;
  for (const word of words.reverse()) hash = (Math.imul(hash, 31) + word) | 0;
  return negative ? -hash : hash;
}

interface TemporalParts {
  readonly kind: 'date' | 'time' | 'timestamp';
  readonly zoned: boolean;
  readonly date?: string;
  readonly year?: number;
  readonly month?: number;
  readonly day?: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly nano: number;
  readonly nanoOfDay: bigint;
  readonly offset?: string;
  readonly weekday?: number;
  readonly dayOfYear?: number;
  readonly timeZone?: string;
  readonly epochMillis?: bigint;
  readonly calendar?: boolean;
}

function temporalParts(value: TemporalValue): TemporalParts {
  const parameters = temporalTypeParameters(value.type)!;
  const local = temporalLocalValue(value);
  const match = /^(?:(\d{4}-\d{2}-\d{2})(?: |$))?(?:(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?$/u.exec(local);
  if (match === null) return invalidFormat();
  const date = match[1];
  const [year, month, day] = date?.split('-').map(Number) ?? [];
  const hour = Number(match[2] ?? 0);
  const minute = Number(match[3] ?? 0);
  const second = Number(match[4] ?? 0);
  const nano = Number((match[5] ?? '').padEnd(9, '0').slice(0, 9));
  const nanoOfDay = BigInt((hour * 60 + minute) * 60 + second) * 1_000_000_000n + BigInt(nano);
  const offset = parameters.withTimeZone
    ? temporalTimeZoneOffset(value.timeZone ?? 'UTC', parameters.kind === 'time' ? 0 : temporalEpochMilliseconds(value))
    : undefined;
  const dateObject = new Date(0);
  if (date !== undefined) {
    dateObject.setUTCFullYear(year!, month! - 1, day!);
    dateObject.setUTCHours(0, 0, 0, 0);
  }
  const first = new Date(dateObject.getTime());
  first.setUTCMonth(0, 1);
  return {
    kind: parameters.kind, zoned: parameters.withTimeZone, hour, minute, second, nano, nanoOfDay,
    ...(date === undefined ? {} : { date, year: year!, month: month!, day: day!,
      weekday: dateObject.getUTCDay(), dayOfYear: Math.round((dateObject.getTime() - first.getTime()) / 86_400_000) + 1 }),
    ...(offset === undefined ? {} : { offset, timeZone: value.timeZone ?? 'UTC',
      ...(parameters.kind === 'time' ? {} : { epochMillis: BigInt(temporalEpochMilliseconds(value)) }) }),
  };
}

function javaClock(parts: TemporalParts): string {
  const clock = padNumber(parts.hour, 2) + ':' + padNumber(parts.minute, 2);
  if (parts.second === 0 && parts.nano === 0) return clock;
  if (parts.nano === 0) return clock + ':' + padNumber(parts.second, 2);
  const digits = padNumber(parts.nano, 9);
  const length = parts.nano % 1_000_000 === 0 ? 3 : parts.nano % 1000 === 0 ? 6 : 9;
  return clock + ':' + padNumber(parts.second, 2) + '.' + digits.slice(0, length);
}

function padNumber(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

function offsetSeconds(offset: string): number {
  const [hours, minutes] = offset.slice(1).split(':').map(Number);
  return (offset[0] === '-' ? -1 : 1) * (hours! * 3600 + minutes! * 60);
}

function formatTemporal(value: TemporalValue, conversion: string, locale: string): string {
  return renderTemporal(temporalParts(value), conversion, locale);
}

function formatEpoch(value: bigint, conversion: string, locale: string): string {
  if (conversion === 'Q' || conversion === 's') {
    return calendarNumber(conversion === 'Q' ? value : value / 1000n, locale);
  }
  const calendar = formatCalendar(value, locale);
  const { hour, minute, second, nano } = calendar;
  const nanoOfDay = BigInt((hour * 60 + minute) * 60 + second) * 1_000_000_000n + BigInt(nano);
  return renderTemporal({ ...calendar, kind: 'timestamp', zoned: true, date: '', nanoOfDay, calendar: true }, conversion, locale);
}

function calendarNumber(value: bigint, locale: string): string {
  const zero = localeSymbols(locale)[40]!.charCodeAt(0);
  return [...value.toString()].map((character) => String.fromCharCode(zero + character.charCodeAt(0) - 48)).join('');
}

function renderTemporal(parts: TemporalParts, conversion: string, locale: string): string {
  if (parts.kind === 'time' && parts.zoned) return invalidFormat();
  const { date, year, month, day, hour, minute, second, nano, offset } = parts;
  const needsDate = () => { if (date === undefined) invalidFormat(); };
  const needsTime = () => { if (parts.kind === 'date') invalidFormat(); };
  const needsZone = () => { if (!parts.zoned || offset === undefined) invalidFormat(); };
  const symbols = localeSymbols(locale);
  const dateName = (option: 'month' | 'weekday', style: 'long' | 'short') => {
    needsDate();
    const index = option === 'month' ? month! - 1 : 24 + parts.weekday!;
    return symbols[index + (style === 'short' ? option === 'month' ? 12 : 7 : 0)]!;
  };
  const time = (field: number, length = 2) => { needsTime(); return padNumber(field, length); };
  const hour12 = () => hour % 12 || 12;
  const period = () => {
    needsTime();
    return symbols[38 + (hour < 12 ? 0 : 1)]!;
  };
  const zoneName = () => {
    needsZone();
    return formatZoneName(parts.timeZone ?? 'UTC', parts.epochMillis ?? 0n, locale, parts.calendar);
  };
  const local = (text: string) => localDigits(text, locale);
  switch (conversion) {
    case 'H': return local(time(hour));
    case 'k': needsTime(); return local(String(hour));
    case 'I': return local(time(hour12()));
    case 'l': needsTime(); return local(String(hour12()));
    case 'M': return local(time(minute));
    case 'S': return local(time(second));
    case 'L': return local(time(Math.floor(nano / 1_000_000), 3));
    case 'N': return local(time(nano, 9));
    case 'p': return period().toLocaleLowerCase(parseFormatLocale(locale).toString());
    case 'z': needsZone(); return local(offset!.replace(':', ''));
    case 'Z': return zoneName();
    case 's': {
      needsZone();
      const millis = parts.epochMillis ?? 0n;
      return calendarNumber((millis < 0n ? millis - 999n : millis) / 1000n, locale);
    }
    case 'Q': needsZone(); return calendarNumber(parts.epochMillis ?? 0n, locale);
    case 'B': return dateName('month', 'long');
    case 'b': case 'h': return dateName('month', 'short');
    case 'A': return dateName('weekday', 'long');
    case 'a': return dateName('weekday', 'short');
    case 'C': needsDate(); return local(padNumber(Math.floor(year! / 100), 2));
    case 'Y': needsDate(); return local(padNumber(year!, 4));
    case 'y': needsDate(); return local(padNumber(year! % 100, 2));
    case 'm': needsDate(); return local(padNumber(month!, 2));
    case 'd': needsDate(); return local(padNumber(day!, 2));
    case 'e': needsDate(); return local(String(day!));
    case 'j': needsDate(); return local(padNumber(parts.dayOfYear!, 3));
    case 'R': return renderTemporal(parts, 'H', locale) + ':' + renderTemporal(parts, 'M', locale);
    case 'T': return renderTemporal(parts, 'R', locale) + ':' + renderTemporal(parts, 'S', locale);
    case 'r': return renderTemporal(parts, 'I', locale) + ':' + renderTemporal(parts, 'M', locale)
      + ':' + renderTemporal(parts, 'S', locale) + ' ' + period().toLocaleUpperCase(parseFormatLocale(locale).toString());
    case 'D': return renderTemporal(parts, 'm', locale) + '/' + renderTemporal(parts, 'd', locale)
      + '/' + renderTemporal(parts, 'y', locale);
    case 'F': return renderTemporal(parts, 'Y', locale) + '-' + renderTemporal(parts, 'm', locale)
      + '-' + renderTemporal(parts, 'd', locale);
    case 'c': return renderTemporal(parts, 'a', locale) + ' ' + renderTemporal(parts, 'b', locale)
      + ' ' + renderTemporal(parts, 'd', locale) + ' ' + renderTemporal(parts, 'T', locale)
      + ' ' + zoneName() + ' ' + renderTemporal(parts, 'Y', locale);
    default: return invalidFormat();
  }
}
