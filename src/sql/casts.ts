import {
  characterTypeParameters,
  decimalTypeParameters,
  isIntegerType,
  quantileDigestValueType,
  type TrinoType,
} from '../types.js';
import { parseComplexType } from './complex.js';
import { intervalTypeParameters } from './interval.js';
import { temporalTypeParameters } from './temporal.js';
import { canCastVariantType } from './variant-casts.js';

function numeric(type: TrinoType): boolean {
  return isIntegerType(type) || type === 'real' || type === 'double' || type === 'number'
    || decimalTypeParameters(type) !== undefined;
}

function character(type: TrinoType): 'char' | 'varchar' | undefined {
  return characterTypeParameters(type)?.kind;
}

function jsonKey(type: TrinoType): boolean {
  return type === 'boolean' || isIntegerType(type) || type === 'real' || type === 'double'
    || decimalTypeParameters(type) !== undefined || character(type) === 'varchar';
}

export function canEncodeJson(type: TrinoType): boolean {
  const complex = parseComplexType(type);
  if (complex?.kind === 'array') return canEncodeJson(complex.elementType);
  if (complex?.kind === 'row') return complex.fields.every((field) => canEncodeJson(field.type));
  if (complex?.kind === 'map') {
    return (complex.keyType === 'unknown' || jsonKey(complex.keyType)) && canEncodeJson(complex.valueType);
  }
  const temporal = temporalTypeParameters(type);
  return numeric(type) || type === 'boolean' || type === 'json' || type === 'unknown'
    || character(type) === 'varchar' || temporal?.kind === 'date'
    || temporal?.kind === 'timestamp' && !temporal.withTimeZone;
}

export function canDecodeJson(type: TrinoType): boolean {
  const complex = parseComplexType(type);
  if (complex?.kind === 'array') return canDecodeJson(complex.elementType);
  if (complex?.kind === 'row') return complex.fields.every((field) => canDecodeJson(field.type));
  if (complex?.kind === 'map') return jsonKey(complex.keyType) && canDecodeJson(complex.valueType);
  return numeric(type) || type === 'boolean' || type === 'json' || character(type) === 'varchar';
}

function canCastJsonValue(type: TrinoType, fromJson: boolean): boolean {
  const complex = parseComplexType(type);
  if (complex?.kind === 'array') return canCastJsonValue(complex.elementType, fromJson);
  if (complex?.kind === 'row') return complex.fields.every((field) => canCastJsonValue(field.type, fromJson));
  if (complex?.kind === 'map') {
    const key = fromJson
      ? canCastType('varchar', complex.keyType)
      : canCastType(complex.keyType, 'varchar');
    return key && canCastJsonValue(complex.valueType, fromJson);
  }
  if (numeric(type) || type === 'boolean' || type === 'json' || type === 'unknown'
    || character(type) === 'varchar' || type === 'date') return true;
  const temporal = temporalTypeParameters(type);
  return temporal !== undefined && !temporal.withTimeZone
    && !fromJson && temporal.kind === 'timestamp';
}

function canCastFromVariant(type: TrinoType, nested = false): boolean {
  const complex = parseComplexType(type);
  if (complex?.kind === 'array') return canCastFromVariant(complex.elementType, true);
  if (complex?.kind === 'map') return character(complex.keyType) === 'varchar' && canCastFromVariant(complex.valueType, true);
  if (complex?.kind === 'row') {
    return nested ? complex.fields.every((field) => canCastFromVariant(field.type, true)) : canCastVariantType(type);
  }
  const text = characterTypeParameters(type);
  if (text?.kind === 'varchar') return text.length === undefined || text.length === 2_147_483_647;
  return canCastVariantType(type);
}

export function canCastType(source: TrinoType, target: TrinoType): boolean {
  if (source === target || source === 'unknown') return true;
  if (source === 'variant') return canCastFromVariant(target);
  if (target === 'variant') return canCastVariantType(source);
  if (source === 'color' || target === 'color') return false;
  if (source === 'kdbtree' || target === 'kdbtree') return target === 'kdbtree' && character(source) === 'varchar';
  if (source === 'geometry' || source === 'sphericalgeography' || target === 'geometry' || target === 'sphericalgeography') return false;
  if (quantileDigestValueType(source) !== undefined || quantileDigestValueType(target) !== undefined) {
    return source === 'varbinary' && quantileDigestValueType(target) !== undefined
      || quantileDigestValueType(source) !== undefined && target === 'varbinary';
  }
  if (source === 'setdigest' || target === 'setdigest') {
    return source === 'varbinary' && target === 'setdigest'
      || source === 'setdigest' && (target === 'varbinary' || target === 'hyperloglog');
  }
  if (source === 'tdigest' || target === 'tdigest') {
    return source === 'varbinary' && target === 'tdigest' || source === 'tdigest' && target === 'varbinary';
  }
  if (source === 'hyperloglog' || source === 'p4hyperloglog'
    || target === 'hyperloglog' || target === 'p4hyperloglog') {
    return source === 'varbinary' && target === 'hyperloglog'
      || source === 'hyperloglog' && (target === 'varbinary' || target === 'p4hyperloglog')
      || source === 'p4hyperloglog' && target === 'hyperloglog';
  }
  if (target === 'json') return canCastJsonValue(source, false);
  if (source === 'json') {
    const temporal = temporalTypeParameters(target);
    return temporal?.kind === 'time' && !temporal.withTimeZone || canCastJsonValue(target, true);
  }
  const from = parseComplexType(source);
  const to = parseComplexType(target);
  if (from !== undefined || to !== undefined) {
    if (from?.kind === 'array' && to?.kind === 'array') return canCastType(from.elementType, to.elementType);
    if (from?.kind === 'map' && to?.kind === 'map') {
      return canCastType(from.keyType, to.keyType) && canCastType(from.valueType, to.valueType);
    }
    if (from?.kind === 'row' && to?.kind === 'row') {
      return from.fields.length === to.fields.length
        && from.fields.every((field, index) => canCastType(field.type, to.fields[index]!.type));
    }
    return false;
  }
  const sourceCharacter = character(source);
  const targetCharacter = character(target);
  if (targetCharacter === 'varchar') return source !== 'varbinary';
  if (targetCharacter === 'char') return sourceCharacter !== undefined;
  if (sourceCharacter === 'varchar') {
    return numeric(target) || target === 'boolean' || target === 'uuid' || target === 'varbinary'
      || temporalTypeParameters(target) !== undefined || intervalTypeParameters(target) !== undefined;
  }
  if (sourceCharacter === 'char') {
    const temporal = temporalTypeParameters(target);
    return (numeric(target) && decimalTypeParameters(target) === undefined) || target === 'boolean'
      || target === 'varbinary' || temporal?.kind === 'date' || temporal?.kind === 'timestamp';
  }
  if (numeric(source)) {
    return numeric(target) || target === 'boolean' && source !== 'number';
  }
  if (source === 'boolean') return numeric(target) || target === 'boolean';
  if (source === 'uuid') return target === 'varbinary' || target === 'uuid';
  if (source === 'varbinary') return target === 'uuid' || target === 'varbinary';
  const sourceTemporal = temporalTypeParameters(source);
  const targetTemporal = temporalTypeParameters(target);
  if (sourceTemporal !== undefined && targetTemporal !== undefined) {
    if (sourceTemporal.kind === 'date') return targetTemporal.kind === 'timestamp';
    if (sourceTemporal.kind === 'time') return targetTemporal.kind === 'time' || targetTemporal.kind === 'timestamp';
    return true;
  }
  const sourceInterval = intervalTypeParameters(source);
  const targetInterval = intervalTypeParameters(target);
  return sourceInterval !== undefined && targetInterval !== undefined && sourceInterval.family === targetInterval.family;
}
