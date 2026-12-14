export type TokenKind = 'identifier' | 'quotedIdentifier' | 'number' | 'string' | 'symbol' | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly position: number;
}

export class SqlParseError extends Error {
  constructor(message: string, readonly position: number) {
    super(`${message} at position ${position}`);
    this.name = 'SqlParseError';
  }
}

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
