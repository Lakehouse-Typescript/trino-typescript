import {
  formatLocaleIndices, formatLocaleSymbols, formatZoneLocaleIndices, formatZoneNames, formatZonePairs, formatZoneVariants,
} from './format-locale-data.js';
import {
  formatZoneDaylightHistories, formatZoneDaylightIndices, formatZoneDaylightRules,
  formatZoneLegacyOffsets, formatZoneOffsetIndices, formatZoneStandardOffsets,
} from './format-zone-offsets.js';

const dayMillis = 86_400_000n;
const gregorianCutover = 2_299_161;
const unixJulianDay = 2_440_588;
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

export function parseFormatLocale(locale: string): Intl.Locale {
  try { return new Intl.Locale(locale); }
  catch { return new Intl.Locale(locale.replace(/-x-lvariant-.*/iu, '')); }
}

export function formatLocaleCandidates(locale: string): string[] {
  const parsed = parseFormatLocale(locale);
  const language = parsed.language ?? 'und';
  return [locale.toLowerCase(), parsed.baseName.toLowerCase(),
    ...(parsed.script === undefined ? [] : [`${language}-${parsed.script}`.toLowerCase()]),
    ...(parsed.region === undefined ? [] : [`${language}-${parsed.region}`.toLowerCase()]),
    language.toLowerCase(), 'und'];
}

export function formatNumberingSystem(locale: string): string | undefined {
  const parsed = parseFormatLocale(locale);
  const system = parsed.numberingSystem;
  // Java 25's locale data predates the Tolong Siki numbering system.
  if (system === undefined || system === 'tols') return undefined;
  const formatter = new Intl.NumberFormat(parsed.toString(), { useGrouping: false });
  return formatter.resolvedOptions().numberingSystem === system ? system : undefined;
}

export function formatLocaleZeroDigit(locale: string): string {
  const parsed = parseFormatLocale(locale);
  const index = formatLocaleCandidates(locale).map((tag) => formatLocaleIndices[tag])
    .find((value) => value !== undefined)!;
  const fallback = formatLocaleSymbols[index]![40]!;
  if (parsed.numberingSystem === undefined || formatLocaleIndices[locale.toLowerCase()] !== undefined
    || formatNumberingSystem(locale) === undefined) return fallback;
  const formatter = new Intl.NumberFormat(parsed.toString(), { useGrouping: false });
  const zero = formatter.format(0);
  // Java's DecimalFormatSymbols stores the zero digit in a single UTF-16 character.
  return zero.length === 1 && /^\p{Decimal_Number}$/u.test(zero) ? zero : '0';
}

export interface FormatCalendar {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly dayOfYear: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly nano: number;
  readonly offset: string;
  readonly timeZone: string;
  readonly epochMillis: bigint;
}

function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function offsetAt(zone: string, millis: bigint, legacy = false): number {
  const beginning = -2_208_988_800_000n;
  if (legacy && (millis < beginning || millis > 9_223_372_036_854_775_807n - 366n * dayMillis)
    && formatZoneLegacyOffsets[zone] !== undefined) return formatZoneLegacyOffsets[zone]!;
  const cycle = 146_097n * dayMillis;
  const anchor = 946_684_800_000n;
  const sample = millis < -8_000_000_000_000_000n ? beginning
    : millis > 8_000_000_000_000_000n ? anchor + (millis - anchor) % cycle : millis;
  let formatter = offsetFormatters.get(zone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
    offsetFormatters.set(zone, formatter);
  }
  const name = formatter.formatToParts(new Date(Number(sample))).find((part) => part.type === 'timeZoneName')?.value;
  const match = /^GMT(?:([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$/u.exec(name ?? '');
  if (match === null) return 0;
  return (match[1] === '-' ? -1 : 1)
    * (Number(match[2] ?? 0) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0));
}

function dateFromJulianDay(day: number, proleptic: boolean): { year: number; month: number; day: number } {
  const gregorian = proleptic || day >= gregorianCutover;
  const a = day + (gregorian ? 32044 : 32082);
  const b = gregorian ? Math.floor((4 * a + 3) / 146097) : 0;
  const c = a - Math.floor(146097 * b / 4);
  const d = Math.floor((4 * c + 3) / 1461);
  const e = c - Math.floor(1461 * d / 4);
  const m = Math.floor((5 * e + 2) / 153);
  return {
    year: 100 * b + d - 4800 + Math.floor(m / 10),
    month: m + 3 - 12 * Math.floor(m / 10),
    day: e - Math.floor((153 * m + 2) / 5) + 1,
  };
}

function firstJulianDay(year: number, proleptic: boolean): number {
  const y = year + 4799;
  return 1 + 306 + 365 * y + Math.floor(y / 4)
    + (proleptic || year > 1582 ? -Math.floor(y / 100) + Math.floor(y / 400) - 32045 : -32083);
}

const japaneseEras = [[2019, 5, 1], [1989, 1, 8], [1926, 12, 25], [1912, 7, 30], [1868, 1, 1]] as const;

function calendarType(locale: string): string {
  const parsed = parseFormatLocale(locale);
  return parsed.calendar ?? (parsed.language === 'th' && parsed.region === 'TH' ? 'buddhist' : 'gregory');
}

function calendarYear(year: number, month: number, day: number, calendar: string): number {
  if (calendar === 'japanese') {
    const date = year * 10000 + month * 100 + day;
    for (const [startYear, startMonth, startDay] of japaneseEras) {
      if (date >= startYear * 10000 + startMonth * 100 + startDay) return year - startYear + 1;
    }
    return year;
  }
  const eraYear = year <= 0 ? 1 - year : year;
  return eraYear + (calendar === 'buddhist' ? 543 : 0);
}

export function formatCalendar(epochMillis: bigint, locale: string): FormatCalendar {
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const calendar = calendarType(locale);
  const proleptic = calendar === 'japanese';
  const offsetSeconds = offsetAt(timeZone, epochMillis, true);
  const local = epochMillis + BigInt(offsetSeconds) * 1000n;
  const days = floorDivide(local, dayMillis);
  const clock = Number(local - days * dayMillis);
  const julianDay = Number(days) + unixJulianDay;
  const date = dateFromJulianDay(julianDay, proleptic);
  const minutes = Math.floor(Math.abs(offsetSeconds) / 60);
  const offset = (offsetSeconds < 0 ? '-' : '+') + String(Math.floor(minutes / 60)).padStart(2, '0')
    + ':' + String(minutes % 60).padStart(2, '0');
  let yearStart = firstJulianDay(date.year, proleptic);
  if (proleptic) {
    for (const [year, month, day] of japaneseEras) {
      if (date.year === year && (date.month * 100 + date.day) >= month * 100 + day) {
        yearStart += [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334][month - 1]! + day - 1
          + (month > 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 1 : 0);
        break;
      }
    }
  }
  return {
    year: calendarYear(date.year, date.month, date.day, calendar), month: date.month, day: date.day,
    weekday: ((Number(days) + 4) % 7 + 7) % 7,
    dayOfYear: julianDay - yearStart + 1,
    hour: Math.floor(clock / 3_600_000), minute: Math.floor(clock / 60_000) % 60,
    second: Math.floor(clock / 1000) % 60, nano: clock % 1000 * 1_000_000,
    offset, timeZone, epochMillis,
  };
}

const zoneIndices = new Map(Object.keys(formatZoneNames).map((zone, index) => [zone, index]));
const zoneLocaleCache = new Map<string, readonly number[]>();
const localizedZoneNames = new Map<string, string>();

function standardOffset(zone: string, millis: bigint): number | undefined {
  const index = formatZoneOffsetIndices[zone];
  if (index === undefined) return undefined;
  const changes = formatZoneStandardOffsets[index]!;
  const second = Number(floorDivide(millis, 1000n));
  let low = 1;
  let high = (changes.length - 1) / 2;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (changes[2 * middle - 1]! <= second) low = middle + 1;
    else high = middle - 1;
  }
  return changes[2 * high]!;
}

function transitionSecond(rule: readonly number[], year: number): bigint {
  const [month, indicator, weekday, time, endOfDay, definition, standard, before] = rule as readonly [
    number, number, number, number, number, number, number, number, number,
  ];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let day = indicator < 0 ? daysInMonth + 1 + indicator : indicator;
  let date = new Date(Date.UTC(year, month - 1, day));
  if (weekday !== 0) {
    const current = date.getUTCDay() || 7;
    const adjustment = indicator < 0 ? -((current - weekday + 7) % 7) : (weekday - current + 7) % 7;
    day += adjustment;
    date = new Date(Date.UTC(year, month - 1, day));
  }
  const offset = definition === 0 ? 0 : definition === 1 ? standard : before;
  return BigInt(date.getTime() / 1000 + time + endOfDay * 86400 - offset);
}

function zoneDaylight(zone: string, millis: bigint): boolean | undefined {
  const entry = formatZoneDaylightIndices[zone];
  if (entry === undefined) return undefined;
  const [historyIndex, cutoff, ruleIndex] = entry;
  const history = formatZoneDaylightHistories[historyIndex]!;
  const second = floorDivide(millis, 1000n);
  if (ruleIndex >= 0 && second > BigInt(cutoff)) {
    const anchor = 946_684_800n;
    const cycle = 146_097n * 86_400n;
    const mapped = anchor + ((second - anchor) % cycle + cycle) % cycle;
    const year = new Date(Number(mapped) * 1000).getUTCFullYear();
    let latest: bigint | undefined;
    let daylight = false;
    for (const rule of formatZoneDaylightRules[ruleIndex]!) {
      for (let candidateYear = year - 1; candidateYear <= year + 1; candidateYear++) {
        const transition = transitionSecond(rule, candidateYear);
        if (transition <= mapped && (latest === undefined || transition > latest)) {
          latest = transition;
          daylight = rule[8] !== rule[6];
        }
      }
    }
    if (latest !== undefined && second - (mapped - latest) > BigInt(cutoff)) return daylight;
  }
  let low = 1;
  let high = history.length;
  const value = Number(second);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (history[middle]! <= value) low = middle + 1;
    else high = middle;
  }
  return Boolean(history[0]) !== ((low - 1) % 2 === 1);
}

export function formatZoneName(zone: string, millis: bigint, locale: string, legacy = false): string {
  if (zone === 'UTC' || zone === '+00:00' || zone === '-00:00') return 'UTC';
  if (/^[+-]\d\d:\d\d$/u.test(zone)) return zone;
  const standard = standardOffset(zone, millis);
  const daylight = legacy
    ? !(millis < -2_208_988_800_000n || millis > 9_223_372_036_854_775_807n - 366n * dayMillis)
      && standard !== undefined && offsetAt(zone, millis, true) !== standard
    : zoneDaylight(zone, millis) ?? (standard !== undefined && offsetAt(zone, millis) !== standard);
  let changes = zoneLocaleCache.get(locale);
  if (changes === undefined) {
    const index = formatLocaleCandidates(locale).map((tag) => formatZoneLocaleIndices[tag])
      .find((value) => value !== undefined)!;
    changes = formatZoneVariants[index]!;
    if (zoneLocaleCache.size >= 256) zoneLocaleCache.clear();
    zoneLocaleCache.set(locale, changes);
  }
  const target = zoneIndices.get(zone);
  if (target !== undefined) {
    let low = 0;
    let high = changes.length / 2 - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const current = changes[2 * middle]!;
      if (current === target) return localizeZoneName(formatZonePairs[changes[2 * middle + 1]!]![daylight ? 1 : 0], locale);
      if (current < target) low = middle + 1;
      else high = middle - 1;
    }
  }
  return localizeZoneName(formatZoneNames[zone]?.[daylight ? 1 : 0] ?? zone, locale);
}

function localizeZoneName(name: string, locale: string): string {
  const key = locale + '\0' + name;
  const cached = localizedZoneNames.get(key);
  if (cached !== undefined) return cached;
  const localized = computeLocalizedZoneName(name, locale);
  if (localizedZoneNames.size >= 4096) localizedZoneNames.clear();
  localizedZoneNames.set(key, localized);
  return localized;
}

function computeLocalizedZoneName(name: string, locale: string): string {
  if (parseFormatLocale(locale).numberingSystem !== undefined) {
    const zero = formatLocaleZeroDigit(locale).charCodeAt(0);
    return name.replace(/([+−-])(\p{Decimal_Number}{2}):(\p{Decimal_Number}{2})/gu, (_match, sign: string, hours: string, minutes: string) => {
      const localize = (digits: string): string => Array.from(digits, (digit) => {
        const code = digit.codePointAt(0)!;
        let start = code;
        while (start > 0 && /\p{Decimal_Number}/u.test(String.fromCodePoint(start - 1))) start--;
        return String.fromCharCode(zero + (code - start) % 10);
      }).join('');
      return `${sign}${localize(hours)}:${localize(minutes)}`;
    });
  }
  if (!/[^\x00-\x7f]/u.test(name) || !/[+−-]\d\d:\d\d/u.test(name)) return name;
  const index = formatLocaleCandidates(locale).map((tag) => formatLocaleIndices[tag]).find((value) => value !== undefined)!;
  const zero = formatLocaleSymbols[index]![40]!.charCodeAt(0);
  return name.replace(/\d/gu, (digit) => String.fromCharCode(zero + Number(digit)));
}
