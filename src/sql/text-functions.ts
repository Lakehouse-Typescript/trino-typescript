import {
  characterTypeParameters, isArrayValue, isCharValue, isCharacterType, isIntegerType, varcharType,
  type TrinoType, type TrinoValue,
} from '../types.js';
import { arrayType, coerceNestedValue, mapType, parseComplexType } from './complex.js';
import { normalizeCharacterValue, simpleUnicodeTitleCase, trimCharPadding } from './characters.js';
import { TrinoSqlError } from './errors.js';
import { stemWord } from '../vendor/snowball.js';

const names = new Set([
  'chr', 'codepoint', 'normalize', 'to_utf8', 'from_utf8',
  'levenshtein_distance', 'hamming_distance', 'split_to_map', 'split_to_multimap',
  'title_case', 'translate', 'soundex', 'luhn_check', 'concat_ws', 'word_stem',
]);

export function isTextFunction(name: string): boolean {
  return names.has(name);
}

export function textFunctionType(name: string, types: readonly TrinoType[]): TrinoType {
  const unknown = (type: TrinoType | undefined) => type === 'unknown';
  const text = (type: TrinoType | undefined) => type !== undefined && (unknown(type) || isCharacterType(type));
  const integer = (type: TrinoType | undefined) => type !== undefined && (unknown(type) || isIntegerType(type));
  const fail = (): never => { throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`); };
  switch (name) {
    case 'word_stem': {
      const source = types[0], language = types[1];
      const languageLength = language === undefined ? undefined : characterTypeParameters(language)?.length;
      if (types.length < 1 || types.length > 2 || !text(source)
        || language !== undefined && language !== 'unknown' && (languageLength === undefined || languageLength > 2)) return fail();
      return varcharType(source === 'unknown' ? 0 : characterTypeParameters(source!)?.length);
    }
    case 'title_case': {
      const source = types[0];
      if (types.length !== 1 || !text(source)) return fail();
      return source === 'unknown' ? 'char(0)' : source!;
    }
    case 'translate':
      if (types.length !== 3 || !types.every(text)) return fail();
      return 'varchar';
    case 'soundex':
    case 'luhn_check':
      if (types.length !== 1 || !text(types[0])) return fail();
      return name === 'soundex' ? 'varchar(4)' : 'boolean';
    case 'concat_ws': {
      if (types.length === 0 || !text(types[0])) return fail();
      if (types.length === 2) {
        const descriptor = types[1] === undefined ? undefined : parseComplexType(types[1]);
        if (descriptor?.kind === 'array') {
          if (!text(descriptor.elementType)) return fail();
          return 'varchar';
        }
        if (types[1] === 'unknown' && types[0] !== 'unknown') {
          throw new TrinoSqlError('AMBIGUOUS_FUNCTION_CALL', 'Ambiguous function call: concat_ws');
        }
      }
      if (!types.slice(1).every(text)) return fail();
      return 'varchar';
    }
    case 'chr':
      if (types.length !== 1 || !integer(types[0])) return fail();
      return 'varchar(1)';
    case 'codepoint': {
      const source = types[0];
      const length = source === undefined ? undefined : characterTypeParameters(source)?.length;
      if (types.length !== 1 || !unknown(source) && (!text(source) || length === undefined || length > 1)) return fail();
      return 'integer';
    }
    case 'to_utf8':
      if (types.length !== 1 || !text(types[0])) return fail();
      return 'varbinary';
    case 'from_utf8':
      if (types.length !== 1 && types.length !== 2 || types[0] !== 'varbinary' && !unknown(types[0])
        || types.length === 2 && !text(types[1]) && !integer(types[1])) return fail();
      return 'varchar';
    case 'normalize':
      if (types.length !== 2 || !types.every(text)) return fail();
      return 'varchar';
    case 'levenshtein_distance':
    case 'hamming_distance':
      if (types.length !== 2 || !types.every(text)) return fail();
      return 'bigint';
    case 'split_to_map':
    case 'split_to_multimap':
      if (types.length !== 3 || !types.every(text)) return fail();
      return mapType('varchar', name === 'split_to_map' ? 'varchar' : arrayType('varchar'));
    default:
      return fail();
  }
}

export function evaluateTextFunction(
  name: string,
  args: readonly TrinoValue[],
  types?: readonly TrinoType[],
): TrinoValue {
  if (name === 'concat_ws') {
    if (args[0] === null) return null;
    if (args.length < 2) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'There must be two or more arguments');
    const separator = textValue(args[0]);
    const array = args.length === 2 && (isArrayValue(args[1]) || types?.[1] !== undefined
      && parseComplexType(types[1])?.kind === 'array');
    if (array && args[1] === null) return null;
    const values = array && isArrayValue(args[1]) ? args[1].values : args.slice(1);
    const parts: string[] = [];
    let length = 0;
    for (const value of values) {
      if (value === null) continue;
      const part = textValue(value);
      length += Buffer.byteLength(part) + (parts.length === 0 ? 0 : Buffer.byteLength(separator));
      if (length > 1024 * 1024) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Concatenated string is too large');
      parts.push(part);
    }
    return parts.join(separator);
  }
  if (args.some((value) => value === null)) return null;
  if (name === 'word_stem') {
    const language = args[1] === undefined ? 'en' : textValue(args[1]);
    const result = stemWord(language, textValue(args[0]));
    if (result === undefined) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Unknown stemmer language: ' + language);
    return result;
  }
  if (name === 'title_case') {
    const value = args[0];
    const result = simpleUnicodeTitleCase(isCharValue(value) ? value.value : textValue(value));
    return isCharValue(value) ? normalizeCharacterValue(result, value.type) : result;
  }
  if (name === 'luhn_check') return luhnCheck(textValue(args[0]));
  if (name === 'soundex') return soundex(textValue(args[0]));
  if (name === 'translate') {
    const from = [...textValue(args[1])];
    const to = [...textValue(args[2])];
    const translations = new Map<string, string>();
    for (const [index, character] of from.entries()) {
      if (!translations.has(character)) translations.set(character, to[index] ?? '');
    }
    return [...textValue(args[0])].map((character) => translations.get(character) ?? character).join('');
  }
  if (name === 'chr') {
    const value = integerValue(args[0]);
    if (value < 0n || value > 0x10ffffn || value >= 0xd800n && value <= 0xdfffn) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Not a valid Unicode code point: ' + value);
    }
    return String.fromCodePoint(Number(value));
  }
  if (name === 'from_utf8') {
    const bytes = args[0];
    if (!(bytes instanceof Uint8Array)) throw new Error('from_utf8 requires VARBINARY');
    let replacement = '\ufffd';
    const argument = args[1];
    if (typeof argument === 'bigint' || typeof argument === 'number') {
      const point = integerValue(argument);
      const narrowed = Number(BigInt.asIntN(32, point));
      if (point > 0x10ffffn || narrowed >= 0xd800 && narrowed <= 0xdfff) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid replacement character');
      }
      if (narrowed < 0 || narrowed > 0x10ffff) {
        if (bytes.some((byte) => byte >= 0x80)) {
          throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Invalid replacement code point');
        }
        return Buffer.from(bytes).toString('ascii');
      }
      replacement = String.fromCodePoint(narrowed);
    } else if (argument !== undefined) {
      replacement = textValue(argument);
      if ([...replacement].length > 1) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Replacement character string must empty or a single character');
      }
    }
    return decodeTrinoUtf8(bytes, replacement);
  }
  if (name === 'to_utf8') {
    const value = args[0];
    return new Uint8Array(Buffer.from(isCharValue(value) ? value.value : textValue(value), 'utf8'));
  }
  const source = textValue(args[0]);
  if (name === 'codepoint') {
    if ([...source].length !== 1) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Input string must be a single character string');
    return BigInt(source.codePointAt(0)!);
  }
  if (name === 'normalize') {
    const form = textValue(args[1]);
    if (form !== 'NFC' && form !== 'NFD' && form !== 'NFKC' && form !== 'NFKD') {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Normalization form must be one of [NFD, NFC, NFKD, NFKC]');
    }
    return source.normalize(form);
  }
  if (name === 'levenshtein_distance' || name === 'hamming_distance') {
    let left = [...source];
    let right = [...textValue(args[1])];
    if (name === 'hamming_distance') {
      if (left.length !== right.length) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'The input strings to hamming_distance function must have the same length');
      }
      return BigInt(left.reduce((count, character, index) => count + Number(character !== right[index]), 0));
    }
    if (left.length < right.length) [left, right] = [right, left];
    if (right.length === 0) return BigInt(left.length);
    if (left.length * (right.length - 1) > 1_000_000) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'The combined inputs for Levenshtein distance are too large');
    }
    const distances = new Uint32Array(right.length + 1);
    for (let index = 0; index <= right.length; index++) distances[index] = index;
    for (let row = 1; row <= left.length; row++) {
      let diagonal = distances[0]!;
      distances[0] = row;
      for (let column = 1; column <= right.length; column++) {
        const above = distances[column]!;
        distances[column] = left[row - 1] === right[column - 1] ? diagonal
          : Math.min(diagonal, above, distances[column - 1]!) + 1;
        diagonal = above;
      }
    }
    return BigInt(distances[right.length]!);
  }
  if (name === 'split_to_map' || name === 'split_to_multimap') {
    const entryDelimiter = textValue(args[1]);
    const keyDelimiter = textValue(args[2]);
    if (entryDelimiter.length === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'entryDelimiter is empty');
    if (keyDelimiter.length === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'keyValueDelimiter is empty');
    if (entryDelimiter === keyDelimiter) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'entryDelimiter and keyValueDelimiter must not be the same');
    }
    const entries = new Map<string, string[]>();
    let start = 0;
    while (start < source.length) {
      const end = source.indexOf(entryDelimiter, start);
      const pair = source.slice(start, end < 0 ? undefined : end);
      const separator = pair.indexOf(keyDelimiter);
      if (separator < 0 || pair.indexOf(keyDelimiter, separator + keyDelimiter.length) >= 0) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Key-value delimiter must appear exactly once in each entry. Bad input: '${pair}'`);
      }
      const key = pair.slice(0, separator);
      const value = pair.slice(separator + keyDelimiter.length);
      const previous = entries.get(key);
      if (previous === undefined) entries.set(key, [value]);
      else if (name === 'split_to_map') {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Duplicate keys (${key}) are not allowed`);
      } else previous.push(value);
      if (end < 0) break;
      start = end + entryDelimiter.length;
    }
    const values = [...entries].map(([key, items]) => [key, name === 'split_to_map' ? items[0]! : items] as const);
    return coerceNestedValue(values, mapType('varchar', name === 'split_to_map' ? 'varchar' : arrayType('varchar')));
  }
  throw new Error(`Unknown text function ${name}`);
}

function luhnCheck(source: string): boolean {
  if (source.length === 0) return false;
  let sum = 0;
  let double = false;
  for (let index = source.length - 1; index >= 0; index--) {
    let digit = source.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Input contains non-digit character');
    if (double) digit *= 2;
    if (digit > 9) digit -= 9;
    sum = (sum + digit) | 0;
    double = !double;
  }
  return sum % 10 === 0;
}

function soundex(source: string): string {
  const mapping = '01230120022455012623010202';
  const letters = source.split('').filter((character) => /\p{L}/u.test(character)).join('').toUpperCase();
  if (letters.length === 0) return '';
  const code = (character: string): string => {
    const index = character.charCodeAt(0) - 65;
    if (index < 0 || index >= mapping.length) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `The character is not mapped: ${character} (index=${index})`);
    }
    return mapping[index]!;
  };
  const result = [letters[0]!];
  let previous = code(letters[0]!);
  for (let index = 1; index < letters.length && result.length < 4; index++) {
    const character = letters[index]!;
    if (character === 'H' || character === 'W') continue;
    const digit = code(character);
    if (digit !== '0' && digit !== previous) result.push(digit);
    previous = digit;
  }
  return result.join('').padEnd(4, '0');
}

function textValue(value: TrinoValue | undefined): string {
  if (typeof value === 'string') return value;
  if (isCharValue(value)) return trimCharPadding(value.value);
  throw new Error('Expected a VARCHAR value');
}

function integerValue(value: TrinoValue | undefined): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Expected an integer value');
}

// Trino's UTF-8 repair consumes the full malformed sequence when possible.
function decodeTrinoUtf8(bytes: Uint8Array, replacement: string): string {
  let result = '';
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index]!;
    if (first < 0x80) {
      result += String.fromCharCode(first);
      index++;
      continue;
    }
    const length = first < 0xc0 || first >= 0xfe ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3
      : first < 0xf8 ? 4 : first < 0xfc ? 5 : 6;
    let consumed = 1;
    while (consumed < length && (bytes[index + consumed] ?? 0) >= 0x80
      && bytes[index + consumed]! <= 0xbf) consumed++;
    let point = first & (0x7f >> length);
    if (length >= 2 && length <= 4 && consumed === length) {
      for (let offset = 1; offset < length; offset++) point = point << 6 | bytes[index + offset]! & 0x3f;
      const minimum = length === 2 ? 0x80 : length === 3 ? 0x800 : 0x10000;
      if (point >= minimum && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)) {
        result += String.fromCodePoint(point);
        index += consumed;
        continue;
      }
    }
    result += replacement;
    index += consumed;
  }
  return result;
}
