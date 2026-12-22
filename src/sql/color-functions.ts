import {
  characterTypeParameters, decimalTypeParameters, isCharValue, isCharacterType, isColorValue, isDecimalValue,
  isIntegerType, varcharType, type ColorValue, type TrinoType, type TrinoValue,
} from '../types.js';
import { MAX_VARCHAR_LENGTH, trimCharPadding } from './characters.js';
import { decimalToString } from './decimal.js';
import { TrinoSqlError } from './errors.js';
import { formatFloatingPointKey } from './floating-point.js';

const systemColors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;
const names = new Set(['color', 'rgb', 'render', 'bar']);
const f = Math.fround;
const reset = '\x1b[0m';

export function isColorFunction(name: string): boolean {
  return names.has(name.toLowerCase());
}

function numeric(type: TrinoType): boolean {
  return type === 'unknown' || type === 'double' || type === 'real' || isIntegerType(type)
    || decimalTypeParameters(type) !== undefined;
}

function integer(type: TrinoType): boolean {
  return type === 'unknown' || isIntegerType(type);
}

export function colorFunctionType(name: string, types: readonly TrinoType[]): TrinoType {
  const fail = (): never => { throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for ' + name); };
  const color = (type: TrinoType): boolean => type === 'color' || type === 'unknown';
  if (name === 'rgb') return types.length === 3 && types.every(integer) ? 'color' : fail();
  if (name === 'color') {
    if (types.length === 1 && (types[0] === 'unknown' || isCharacterType(types[0]!))) return 'color';
    if (types.length === 3 && numeric(types[0]!) && color(types[1]!) && color(types[2]!)) return 'color';
    if (types.length === 5 && types.slice(0, 3).every(numeric) && types.slice(3).every(color)) return 'color';
    return fail();
  }
  if (name === 'bar') {
    if ((types.length === 2 || types.length === 4) && numeric(types[0]!) && integer(types[1]!)
      && types.slice(2).every(color)) return 'varchar';
    return fail();
  }
  if (name === 'render') {
    if (types.length === 1 && (types[0] === 'boolean' || types[0] === 'unknown')) return 'varchar(16)';
    if (types.length !== 2 || !color(types[1]!)) return fail();
    const value = types[0]!;
    if (value === 'unknown') throw new TrinoSqlError('AMBIGUOUS_FUNCTION_CALL', 'Could not choose a best candidate for render');
    if (isCharacterType(value)) {
      const length = characterTypeParameters(value)?.length;
      return length === undefined ? 'varchar' : varcharType(Math.min(MAX_VARCHAR_LENGTH, length + 15));
    }
    if (isIntegerType(value)) return 'varchar(35)';
    if (numeric(value)) return 'varchar(41)';
    return fail();
  }
  return fail();
}

function invalid(message: string): never {
  throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', message);
}

function number(value: TrinoValue | undefined): number {
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value);
  if (isDecimalValue(value)) return Number(decimalToString(value));
  return NaN;
}

function colorValue(value: number): ColorValue {
  return { kind: 'color', value };
}

function encoded(value: TrinoValue | undefined): number {
  if (!isColorValue(value)) throw new Error('Expected a color');
  return value.value;
}

function string(value: TrinoValue | undefined): string {
  if (typeof value === 'string') return value;
  if (isCharValue(value)) return trimCharPadding(value.value);
  throw new Error('Expected a string');
}

export function colorText(value: number): string {
  return value < 0 ? systemColors[-value - 1]! : '#' + value.toString(16).padStart(6, '0');
}

function parseColor(value: string): ColorValue {
  if (/^#[0-9a-f]{3}$/i.test(value)) {
    const [red, green, blue] = [...value.slice(1)].map((part) => parseInt(part + part, 16));
    return colorValue((red! << 16) | (green! << 8) | blue!);
  }
  const index = systemColors.findIndex((name) => name === value.toLowerCase());
  if (index < 0) return invalid("Invalid color: '" + value + "'");
  return colorValue(-index - 1);
}

function rgb(red: number, green: number, blue: number): number {
  for (const [name, value] of [['red', red], ['green', green], ['blue', blue]] as const) {
    if (!(value >= 0 && value <= 255)) invalid(name + ' must be between 0 and 255');
  }
  return (red << 16) | (green << 8) | blue;
}

function hsb(color: number): readonly [number, number, number] {
  if (color < 0) return invalid('color is not a valid rgb value');
  const red = (color >>> 16) & 255, green = (color >>> 8) & 255, blue = color & 255;
  const max = Math.max(red, green, blue), min = Math.min(red, green, blue);
  const brightness = f(max / 255);
  const saturation = max === 0 ? 0 : f((max - min) / max);
  let hue = 0;
  if (saturation !== 0) {
    const redc = f((max - red) / (max - min));
    const greenc = f((max - green) / (max - min));
    const bluec = f((max - blue) / (max - min));
    hue = red === max ? f(bluec - greenc) : green === max ? f(f(2 + redc) - bluec) : f(f(4 + greenc) - redc);
    hue = f(hue / 6);
    if (hue < 0) hue = f(hue + 1);
  }
  return [hue, saturation, brightness];
}

function toRgb(hue: number, saturation: number, brightness: number): number {
  let red = 0, green = 0, blue = 0;
  if (saturation === 0) red = green = blue = brightness;
  else {
    const h = f(f(hue - f(Math.floor(hue))) * 6);
    const fraction = f(h - f(Math.floor(h)));
    const p = f(brightness * f(1 - saturation));
    const q = f(brightness * f(1 - f(saturation * fraction)));
    const t = f(brightness * f(1 - f(saturation * f(1 - fraction))));
    switch (Number.isNaN(h) ? 0 : Math.trunc(h)) {
      case 0: red = brightness; green = t; blue = p; break;
      case 1: red = q; green = brightness; blue = p; break;
      case 2: red = p; green = brightness; blue = t; break;
      case 3: red = p; green = q; blue = brightness; break;
      case 4: red = t; green = p; blue = brightness; break;
      case 5: red = brightness; green = p; blue = q; break;
    }
  }
  const channel = (value: number): number => Math.trunc(f(f(value * 255) + 0.5)) || 0;
  return ((channel(red) << 16) | (channel(green) << 8) | channel(blue)) & 0xffffff;
}

function interpolate(fraction: number, low: number, high: number): number {
  const a = hsb(low), b = hsb(high);
  const component = (index: number): number => f(f(f(fraction) * f(b[index]! - a[index]!)) + a[index]!);
  return toRgb(component(0), component(1), component(2));
}

function ansi(value: number): string {
  const index = value < 0 ? -value - 1 : 16 + Math.floor(((value >>> 16) & 255) * 6 / 256) * 36
    + Math.floor(((value >>> 8) & 255) * 6 / 256) * 6 + Math.floor((value & 255) * 6 / 256);
  return '\x1b[38;5;' + index + 'm';
}

export function evaluateColorFunction(name: string, args: readonly TrinoValue[], types: readonly TrinoType[]): TrinoValue {
  colorFunctionType(name, types);
  if (args.some((value) => value === null)) return null;
  if (name === 'rgb') return colorValue(rgb(number(args[0]), number(args[1]), number(args[2])));
  if (name === 'color') {
    if (args.length === 1) return parseColor(string(args[0]));
    const fraction = args.length === 3 ? number(args[0]) : (number(args[0]) - number(args[1])) / (number(args[2]) - number(args[1]));
    const low = encoded(args[args.length - 2]), high = encoded(args[args.length - 1]);
    if (low < 0) return invalid('lowColor not a valid RGB color');
    if (high < 0) return invalid('highColor not a valid RGB color');
    return colorValue(interpolate(Math.max(0, Math.min(1, fraction)), low, high));
  }
  if (name === 'render') {
    if (args.length === 1) return ansi(args[0] === true ? -3 : -2) + (args[0] === true ? '✓' : '✗') + reset;
    const value = args[0]!;
    const rendered = isCharValue(value) || typeof value === 'string' ? string(value)
      : typeof value === 'bigint' ? value.toString()
        : formatFloatingPointKey(number(value), false);
    return ansi(encoded(args[1])) + rendered + reset;
  }
  const percent = number(args[0]), width = typeof args[1] === 'bigint' ? args[1] : BigInt(number(args[1]));
  if (width <= 0n) return reset;
  if (width > 10_000_000n) throw new TrinoSqlError('EXCEEDED_FUNCTION_MEMORY_LIMIT', 'Bar exceeds the supported output size');
  const product = percent * Number(width);
  const requested = Number.isNaN(product) ? 0 : Math.max(-2147483648, Math.min(2147483647, Math.trunc(product)));
  const count = Math.max(0, Math.min(Number(width), requested));
  const low = args.length === 2 ? 0xff0000 : encoded(args[2]);
  const high = args.length === 2 ? 0x00ff00 : encoded(args[3]);
  const parts: string[] = [];
  for (let index = 0; index < count; index++) {
    parts.push(ansi(interpolate(index / (Number(width) - 1), low, high)) + '█');
  }
  return parts.join('') + reset + ' '.repeat(Number(width) - count);
}
