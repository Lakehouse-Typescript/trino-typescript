import { codePointLength } from './characters.js';
import { TrinoSqlError } from './errors.js';
import {
  UNICODE_BLOCK_RANGES,
  UNICODE_GENERAL_CATEGORY_ALIASES,
  UNICODE_PROPERTY_ALIASES,
  UNICODE_SCRIPT_ALIASES,
} from './unicode-regex-data.js';

const MAX_REGEXP_PATTERN_LENGTH = 4_096;
const MAX_REGEXP_INPUT_LENGTH = 1_000_000;

export interface RegularExpressionMatch {
  readonly text: string;
  readonly index: number;
  readonly groups: readonly (string | null)[];
  readonly namedGroups?: Readonly<Record<string, string | undefined>>;
}

export type RegularExpressionReplacement = (groups: readonly (string | null)[]) => string;

export function regexpCount(source: string, pattern: string): number {
  let count = 0;
  forEachMatch(source, compilePattern(pattern), () => { count++; });
  return count;
}

export function regexpExtract(source: string, pattern: string, group = 0): string | null {
  let value: string | null = null;
  forEachMatch(source, compilePattern(pattern), (match) => {
    validateGroup(match, group);
    value = group === 0 ? match.text : match.groups[group - 1] ?? null;
    return false;
  });
  return value;
}

export function regexpExtractAll(source: string, pattern: string, group = 0): readonly (string | null)[] {
  const values: (string | null)[] = [];
  forEachMatch(source, compilePattern(pattern), (match) => {
    validateGroup(match, group);
    values.push(group === 0 ? match.text : match.groups[group - 1] ?? null);
  });
  return values;
}

export function regexpLike(source: string, pattern: string): boolean {
  let matched = false;
  forEachMatch(source, compilePattern(pattern), () => {
    matched = true;
    return false;
  });
  return matched;
}

export function regexpPosition(source: string, pattern: string, start = 1, occurrence = 1): number {
  if (!Number.isSafeInteger(start) || start < 1) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'regexp_position start must be a positive integer');
  if (!Number.isSafeInteger(occurrence) || occurrence < 1) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'regexp_position occurrence must be a positive integer');
  }
  const sourceLength = codePointLength(source);
  if (start > sourceLength + 1) return -1;
  const startOffset = [...source].slice(0, start - 1).join('').length;
  let position = -1;
  let found = 0;
  forEachMatch(source, compilePattern(pattern), (match) => {
    found++;
    if (found === occurrence) {
      position = codePointLength(source.slice(0, match.index)) + 1;
      return false;
    }
  }, startOffset);
  return position;
}

export function regexpReplace(
  source: string,
  pattern: string,
  replacement: string | RegularExpressionReplacement = '',
): string {
  const regex = compilePattern(pattern);
  let result = '';
  let copiedThrough = 0;
  forEachMatch(source, regex, (match) => {
    result += source.slice(copiedThrough, match.index);
    result += typeof replacement === 'string'
      ? expandReplacement(replacement, match)
      : replacement(match.groups);
    copiedThrough = match.index + match.text.length;
  });
  return result + source.slice(copiedThrough);
}

export function regexpSplit(source: string, pattern: string): readonly string[] {
  const values: string[] = [];
  let copiedThrough = 0;
  forEachMatch(source, compilePattern(pattern), (match) => {
    if (match.index === 0 && match.text.length === 0 && copiedThrough === 0) return;
    values.push(source.slice(copiedThrough, match.index));
    copiedThrough = match.index + match.text.length;
  });
  values.push(source.slice(copiedThrough));
  return values;
}

function forEachMatch(
  source: string,
  regex: RegExp,
  visit: (match: RegularExpressionMatch) => boolean | void,
  startOffset = 0,
): void {
  if (source.length > MAX_REGEXP_INPUT_LENGTH) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Regular expression input exceeds ${MAX_REGEXP_INPUT_LENGTH} characters`);
  }
  regex.lastIndex = startOffset;
  while (true) {
    const raw = regex.exec(source);
    if (raw === null) return;
    const match: RegularExpressionMatch = {
      text: raw[0],
      index: raw.index,
      groups: raw.slice(1).map((group) => group ?? null),
      ...(raw.groups === undefined ? {} : { namedGroups: raw.groups }),
    };
    const result = visit(match);
    if (result === false) return;
    if (raw[0].length === 0) {
      regex.lastIndex = advanceCodePoint(source, regex.lastIndex);
    }
  }
}

function advanceCodePoint(source: string, offset: number): number {
  if (offset >= source.length) return source.length + 1;
  const first = source.charCodeAt(offset);
  if (first >= 0xD800 && first <= 0xDBFF && offset + 1 < source.length) {
    const second = source.charCodeAt(offset + 1);
    if (second >= 0xDC00 && second <= 0xDFFF) return offset + 2;
  }
  return offset + 1;
}

function validateGroup(match: RegularExpressionMatch, group: number): void {
  if (!Number.isSafeInteger(group) || group < 0 || group > match.groups.length) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Regular expression group ${group} does not exist`);
  }
}

function expandReplacement(replacement: string, match: RegularExpressionMatch): string {
  let output = '';
  for (let index = 0; index < replacement.length; index++) {
    const character = replacement[index]!;
    if (character === '\\') {
      index++;
      const escaped = replacement[index];
      if (escaped === undefined) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Trailing escape in regexp_replace replacement');
      output += escaped;
      continue;
    }
    if (character !== '$') {
      output += character;
      continue;
    }

    const next = replacement[index + 1];
    if (next === '{') {
      const end = replacement.indexOf('}', index + 2);
      if (end < 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Unclosed named group in regexp_replace replacement');
      const name = replacement.slice(index + 2, end);
      const value = match.namedGroups?.[name];
      if (value === undefined) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Regular expression group ${name} does not exist`);
      output += value;
      index = end;
      continue;
    }
    if (next === undefined || !/[0-9]/.test(next)) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid group reference in regexp_replace replacement');
    }

    let group = Number(next);
    if (group > match.groups.length) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Regular expression group ${group} does not exist`);
    index++;
    while (index + 1 < replacement.length && /[0-9]/.test(replacement[index + 1]!)) {
      const candidate = group * 10 + Number(replacement[index + 1]);
      if (candidate > match.groups.length) break;
      group = candidate;
      index++;
    }
    output += group === 0 ? match.text : match.groups[group - 1] ?? '';
  }
  return output;
}

function compilePattern(pattern: string): RegExp {
  if (pattern.length > MAX_REGEXP_PATTERN_LENGTH) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Regular expression pattern exceeds ${MAX_REGEXP_PATTERN_LENGTH} characters`);
  }
  const options = { insensitive: false, multiline: false, dotAll: false, extended: false, unicodeClasses: false };
  let source = pattern;
  const leadingFlags = /^(?:\(\?[idmsuxU-]+\))+/;
  const prefix = leadingFlags.exec(source)?.[0];
  if (prefix !== undefined) {
    for (const group of prefix.matchAll(/\(\?([idmsuxU-]+)\)/g)) {
      applyInlineFlags(group[1]!, options);
    }
    source = source.slice(prefix.length);
  }
  if (/\(\?[idmsuxU-]+\)/.test(source) || /\(\?[idmsuxU-]+:/.test(source)) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Regular expression flags must be declared at the start of the pattern');
  }

  if (options.extended) source = removeExtendedWhitespace(source);
  validatePatternComplexity(source);
  source = translateJavaEscapes(source, options.unicodeClasses);
  if (options.multiline) source = useNewlineOnlyMultilineAnchors(source);
  const flags = `g${options.insensitive ? 'i' : ''}${options.dotAll ? 's' : ''}u`;
  try {
    return new RegExp(source, flags);
  } catch (error) {
    if (error instanceof SyntaxError) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', error.message);
    throw error;
  }
}

function validatePatternComplexity(source: string): void {
  const repeatedAtom = /((?:\\[dDwWsS]|\\.|[A-Za-z0-9]|[.]))(?:[*+?]|\{\d+(?:,\d*)?\})\1(?:[*+?]|\{\d+(?:,\d*)?\})/;
  if (repeatedAtom.test(source)) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Regular expression contains adjacent ambiguous quantifiers');
  }
  const groups: { repeated: boolean; alternative: boolean }[] = [{ repeated: false, alternative: false }];
  let inCharacterClass = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === '[') {
      inCharacterClass = true;
      continue;
    }
    if (character === ']') {
      inCharacterClass = false;
      continue;
    }
    if (inCharacterClass) continue;
    if (character === '(') {
      groups.push({ repeated: false, alternative: false });
      continue;
    }
    if (character === '|') {
      groups.at(-1)!.alternative = true;
      continue;
    }
    if (character === ')') {
      if (groups.length === 1) continue;
      const group = groups.pop()!;
      const next = source[index + 1];
      const repeated = next === '*' || next === '+' || next === '?' || next === '{';
      if (repeated && (group.repeated || group.alternative)) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Regular expression contains nested or repeated ambiguous quantifiers');
      }
      const parent = groups.at(-1)!;
      parent.repeated ||= group.repeated || repeated;
      parent.alternative ||= group.alternative;
      continue;
    }
    if (character === '?' && source[index - 1] === '(') continue;
    if (character === '*' || character === '+' || character === '?' || character === '{') {
      groups.at(-1)!.repeated = true;
    }
  }
}

function applyInlineFlags(
  flags: string,
  options: { insensitive: boolean; multiline: boolean; dotAll: boolean; extended: boolean; unicodeClasses: boolean },
): void {
  let enabled = true;
  for (const flag of flags) {
    if (flag === '-') {
      enabled = false;
      continue;
    }
    if (flag === 'd' || flag === 'u') throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Regular expression flag (?${flag}) is not supported`);
    if (!'imsxU'.includes(flag)) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Unsupported regular expression flag ${flag}`);
    if (flag === 'i') options.insensitive = enabled;
    if (flag === 'm') options.multiline = enabled;
    if (flag === 's') options.dotAll = enabled;
    if (flag === 'x') options.extended = enabled;
    if (flag === 'U') options.unicodeClasses = enabled;
  }
}

function removeExtendedWhitespace(source: string): string {
  let result = '';
  let inCharacterClass = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (character === '\\') {
      const next = source[index + 1];
      if (next === undefined) {
        result += character;
        continue;
      }
      result += character + next;
      index++;
      continue;
    }
    if (character === '[') inCharacterClass = true;
    if (!inCharacterClass && character === '#') {
      while (index + 1 < source.length && source[index + 1] !== '\n' && source[index + 1] !== '\r') index++;
      continue;
    }
    if (!inCharacterClass && /\s/.test(character)) continue;
    result += character;
    if (character === ']') inCharacterClass = false;
  }
  return result;
}

function translateJavaEscapes(
  source: string,
  unicodeClasses: boolean,
): string {
  let result = '';
  let inCharacterClass = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (character === '[') inCharacterClass = true;
    if (character !== '\\') {
      result += character;
      if (character === ']') inCharacterClass = false;
      continue;
    }

    const next = source[index + 1];
    if (next === undefined) {
      result += character;
      continue;
    }
    if (next === 'Q' && !inCharacterClass) {
      const end = source.indexOf('\\E', index + 2);
      const endOffset = end < 0 ? source.length : end;
      result += quotePatternLiteral(source.slice(index + 2, endOffset));
      index = end < 0 ? source.length - 1 : end + 1;
      continue;
    }
    if ((next === 'Q' || next === 'E') && inCharacterClass) {
      result += next;
      index++;
      continue;
    }
    if (next === 'x' && source[index + 2] === '{') {
      const end = source.indexOf('}', index + 3);
      if (end < 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Unclosed Unicode code point escape in regular expression');
      const codePoint = Number.parseInt(source.slice(index + 3, end), 16);
      if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10FFFF) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid Unicode code point escape in regular expression');
      }
      result += `\\u{${codePoint.toString(16)}}`;
      index = end;
      continue;
    }
    if (next === 'R') {
      if (inCharacterClass) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', '\\R cannot be used inside a character class');
      result += '(?:\\r\\n|[\\n\\x0B\\f\\r\\x85\\u2028\\u2029])';
      index++;
      continue;
    }
    if (next === 'h' || next === 'H') {
      const horizontalWhitespace = '\\t\\p{Zs}\\u180e';
      result += next === 'h' ? (inCharacterClass ? horizontalWhitespace : `[${horizontalWhitespace}]`)
        : inCharacterClass ? (() => { throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', '\\H cannot be used inside a character class'); })()
          : `[^${horizontalWhitespace}]`;
      index++;
      continue;
    }
    if (next === 'v' || next === 'V') {
      const verticalWhitespace = '\\n\\x0B\\f\\r\\x85\\u2028\\u2029';
      result += next === 'v' ? (inCharacterClass ? verticalWhitespace : `[${verticalWhitespace}]`)
        : inCharacterClass ? (() => { throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', '\\V cannot be used inside a character class'); })()
          : `[^${verticalWhitespace}]`;
      index++;
      continue;
    }
    if ((next === 'A' || next === 'z' || next === 'Z') && !inCharacterClass) {
      result += next === 'A' ? '(?<![\\s\\S])'
        : next === 'z' ? '(?![\\s\\S])' : '(?=\\r?\\n?$)';
      index++;
      continue;
    }
    if ((next === 'p' || next === 'P') && source[index + 2] === '{') {
      const end = source.indexOf('}', index + 3);
      if (end < 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Unclosed Unicode property in regular expression');
      result += translateUnicodeProperty(source.slice(index + 3, end), next === 'P', inCharacterClass);
      index = end;
      continue;
    }
    if (['s', 'S', 'd', 'D', 'w', 'W'].includes(next)) {
      const classes: Readonly<Record<string, string>> = unicodeClasses
        ? {
          s: '\\p{White_Space}',
          d: '\\p{Nd}',
          w: '\\p{Alphabetic}\\p{Mn}\\p{Me}\\p{Nd}\\p{Pc}\\p{Join_Control}',
        }
        : {
          s: ' \\t\\n\\x0B\\f\\r',
          d: '0-9',
          w: 'A-Za-z0-9_',
        };
      const className = next.toLowerCase();
      const contents = classes[className]!;
      const negated = next !== className;
      if (inCharacterClass && negated) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `\\${next} cannot be used inside a character class`);
      }
      result += inCharacterClass ? contents : `[${negated ? '^' : ''}${contents}]`;
      index++;
      continue;
    }
    if (next === ' ' && !inCharacterClass) {
      result += '\\x20';
      index++;
      continue;
    }
    result += character + next;
    index++;
  }
  return result;
}

function translateUnicodeProperty(property: string, negated: boolean, inCharacterClass: boolean): string {
  const normalized = normalizeUnicodePropertyName(property);
  const blockName = normalized.startsWith('in') ? normalized.slice(2) : normalized;
  const block = UNICODE_BLOCK_RANGES.get(blockName);
  if (block !== undefined) {
    if (negated && inCharacterClass) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Negated Unicode block properties cannot be used inside a character class');
    }
    const range = `\\u{${block[0].toString(16)}}-\\u{${block[1].toString(16)}}`;
    return inCharacterClass ? range : `[${negated ? '^' : ''}${range}]`;
  }

  const separator = property.indexOf('=');
  let candidates: string[];
  if (separator >= 0) {
    const name = normalizeUnicodePropertyName(property.slice(0, separator));
    const value = normalizeUnicodePropertyName(property.slice(separator + 1));
    if (name === 'gc' || name === 'generalcategory') {
      const canonical = UNICODE_GENERAL_CATEGORY_ALIASES.get(value);
      candidates = canonical === undefined ? [] : [`General_Category=${canonical}`];
    } else if (name === 'sc' || name === 'script' || name === 'scx' || name === 'scriptextensions') {
      const canonical = UNICODE_SCRIPT_ALIASES.get(value);
      const scriptProperty = name === 'scx' || name === 'scriptextensions' ? 'Script_Extensions' : 'Script';
      candidates = canonical === undefined ? [] : [`${scriptProperty}=${canonical}`];
    } else {
      candidates = [];
    }
  } else {
    const category = UNICODE_GENERAL_CATEGORY_ALIASES.get(normalized);
    const script = UNICODE_SCRIPT_ALIASES.get(normalized);
    const binary = UNICODE_PROPERTY_ALIASES.get(normalized);
    candidates = [
      ...(category === undefined ? [] : [`General_Category=${category}`]),
      ...(script === undefined ? [] : [`Script=${script}`]),
      ...(binary === undefined ? [] : [binary]),
    ];
  }

  const supported = candidates.find(isJavaScriptUnicodeProperty);
  if (supported === undefined) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Unsupported Unicode property ${property}`);
  return `\\${negated ? 'P' : 'p'}{${supported}}`;
}

function normalizeUnicodePropertyName(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]/g, '');
}

function isJavaScriptUnicodeProperty(property: string): boolean {
  try {
    new RegExp(`\\p{${property}}`, 'u');
    return true;
  } catch {
    return false;
  }
}

function useNewlineOnlyMultilineAnchors(source: string): string {
  let result = '';
  let inCharacterClass = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (character === '\\') {
      result += character + (source[index + 1] ?? '');
      index++;
      continue;
    }
    if (character === '[') inCharacterClass = true;
    if (!inCharacterClass && character === '^') result += '(?:^|(?<=\\n))';
    else if (!inCharacterClass && character === '$') result += '(?=\\n|$)';
    else result += character;
    if (character === ']') inCharacterClass = false;
  }
  return result;
}

function quotePatternLiteral(value: string): string {
  return [...value].map((character) => /[.*+?^${}()|[\]\\]/.test(character) ? `\\${character}` : character).join('');
}
