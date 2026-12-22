import { createDecimalValue } from './decimal.js';
import { TrinoSqlError } from './errors.js';
import type { DecimalValue } from '../types.js';

const unitPowers: Readonly<Record<string, number>> = {
  B: 0, kB: 1, MB: 2, GB: 3, TB: 4, PB: 5, EB: 6, ZB: 7, YB: 8,
};

function decimalDigit(character: string): string | undefined {
  if (!/\p{Decimal_Number}/u.test(character)) return undefined;
  const point = character.charCodeAt(0);
  let start = point;
  while (start > 0 && /\p{Decimal_Number}/u.test(String.fromCharCode(start - 1))) start--;
  return String((point - start) % 10);
}

export function parseDataSize(input: string): DecimalValue {
  let value = '';
  let position = 0;
  for (; position < input.length; position++) {
    const character = input[position]!;
    const digit = decimalDigit(character);
    if (digit !== undefined) value += digit;
    else if (character === '.') value += character;
    else break;
  }
  const unit = input.slice(position);
  const power = Object.hasOwn(unitPowers, unit) ? unitPowers[unit] : undefined;
  if (power === undefined || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Invalid data size: '${input}'`);
  }
  const [whole = '', fraction = ''] = value.split('.');
  const significant = whole.replace(/^0+/, '');
  if (significant.length > 39) throw new Error('Decimal overflow');
  const factor = 1n << BigInt(power * 10);
  // The largest unit is 2^80 bytes, so 80 fractional digits determine the integer result.
  const fractional = fraction.slice(0, 80);
  const bytes = BigInt(significant || '0') * factor
    + BigInt(fractional || '0') * factor / (10n ** BigInt(fractional.length));
  if (bytes >= 1n << 127n) throw new Error('Decimal overflow');
  return createDecimalValue(bytes, 38, 0);
}
