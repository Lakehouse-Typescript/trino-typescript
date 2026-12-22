import {
  isArrayValue,
  isCharValue,
  isIntervalValue,
  isJsonValue,
  isMapValue,
  isRowValue,
  isTemporalValue,
  type ArrayValue,
  type MapValue,
  type RowValue,
} from '../types.js';
import { jsonFormat, parseJsonText } from '../sql/json.js';

const bigintTag = '$trinoBigInt';
const mapTag = '$trinoMap';
const bytesTag = '$trinoBytes';
const temporalTag = '$trinoTemporal';
const intervalTag = '$trinoInterval';
const jsonTag = '$trinoJson';
const complexTag = '$trinoComplex';
const charTag = '$trinoChar';
const floatTag = '$trinoFloat';

export function stringifyProtocolJson(value: unknown): string {
  return JSON.stringify(value, (_key, current: unknown) => {
    if (typeof current === 'bigint') return { [bigintTag]: current.toString() };
    if (typeof current === 'number' && (!Number.isFinite(current) || Object.is(current, -0))) {
      return { [floatTag]: Object.is(current, -0) ? '-0' : String(current) };
    }
    if (current instanceof Map) return { [mapTag]: [...current.entries()] };
    if (current instanceof Uint8Array) {
      return { [bytesTag]: Buffer.from(current).toString('base64') };
    }
    if (isTemporalValue(current)) {
      return { [temporalTag]: { type: current.type, value: current.value, ...(current.timeZone === undefined ? {} : { timeZone: current.timeZone }) } };
    }
    if (isIntervalValue(current)) {
      return { [intervalTag]: { type: current.type, value: current.value.toString() } };
    }
    if (isJsonValue(current)) return { [jsonTag]: jsonFormat(current) };
    if (isCharValue(current)) return { [charTag]: { type: current.type, value: current.value } };
    if (isArrayValue(current)) {
      return { [complexTag]: { tag: 'array', type: current.type, values: current.values } };
    }
    if (isMapValue(current)) {
      return { [complexTag]: { tag: 'map', type: current.type, entries: current.entries } };
    }
    if (isRowValue(current)) {
      return { [complexTag]: { tag: 'row', type: current.type, values: current.values } };
    }
    return current;
  });
}

export function parseProtocolJson<T>(value: string): T {
  return JSON.parse(value, (_key, current: unknown) => {
    if (current !== null && typeof current === 'object' && Object.keys(current).length === 1 && floatTag in current) {
      const value = (current as Record<string, unknown>)[floatTag];
      if (value === '-0') return -0;
      if (value === 'NaN') return NaN;
      if (value === 'Infinity') return Infinity;
      if (value === '-Infinity') return -Infinity;
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && jsonTag in current
    ) {
      const jsonText = (current as Record<string, unknown>)[jsonTag];
      if (typeof jsonText === 'string') return parseJsonText(jsonText);
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && charTag in current
    ) {
      const character = (current as Record<string, unknown>)[charTag] as Record<string, unknown>;
      if (typeof character.type === 'string' && typeof character.value === 'string') {
        return { kind: 'char', type: character.type, value: character.value };
      }
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && intervalTag in current
    ) {
      const interval = (current as Record<string, unknown>)[intervalTag] as Record<string, unknown>;
      if (typeof interval.type === 'string' && typeof interval.value === 'string') {
        return { kind: 'interval', type: interval.type, value: BigInt(interval.value) };
      }
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && complexTag in current
    ) {
      const complex = (current as Record<string, unknown>)[complexTag] as Record<string, unknown>;
      const kind = complex.tag ?? complex.kind;
      if (kind === 'array' && typeof complex.type === 'string' && Array.isArray(complex.values)) {
        return {
          kind: 'array',
          type: complex.type as ArrayValue['type'],
          values: complex.values as ArrayValue['values'],
        } satisfies ArrayValue;
      }
      if (kind === 'map' && typeof complex.type === 'string' && Array.isArray(complex.entries)) {
        return {
          kind: 'map',
          type: complex.type as MapValue['type'],
          entries: complex.entries as MapValue['entries'],
        } satisfies MapValue;
      }
      if (kind === 'row' && typeof complex.type === 'string' && Array.isArray(complex.values)) {
        return {
          kind: 'row',
          type: complex.type as RowValue['type'],
          values: complex.values as RowValue['values'],
        } satisfies RowValue;
      }
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && temporalTag in current
    ) {
      const temporal = (current as Record<string, unknown>)[temporalTag] as Record<string, unknown>;
      return {
        kind: 'temporal',
        type: temporal.type,
        value: temporal.value,
        ...(typeof temporal.timeZone === 'string' ? { timeZone: temporal.timeZone } : {}),
      };
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && bigintTag in current
    ) {
      return BigInt(String((current as Record<string, unknown>)[bigintTag]));
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && Array.isArray((current as Record<string, unknown>)[mapTag])
    ) {
      return new Map((current as Record<string, unknown>)[mapTag] as [unknown, unknown][]);
    }
    if (
      current !== null
      && typeof current === 'object'
      && Object.keys(current).length === 1
      && typeof (current as Record<string, unknown>)[bytesTag] === 'string'
    ) {
      return new Uint8Array(Buffer.from((current as Record<string, unknown>)[bytesTag] as string, 'base64'));
    }
    return current;
  }) as T;
}
