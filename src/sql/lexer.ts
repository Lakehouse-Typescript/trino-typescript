import { SqlParseError } from '../error-definitions.js';
export type TokenKind = 'identifier' | 'quotedIdentifier' | 'number' | 'string' | 'symbol' | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly position: number;
}

export { SqlParseError } from '../error-definitions.js';

export function tokenize(sql: string): readonly Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < sql.length) {
    const character = sql[index] ?? '';
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    if (sql.startsWith('--', index)) {
      index = skipLine(sql, index + 2);
      continue;
    }
    if (sql.startsWith('/*', index)) {
      const end = sql.indexOf('*/', index + 2);
      if (end < 0) throw new SqlParseError('Unterminated block comment', index);
      index = end + 2;
      continue;
    }
    const start = index;
    if ((character === 'U' || character === 'u') && sql.startsWith("&'", index + 1)) {
      const parsed = readUnicodeString(sql, index);
      tokens.push({ kind: 'string', value: parsed.value, position: start });
      index = parsed.next;
      continue;
    }
    if (character === "'") {
      const parsed = readQuoted(sql, index + 1, "'", "'");
      tokens.push({ kind: 'string', value: parsed.value, position: start });
      index = parsed.next;
      continue;
    }
    if (character === '"') {
      const parsed = readQuoted(sql, index + 1, '"', '"');
      tokens.push({ kind: 'quotedIdentifier', value: parsed.value, position: start });
      index = parsed.next;
      continue;
    }
    if (isIdentifierStart(character)) {
      index++;
      while (index < sql.length && isIdentifierPart(sql[index] ?? '')) index++;
      tokens.push({ kind: 'identifier', value: sql.slice(start, index), position: start });
      continue;
    }
    if (/[0-9]/.test(character) || (character === '.' && /[0-9]/.test(sql[index + 1] ?? ''))) {
      index = readNumber(sql, index);
      tokens.push({ kind: 'number', value: sql.slice(start, index), position: start });
      continue;
    }
    const operator = ['<=', '>=', '<>', '!=', '||', '->', '=>'].find((candidate) => sql.startsWith(candidate, index));
    if (operator !== undefined) {
      tokens.push({ kind: 'symbol', value: operator, position: start });
      index += operator.length;
      continue;
    }
    if ('(),.;[]*+-/%=<>?:{}^$@|'.includes(character)) {
      tokens.push({ kind: 'symbol', value: character, position: start });
      index++;
      continue;
    }
    throw new SqlParseError(`Unexpected character ${JSON.stringify(character)}`, index);
  }
  tokens.push({ kind: 'eof', value: '', position: sql.length });
  return tokens;
}

function readUnicodeString(sql: string, start: number): { value: string; next: number } {
  const literal = readQuoted(sql, start + 3, "'", "'");
  let next = literal.next;
  let escape = '\\';
  const clause = skipTrivia(sql, next);
  if (/^UESCAPE(?![A-Za-z0-9_$])/i.test(sql.slice(clause))) {
    const quote = skipTrivia(sql, clause + 'UESCAPE'.length);
    if (sql[quote] !== "'") throw new SqlParseError('Expected Unicode escape character', quote);
    const parsed = readQuoted(sql, quote + 1, "'", "'");
    escape = parsed.value;
    if (escape.length !== 1 || !/^[\x21-\x7e]$/.test(escape) || /[0-9a-f+"'"]/i.test(escape)) {
      throw new SqlParseError('Invalid Unicode escape character: ' + escape, start);
    }
    next = parsed.next;
  }
  let value = '';
  for (let index = 0; index < literal.value.length;) {
    const character = literal.value[index++]!;
    if (character !== escape) {
      value += character;
      continue;
    }
    if (literal.value[index] === escape) {
      value += escape;
      index++;
      continue;
    }
    const extended = literal.value[index] === '+';
    if (extended) index++;
    const length = extended ? 6 : 4;
    const digits = literal.value.slice(index, index + length);
    if (digits.length !== length || !/^[0-9a-f]+$/i.test(digits)) {
      throw new SqlParseError('Incomplete Unicode escape sequence', start);
    }
    const codePoint = Number.parseInt(digits, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new SqlParseError('Invalid escaped character: ' + digits, start);
    }
    value += String.fromCodePoint(codePoint);
    index += length;
  }
  return { value, next };
}

function skipTrivia(sql: string, start: number): number {
  let index = start;
  while (index < sql.length) {
    if (/\s/.test(sql[index] ?? '')) index++;
    else if (sql.startsWith('--', index)) index = skipLine(sql, index + 2);
    else if (sql.startsWith('/*', index)) {
      const end = sql.indexOf('*/', index + 2);
      if (end < 0) throw new SqlParseError('Unterminated block comment', index);
      index = end + 2;
    } else break;
  }
  return index;
}

export function replaceSqlParameterMarkers(sql: string, replacement: string): string {
  const markers = tokenize(sql).filter((token) => token.kind === 'symbol' && token.value === '?');
  return replaceSqlParametersAt(sql, markers, () => replacement);
}

export function bindSqlParameters(sql: string, values: readonly string[], statementName = 'Prepared statement'): string {
  const markers = tokenize(sql).filter((token) => token.kind === 'symbol' && token.value === '?');
  if (markers.length !== values.length) {
    throw new Error(`${statementName} expects ${markers.length} parameter values, but ${values.length} were supplied`);
  }
  return replaceSqlParametersAt(sql, markers, (index) => `(${values[index] ?? ''})`);
}

function replaceSqlParametersAt(
  sql: string,
  markers: readonly Token[],
  replacementAt: (index: number) => string,
): string {
  let result = '';
  let offset = 0;
  markers.forEach((marker, index) => {
    result += sql.slice(offset, marker.position) + replacementAt(index);
    offset = marker.position + marker.value.length;
  });
  return result + sql.slice(offset);
}

function skipLine(sql: string, start: number): number {
  let index = start;
  while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') index++;
  return index;
}

function readQuoted(
  sql: string,
  start: number,
  delimiter: string,
  escapedDelimiter: string,
): { value: string; next: number } {
  let value = '';
  let index = start;
  while (index < sql.length) {
    const character = sql[index] ?? '';
    if (character === delimiter) {
      if (sql[index + 1] === escapedDelimiter) {
        value += delimiter;
        index += 2;
      } else {
        return { value, next: index + 1 };
      }
    } else {
      value += character;
      index++;
    }
  }
  throw new SqlParseError(`Unterminated ${delimiter === "'" ? 'string' : 'quoted identifier'}`, start - 1);
}

function readNumber(sql: string, start: number): number {
  let index = start;
  if (sql[index] === '.') index++;
  while (/[0-9]/.test(sql[index] ?? '')) index++;
  if (sql[index] === '.') {
    index++;
    while (/[0-9]/.test(sql[index] ?? '')) index++;
  }
  if (/[eE]/.test(sql[index] ?? '')) {
    const exponentStart = index++;
    if (sql[index] === '+' || sql[index] === '-') index++;
    const digitsStart = index;
    while (/[0-9]/.test(sql[index] ?? '')) index++;
    if (digitsStart === index) throw new SqlParseError('Malformed numeric literal', exponentStart);
  }
  return index;
}

function isIdentifierStart(character: string): boolean {
  return /[A-Za-z_]/.test(character);
}

function isIdentifierPart(character: string): boolean {
  return /[A-Za-z0-9_$]/.test(character);
}
