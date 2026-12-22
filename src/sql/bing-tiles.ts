import Envelope from 'jsts/org/locationtech/jts/geom/Envelope.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import {
  isBingTileValue, isCharValue, isDecimalValue, isGeometryValue, isIntegerType,
  type BingTileValue, type TrinoType, type TrinoValue,
} from '../types.js';
import { arrayType, coerceNestedValue, rowType } from './complex.js';
import { decimalToString } from './decimal.js';
import { TrinoSqlError } from './errors.js';
import { greatCircleDistance } from './geometry-functions.js';
import { geometryValue, readGeometry, type SpatialGeometry } from './geometry-io.js';

const signatures: Readonly<Record<string, readonly (readonly [TrinoType, readonly TrinoType[]])[]>> = {
  bing_tile: [['bingtile', ['integer', 'integer', 'integer']], ['bingtile', ['varchar']]],
  bing_tile_at: [['bingtile', ['double', 'double', 'integer']]],
  bing_tile_coordinates: [[rowType([{ name: 'x', type: 'integer' }, { name: 'y', type: 'integer' }]), ['bingtile']]],
  bing_tile_polygon: [['geometry', ['bingtile']]],
  bing_tile_quadkey: [['varchar', ['bingtile']]],
  bing_tile_zoom_level: [['tinyint', ['bingtile']]],
  bing_tiles_around: [[arrayType('bingtile'), ['double', 'double', 'integer']],
    [arrayType('bingtile'), ['double', 'double', 'integer', 'double']]],
  geometry_to_bing_tiles: [[arrayType('bingtile'), ['geometry', 'integer']]],
};

const maxLatitude = 85.05112878;
const maxZoom = 23;
const radians = (value: number): number => value / 180 * Math.PI;
const degrees = (value: number): number => value * 180 / Math.PI;
const factory = new GeometryFactory() as unknown as ReturnType<SpatialGeometry['getFactory']>;

export function isBingFunction(name: string): boolean {
  return Object.hasOwn(signatures, name.toLowerCase());
}

function accepts(actual: TrinoType, expected: TrinoType): boolean {
  return actual === expected || actual === 'unknown'
    || expected === 'integer' && isIntegerType(actual) && actual !== 'bigint'
    || expected === 'double' && (isIntegerType(actual) || actual === 'real' || actual.startsWith('decimal('))
    || expected === 'varchar' && (actual.startsWith('varchar(') || actual.startsWith('char('));
}

function bind(name: string, types: readonly TrinoType[]): TrinoType {
  const signature = signatures[name]?.find(([, expected]) =>
    expected.length === types.length && expected.every((type, index) => accepts(types[index]!, type)));
  if (signature === undefined) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for ' + name);
  return signature[0];
}

export function bingFunctionType(name: string, types: readonly TrinoType[]): TrinoType {
  return bind(name, types);
}

function invalid(message: string): never {
  throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', message);
}

function numeric(value: TrinoValue | undefined): number {
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value);
  return isDecimalValue(value) ? Number(decimalToString(value)) : NaN;
}

function tile(x: number, y: number, zoom: number): BingTileValue {
  return { kind: 'bingtile', x, y, zoom };
}

function checkZoom(zoom: number): void {
  if (!(zoom > 0)) invalid('Zoom level must be > 0');
  if (zoom > maxZoom) invalid('Zoom level must be <= ' + maxZoom);
}

function checkCoordinate(coordinate: number, zoom: number): void {
  const size = 2 ** zoom;
  if (coordinate < 0 || coordinate >= size) {
    invalid('XY coordinates for a Bing tile at zoom level ' + zoom + ' must be within [0, ' + size + ') range');
  }
}

function checkLocation(latitude: number, longitude: number): void {
  if (!(latitude >= -maxLatitude && latitude <= maxLatitude)) invalid('Latitude must be between ' + -maxLatitude + ' and ' + maxLatitude);
  if (!(longitude >= -180 && longitude <= 180)) invalid('Longitude must be between -180 and 180');
}

function tileAt(latitude: number, longitude: number, zoom: number): BingTileValue {
  const mapSize = 256 * 2 ** zoom;
  const axis = (value: number): number => Math.floor(Math.max(0, Math.min(mapSize - 1, value * mapSize)) / 256);
  const sin = Math.sin(latitude * Math.PI / 180);
  const y = 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
  return tile(axis((longitude + 180) / 360), axis(y), zoom);
}

function corner(x: number, y: number, zoom: number): { x: number; y: number } {
  const size = 2 ** zoom;
  const xx = Math.max(0, Math.min(size, x)) / size - 0.5;
  const yy = 0.5 - Math.max(0, Math.min(size, y)) / size;
  return { x: 360 * xx, y: 90 - 360 * Math.atan(Math.exp(-yy * 2 * Math.PI)) / Math.PI };
}

function tileGeometry(value: BingTileValue): SpatialGeometry {
  const upper = corner(value.x, value.y, value.zoom), lower = corner(value.x + 1, value.y + 1, value.zoom);
  return factory.toGeometry(new Envelope(upper.x, lower.x, lower.y, upper.y) as never);
}

function tileArray(tiles: readonly BingTileValue[]): TrinoValue {
  return { kind: 'array', type: arrayType('bingtile'), values: tiles };
}

function quadKey(value: BingTileValue): string {
  let key = '';
  for (let bit = value.zoom - 1; bit >= 0; bit--) {
    const mask = 1 << bit;
    key += String(((value.x & mask) === 0 ? 0 : 1) + ((value.y & mask) === 0 ? 0 : 2));
  }
  return key;
}

function fromQuadKey(key: string): BingTileValue {
  if (key.length === 0) invalid('QuadKey must not be empty string');
  if (Buffer.byteLength(key) > maxZoom) invalid('QuadKey must be ' + maxZoom + ' characters or less');
  let x = 0, y = 0;
  for (let index = 0; index < key.length; index++) {
    const digit = Number(key[index]);
    if (key[index]! < '0' || key[index]! > '3') return invalid('Invalid QuadKey digit sequence: ' + key);
    const mask = 1 << (key.length - index - 1);
    if ((digit & 1) !== 0) x |= mask;
    if ((digit & 2) !== 0) y |= mask;
  }
  return tile(x, y, key.length);
}

function around(latitude: number, longitude: number, zoom: number, radius?: number): TrinoValue {
  checkLocation(latitude, longitude);
  checkZoom(zoom);
  const center = tileAt(latitude, longitude, zoom), max = 2 ** zoom - 1;
  const result: BingTileValue[] = [];
  if (radius === undefined) {
    for (let x = center.x - 1; x <= center.x + 1; x++) {
      for (let y = center.y - 1; y <= center.y + 1; y++) {
        if (x >= 0 && x <= max && y >= 0 && y <= max) result.push(tile(x, y, zoom));
      }
    }
    return tileArray(result);
  }
  if (!(radius >= 0)) return invalid('Radius must be >= 0');
  if (radius > 1000) return invalid('Radius must be <= 1,000 km');
  const lat = radians(latitude), lon = radians(longitude), distance = radius / 6371.01;
  const latitudeAt = (bearing: number): number => Math.max(-maxLatitude, Math.min(maxLatitude,
    degrees(Math.asin(Math.sin(lat) * Math.cos(distance) + Math.cos(lat) * Math.sin(distance) * Math.cos(radians(bearing))))));
  const longitudeAt = (bearing: number): number => {
    const value = degrees(lon + Math.atan2(Math.sin(radians(bearing)) * Math.sin(distance) * Math.cos(lat),
      Math.cos(distance) - Math.sin(lat) * Math.sin(lat)));
    return value > 180 ? -180 + value - 180 : value < -180 ? 180 + value + 180 : value;
  };
  const top = tileAt(latitudeAt(0), longitude, zoom).y;
  const bottom = tileAt(latitudeAt(180), longitude, zoom).y;
  const left = tileAt(latitude, longitudeAt(270), zoom).x;
  const right = tileAt(latitude, longitudeAt(90), zoom).x;
  const countX = right < left ? right + max - left + 2 : right - left + 1;
  const count = countX * (bottom - top + 1);
  if (count > 1_000_000) {
    return invalid('The number of tiles covering input rectangle exceeds the limit of 1M. Number of tiles: ' + count
      + '. Radius: ' + radius.toFixed(1) + ' km. Zoom level: ' + zoom + '.');
  }
  for (let index = 0; index < countX; index++) result.push(tile((left + index) % (max + 1), center.y, zoom));
  for (let y = top; y <= bottom; y++) if (y !== center.y) result.push(tile(center.x, y, zoom));
  const within = (x: number, y: number): boolean => {
    const point = corner(x, y, zoom);
    return greatCircleDistance(latitude, longitude, point.y, point.x) <= radius;
  };
  for (let x = right; x !== center.x; x = x === 0 ? max : x - 1) {
    let include = false;
    for (let y = top; y < center.y; y++) {
      include ||= within(x, y + 1);
      if (include) result.push(tile(x, y, zoom));
    }
    include = false;
    for (let y = bottom; y > center.y; y--) {
      include ||= within(x, y);
      if (include) result.push(tile(x, y, zoom));
    }
  }
  for (let x = left; x !== center.x; x = (x + 1) % (max + 1)) {
    let include = false;
    for (let y = top; y < center.y; y++) {
      include ||= within(x + 1, y + 1);
      if (include) result.push(tile(x, y, zoom));
    }
    include = false;
    for (let y = bottom; y > center.y; y--) {
      include ||= within(x + 1, y);
      if (include) result.push(tile(x, y, zoom));
    }
  }
  return tileArray(result);
}

function geometryTiles(shape: SpatialGeometry, zoom: number): TrinoValue {
  checkZoom(zoom);
  if (shape.isEmpty()) return tileArray([]);
  const envelope = shape.getEnvelopeInternal();
  const minX = envelope.getMinX(), maxX = envelope.getMaxX(), minY = envelope.getMinY(), maxY = envelope.getMaxY();
  const latitudeError = 'Latitude span for the geometry must be in [-85.05, 85.05] range';
  const longitudeError = 'Longitude span for the geometry must be in [-180.00, 180.00] range';
  if (!(minY >= -maxLatitude && maxY <= maxLatitude)) return invalid(latitudeError);
  if (!(minX >= -180 && maxX <= 180)) return invalid(longitudeError);
  const first = tileAt(maxY, minX, zoom), lower = tileAt(minY, maxX, zoom);
  const upperCorner = corner(lower.x, lower.y, zoom);
  const lastX = lower.x - (upperCorner.x === maxX ? 1 : 0);
  const lastY = lower.y - (upperCorner.y === minY ? 1 : 0);
  const coordinates = shape.getCoordinates();
  const rectangle = shape.getGeometryType() === 'Point' || shape.getGeometryType() === 'Polygon'
    && shape.getNumInteriorRing() === 0 && shape.getNumPoints() === 5
    && coordinates.slice(0, 4).every((p) => (p.x === minX || p.x === maxX) && (p.y === minY || p.y === maxY));
  const count = (lastX - first.x + 1) * (lastY - first.y + 1);
  if (rectangle && count > 1_000_000) {
    return invalid('The number of tiles covering input rectangle exceeds the limit of 1M. Number of tiles: ' + count
      + '. Rectangle: xMin=' + minX.toFixed(2) + ', yMin=' + minY.toFixed(2) + ', xMax=' + maxX.toFixed(2)
      + ', yMax=' + maxY.toFixed(2) + '. Zoom level: ' + zoom + '.');
  }
  if (!rectangle && count * shape.getNumPoints() > 25_000_000) {
    return invalid('The zoom level is too high or the geometry is too complex to compute a set of covering Bing tiles. '
      + 'Please use a lower zoom level or convert the geometry to its bounding box using the ST_Envelope function.');
  }
  const result: BingTileValue[] = [];
  const disjoint = (part: SpatialGeometry, area: SpatialGeometry): boolean => {
    if (part.getGeometryType().startsWith('Multi') || part.getGeometryType() === 'GeometryCollection') {
      for (let index = 0; index < part.getNumGeometries(); index++) {
        if (!disjoint(part.getGeometryN(index), area)) return false;
      }
      return true;
    }
    return part.isEmpty() || RelateOp.disjoint(part, area) as boolean;
  };
  const contains = (part: SpatialGeometry, area: SpatialGeometry): boolean => {
    if (part.getGeometryType() === 'GeometryCollection') {
      for (let index = 0; index < part.getNumGeometries(); index++) {
        if (contains(part.getGeometryN(index), area)) return true;
      }
      return false;
    }
    return !part.isEmpty() && Boolean(RelateOp.contains(part, area));
  };
  const append = (value: BingTileValue): void => {
    const area = tileGeometry(value);
    if (value.zoom === zoom) {
      if (!disjoint(shape, area)) result.push(value);
    } else if (contains(shape, area)) {
      const size = 2 ** (zoom - value.zoom);
      for (let x = value.x * size; x < (value.x + 1) * size; x++) {
        for (let y = value.y * size; y < (value.y + 1) * size; y++) result.push(tile(x, y, zoom));
      }
    } else if (!disjoint(shape, area)) {
      for (let x = value.x * 2; x < value.x * 2 + 2; x++) {
        for (let y = value.y * 2; y < value.y * 2 + 2; y++) append(tile(x, y, value.zoom + 1));
      }
    }
  };
  if (rectangle || zoom <= 10) {
    for (let x = first.x; x <= lastX; x++) {
      for (let y = first.y; y <= lastY; y++) {
        const value = tile(x, y, zoom);
        if (rectangle || !disjoint(shape, tileGeometry(value))) result.push(value);
      }
    }
  } else {
    const divisor = 2 ** (zoom - 10);
    for (let x = Math.floor(first.x / divisor); x <= Math.floor(lastX / divisor); x++) {
      for (let y = Math.floor(first.y / divisor); y <= Math.floor(lastY / divisor); y++) append(tile(x, y, 10));
    }
  }
  return tileArray(result);
}

export function evaluateBingFunction(name: string, args: readonly TrinoValue[], types: readonly TrinoType[]): TrinoValue {
  bind(name, types);
  if (args.some((value) => value === null)) return null;
  if (name === 'bing_tile') {
    if (args.length === 1) {
      const value = args[0];
      return fromQuadKey(typeof value === 'string' ? value : isCharValue(value) ? value.value.trimEnd() : '');
    }
    const x = numeric(args[0]), y = numeric(args[1]), zoom = numeric(args[2]);
    checkZoom(zoom); checkCoordinate(x, zoom); checkCoordinate(y, zoom);
    return tile(x, y, zoom);
  }
  if (name === 'bing_tile_at' || name === 'bing_tiles_around') {
    const latitude = numeric(args[0]), longitude = numeric(args[1]), zoom = numeric(args[2]);
    if (name === 'bing_tiles_around') return around(latitude, longitude, zoom, args.length === 4 ? numeric(args[3]) : undefined);
    checkLocation(latitude, longitude); checkZoom(zoom);
    return tileAt(latitude, longitude, zoom);
  }
  if (name === 'geometry_to_bing_tiles') {
    if (!isGeometryValue(args[0])) return invalid('Expected a geometry');
    return geometryTiles(readGeometry(args[0]), numeric(args[1]));
  }
  const value = args[0];
  if (!isBingTileValue(value)) return invalid('Expected a Bing tile');
  switch (name) {
    case 'bing_tile_coordinates':
      return coerceNestedValue([BigInt(value.x), BigInt(value.y)], bind(name, types));
    case 'bing_tile_polygon': return geometryValue(tileGeometry(value));
    case 'bing_tile_quadkey': return quadKey(value);
    case 'bing_tile_zoom_level': return BigInt(value.zoom);
  }
  return invalid('Unknown Bing tile function');
}
