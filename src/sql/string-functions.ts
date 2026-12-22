import { TrinoSqlError } from './errors.js';
const MAX_STRING_FUNCTION_SIZE = 2_147_483_647n;

export function padSqlString(
  source: string,
  targetLength: bigint,
  padding: string,
  side: 'left' | 'right',
): string {
  if (targetLength < 0n || targetLength > MAX_STRING_FUNCTION_SIZE) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Target length must be in the range [0..2147483647]');
  }
  if (padding.length === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Padding string must not be empty');

  const characters = [...source];
  const target = Number(targetLength);
  if (characters.length === target) return source;
  if (characters.length > target) return characters.slice(0, target).join('');

  const paddingCharacters = [...padding];
  const count = target - characters.length;
  const repeatedCount = Math.floor(count / paddingCharacters.length);
  const remainder = count % paddingCharacters.length;
  const repeatedPadding = padding.repeat(repeatedCount)
    + paddingCharacters.slice(0, remainder).join('');
  return side === 'left' ? repeatedPadding + source : source + repeatedPadding;
}

export function splitSqlString(source: string, delimiter: string, limit: bigint): readonly string[] {
  if (limit <= 0n) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Limit must be positive');
  if (limit > MAX_STRING_FUNCTION_SIZE) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Limit is too large');
  if (delimiter.length === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'The delimiter may not be the empty string');

  const parts: string[] = [];
  const maximumParts = Number(limit);
  let start = 0;
  while (parts.length + 1 < maximumParts && start < source.length) {
    const splitAt = source.indexOf(delimiter, start);
    if (splitAt < 0) break;
    parts.push(source.slice(start, splitAt));
    start = splitAt + delimiter.length;
  }
  parts.push(source.slice(start));
  return parts;
}

export function splitSqlStringPart(source: string, delimiter: string, index: bigint): string | null {
  if (index <= 0n) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Index must be greater than zero');
  if (delimiter.length === 0) {
    const characters = [...source];
    return index > BigInt(characters.length) ? null : characters[Number(index - 1n)] ?? null;
  }

  let part = 1n;
  let start = 0;
  while (part < index) {
    const splitAt = source.indexOf(delimiter, start);
    if (splitAt < 0) return null;
    start = splitAt + delimiter.length;
    part++;
  }
  const splitAt = source.indexOf(delimiter, start);
  return source.slice(start, splitAt < 0 ? source.length : splitAt);
}
