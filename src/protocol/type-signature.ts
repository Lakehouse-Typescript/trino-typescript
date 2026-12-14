import { parseComplexType } from '../sql/complex.js';
import { intervalTypeParameters } from '../sql/interval.js';
import { temporalTypeParameters } from '../sql/temporal.js';
import { characterTypeParameters, decimalTypeParameters, type TrinoType } from '../types.js';

export interface ClientTypeSignature {
  readonly rawType: string;
  readonly arguments: readonly ClientTypeSignatureParameter[];
}

type ClientTypeSignatureParameter =
  | { readonly kind: 'TYPE'; readonly value: ClientTypeSignature }
  | {
      readonly kind: 'NAMED_TYPE';
      readonly value: {
        readonly fieldName?: { readonly name: string };
        readonly typeSignature: ClientTypeSignature;
      };
    }
  | { readonly kind: 'LONG'; readonly value: number };

export interface ClientTypeCapabilities {
  readonly parametricDateTime?: boolean;
  readonly parametricInterval?: boolean;
}

const intervalUnitCodes = {
  year: 0,
  month: 1,
  day: 2,
  hour: 3,
  minute: 4,
  second: 5,
} as const;

export function clientTypeSignature(
  type: TrinoType,
  capabilities: ClientTypeCapabilities = {},
): ClientTypeSignature {
  const character = characterTypeParameters(type);
  if (character !== undefined) {
    return {
      rawType: character.kind,
      arguments: [longParameter(character.length ?? 2_147_483_647)],
    };
  }

  const decimal = decimalTypeParameters(type);
  if (decimal !== undefined) {
    return {
      rawType: 'decimal',
      arguments: [longParameter(decimal.precision), longParameter(decimal.scale)],
    };
  }

  const temporal = temporalTypeParameters(type);
  if (temporal !== undefined) {
    const rawType = temporal.kind === 'date'
      ? 'date'
      : temporal.kind === 'time'
        ? temporal.withTimeZone ? 'time with time zone' : 'time'
        : temporal.withTimeZone ? 'timestamp with time zone' : 'timestamp';
    return {
      rawType,
      arguments: capabilities.parametricDateTime && temporal.kind !== 'date'
        ? [longParameter(temporal.precision)]
        : [],
    };
  }

  const interval = intervalTypeParameters(type);
  if (interval !== undefined) {
    const rawType = interval.family === 'yearMonth' ? 'interval year to month' : 'interval day to second';
    if (!capabilities.parametricInterval) return { rawType, arguments: [] };
    return {
      rawType,
      arguments: [
        longParameter(intervalUnitCodes[interval.startUnit]),
        longParameter(intervalUnitCodes[interval.endUnit]),
        longParameter(interval.leadingPrecision),
        ...(interval.explicitFractionalSecondPrecision
          ? [longParameter(interval.fractionalSecondPrecision)]
          : []),
      ],
    };
  }

  const complex = parseComplexType(type);
  if (complex?.kind === 'array') {
    return {
      rawType: 'array',
      arguments: [typeParameter(clientTypeSignature(complex.elementType, capabilities))],
    };
  }
  if (complex?.kind === 'map') {
    return {
      rawType: 'map',
      arguments: [
        typeParameter(clientTypeSignature(complex.keyType, capabilities)),
        typeParameter(clientTypeSignature(complex.valueType, capabilities)),
      ],
    };
  }
  if (complex?.kind === 'row') {
    return {
      rawType: 'row',
      arguments: complex.fields.map((field): ClientTypeSignatureParameter => ({
        kind: 'NAMED_TYPE',
        value: {
          ...(field.name === undefined ? {} : { fieldName: { name: field.name } }),
          typeSignature: clientTypeSignature(field.type, capabilities),
        },
      })),
    };
  }

  return { rawType: type.toLowerCase(), arguments: [] };
}

function typeParameter(value: ClientTypeSignature): ClientTypeSignatureParameter {
  return { kind: 'TYPE', value };
}

function longParameter(value: number): ClientTypeSignatureParameter {
  return { kind: 'LONG', value };
}
