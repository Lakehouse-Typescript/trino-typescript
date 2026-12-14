import {
  characterTypeParameters,
  isCharValue,
  type CharTrinoType,
  type TrinoType,
  type TrinoValue,
} from '../types.js';

export const MAX_CHAR_LENGTH = 65_536;
export const MAX_VARCHAR_LENGTH = 2_147_483_646;

export function codePointLength(value: string): number {
  return [...value].length;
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
