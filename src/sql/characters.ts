import {
  characterTypeParameters,
  isCharValue,
  type CharTrinoType,
  type TrinoType,
  type TrinoValue,
} from '../types.js';
import { LOWER_CASE_RANGES, TITLE_CASE_RANGES, UPPER_CASE_RANGES, type CaseRange } from './unicode-case-data.js';

export const MAX_CHAR_LENGTH = 65_536;
export const MAX_VARCHAR_LENGTH = 2_147_483_646;

export function codePointLength(value: string): number {
  return [...value].length;
}

// UTF-8 byte order follows Unicode code points, unlike JavaScript's UTF-16 order.
// For CHAR, compare the shorter operand as if extended with trailing spaces.
export function compareText(left: string, right: string, spacePadded = false): number {
  if (left === right) return 0;
  const end = spacePadded ? Math.max(left.length, right.length) : Math.min(left.length, right.length);
  for (let i = 0; i < end;) {
    const a = left.codePointAt(i) ?? 0x20;
    const b = right.codePointAt(i) ?? 0x20;
    if (a !== b) return a < b ? -1 : 1;
    i += a > 0xffff ? 2 : 1;
  }
  if (spacePadded || left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

export function simpleUnicodeCase(value: string, upper: boolean): string {
  const ranges = upper ? UPPER_CASE_RANGES : LOWER_CASE_RANGES;
  let result = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    const mapped = mapCaseCodePoint(codePoint, ranges);
    result += mapped === codePoint ? character : String.fromCodePoint(mapped);
  }
  return result;
}

export function simpleUnicodeTitleCase(value: string): string {
  let result = '';
  let wordStart = true;
  for (const character of value) {
    if (/[\u0009-\u000d\u001c-\u0020\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]/u.test(character)) {
      wordStart = true;
      result += character;
      continue;
    }
    const codePoint = character.codePointAt(0)!;
    result += String.fromCodePoint(mapCaseCodePoint(codePoint, wordStart ? TITLE_CASE_RANGES : LOWER_CASE_RANGES));
    wordStart = false;
  }
  return result;
}

function mapCaseCodePoint(codePoint: number, ranges: readonly CaseRange[]): number {
  let lower = 0;
  let upper = ranges.length - 1;
  while (lower <= upper) {
    const middle = (lower + upper) >>> 1;
    const [start, end, step, delta] = ranges[middle]!;
    if (codePoint < start) upper = middle - 1;
    else if (codePoint > end) lower = middle + 1;
    else return (codePoint - start) % step === 0 ? codePoint + delta : codePoint;
  }
  return codePoint;
}

export function truncateCodePoints(value: string, length: number | undefined): string {
  if (length === undefined) return value;
  const characters = [...value];
  return characters.length <= length ? value : characters.slice(0, length).join('');
}

export function trimCharPadding(value: string): string {
  return value.replace(/ +$/u, '');
}

export function normalizeCharacterValue(value: string | TrinoValue, type: TrinoType): TrinoValue {
  const parameters = characterTypeParameters(type);
  if (parameters === undefined) throw new Error(`Expected a character type, got ${type}`);

  if (parameters.kind === 'varchar') {
    const source = isCharValue(value) ? trimCharPadding(value.value) : value;
    if (typeof source !== 'string') throw new Error(`Cannot coerce value to ${type}`);
    return truncateCodePoints(source, parameters.length);
  }

  const source = isCharValue(value) ? value.value : value;
  if (typeof source !== 'string') throw new Error(`Cannot coerce value to ${type}`);
  const length = parameters.length ?? 1;
  const truncated = truncateCodePoints(source, length);
  const unpadded = trimCharPadding(truncated);
  const padded = unpadded + ' '.repeat(Math.max(0, length - codePointLength(unpadded)));
  return { kind: 'char', type: type as CharTrinoType, value: padded };
}
