import WKTReader from 'jsts/org/locationtech/jts/io/WKTReader.js';
import GeoJSONReader from 'jsts/org/locationtech/jts/io/GeoJSONReader.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import type { GeometryValue } from '../types.js';
import { TrinoSqlError } from './errors.js';
import { formatFloatingPointKey } from './floating-point.js';

export interface Coordinate {
  x: number;
  y: number;
  z?: number;
  m?: number;
}

export interface Envelope {
  isNull(): boolean;
  getMinX(): number;
  getMaxX(): number;
  getMinY(): number;
  getMaxY(): number;
}

export interface SpatialGeometry {
  getGeometryType(): string;
  isEmpty(): boolean;
  getCoordinate(): Coordinate | null;
  getCoordinates(): Coordinate[];
  getGeometryN(index: number): SpatialGeometry;
  getNumGeometries(): number;
  getNumPoints(): number;
  getDimension(): number;
  getArea(): number;
  getLength(): number;
  getEnvelopeInternal(): Envelope;
  getExteriorRing(): SpatialGeometry;
  getNumInteriorRing(): number;
  getInteriorRingN(index: number): SpatialGeometry;
  getPointN(index: number): SpatialGeometry;
  getStartPoint(): SpatialGeometry;
  getEndPoint(): SpatialGeometry;
  getBoundary(): SpatialGeometry;
  isClosed(): boolean;
  isRing(): boolean;
  copy(): SpatialGeometry;
  normalize(): void;
  getFactory(): {
    createPoint(coordinate?: Coordinate): SpatialGeometry;
    createLineString(coordinates?: Coordinate[]): SpatialGeometry;
    createGeometryCollection(geometries?: SpatialGeometry[]): SpatialGeometry;
    createMultiPoint(geometries: SpatialGeometry[]): SpatialGeometry;
    createMultiLineString(geometries: SpatialGeometry[]): SpatialGeometry;
    createMultiPolygon(geometries: SpatialGeometry[]): SpatialGeometry;
    toGeometry(envelope: Envelope): SpatialGeometry;
  };
}

const reader = new WKTReader(undefined as never);
const jsonReader = new GeoJSONReader(undefined as never);
const nanPlaceholder = -1.7976931348623157e308;

const numeric = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
const unmarkedZ = new RegExp('\\b(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON)\\s*(?=\\(\\s*\\(*\\s*'
  + numeric + '\\s+' + numeric + '\\s+' + numeric + '(?:\\s*[,)]))', 'gi');

function normalizeWktInput(text: string): string {
  return text.replace(/\b([ZM]{1,2})EMPTY\b/gi, '$1 EMPTY')
    .replace(/\bNaN\b/gi, String(nanPlaceholder)).replace(unmarkedZ, '$1 Z ');
}

function expandNumber(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i.exec(text);
  if (match === null) return text;
  const sign = match[1]!;
  const whole = match[2]!;
  const digits = whole + (match[3] ?? '');
  const point = whole.length + Number(match[4]);
  if (point <= 0) return sign + '0.' + '0'.repeat(-point) + digits;
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return sign + digits.slice(0, point) + '.' + digits.slice(point);
}

function formatWkt(text: string): string {
  return text.replace(/-?\d+(?:\.\d+)?e[+-]?\d+/gi, expandNumber);
}

export function readWkt(text: string): SpatialGeometry {
  try {
    const multiPoint = /^\s*MULTIPOINT\s*(Z)?\s*\((.*)\)\s*$/is.exec(text);
    if (multiPoint !== null && /\bEMPTY\b/i.test(multiPoint[2]!)) {
      const parts: string[] = [];
      let depth = 0, start = 0;
      const body = multiPoint[2]!;
      for (let index = 0; index < body.length; index++) {
        const char = body[index];
        if (char === '(') depth++;
        if (char === ')') depth--;
        if (char === ',' && depth === 0) {
          parts.push(body.slice(start, index).trim());
          start = index + 1;
        }
      }
      parts.push(body.slice(start).trim());
      const points = parts.map((part) => readWkt('POINT ' + (multiPoint[1] ? 'Z ' : '') + part));
      return (new GeometryFactory() as unknown as ReturnType<SpatialGeometry['getFactory']>).createMultiPoint(points);
    }
    const geometry = reader.read(normalizeWktInput(text)) as unknown as SpatialGeometry;
    for (const coordinate of geometry.getCoordinates()) {
      if (coordinate.x === nanPlaceholder) coordinate.x = NaN;
      if (coordinate.y === nanPlaceholder) coordinate.y = NaN;
      if (coordinate.z === nanPlaceholder) coordinate.z = NaN;
    }
    if (geometry.getCoordinates().some((coordinate) => coordinate.m !== undefined && !Number.isNaN(coordinate.m))) {
      throw new TrinoSqlError('NOT_SUPPORTED', 'Geospatial values with measure coordinates are not supported');
    }
    return geometry;
  } catch (error) {
    if (error instanceof TrinoSqlError) throw error;
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid WKT: ' + text);
  }
}

export function readGeometry(value: GeometryValue): SpatialGeometry {
  return readWkt(value.text);
}

export function geometryBytes(value: GeometryValue): Uint8Array {
  return writeWkb(readGeometry(value), value.srid, true);
}

export function geometryValue(geometry: SpatialGeometry, srid = 0, type: GeometryValue['type'] = 'geometry'): GeometryValue {
  return { kind: 'geometry', type, text: writeWkt(geometry), srid };
}

function wktOrdinate(value: number, display: boolean): string {
  const text = Object.is(value, -0) ? '-0' : formatWkt(String(value));
  if (!display) return text;
  const match = /^(-?)(\d+)\.(\d{17,})$/.exec(text);
  if (match === null) return text;
  const fraction = match[3]!;
  let digits = BigInt(match[2]! + fraction.slice(0, 16));
  const rest = fraction.slice(16);
  if (rest[0]! > '5' || rest[0] === '5' && (/[1-9]/.test(rest.slice(1)) || digits % 2n !== 0n)) digits++;
  const rounded = digits.toString().padStart(17, '0');
  const whole = rounded.slice(0, -16);
  const decimal = rounded.slice(-16).replace(/0+$/, '');
  return match[1]! + whole + (decimal === '' ? '' : '.' + decimal);
}

export function writeTrinoWkt(geometry: SpatialGeometry): string {
  return writeWkt(geometry, true);
}

function writeWkt(geometry: SpatialGeometry, display = false): string {
  const hasZ = geometry.getCoordinates().some((point) => point.z !== undefined && !Number.isNaN(point.z));
  const coordinate = (point: Coordinate): string => wktOrdinate(point.x, display) + ' ' + wktOrdinate(point.y, display)
    + (hasZ ? ' ' + (point.z === undefined || Number.isNaN(point.z) ? 'NaN' : wktOrdinate(point.z, display)) : '');
  const line = (shape: SpatialGeometry): string => '(' + shape.getCoordinates().map(coordinate).join(', ') + ')';
  const polygon = (shape: SpatialGeometry): string => '(' + [
    line(shape.getExteriorRing()),
    ...Array.from({ length: shape.getNumInteriorRing() }, (_, index) => line(shape.getInteriorRingN(index))),
  ].join(', ') + ')';
  const write = (shape: SpatialGeometry, nested: boolean): string => {
    const kind = shape.getGeometryType();
    const collection = kind === 'GeometryCollection' || kind.startsWith('Multi');
    const name = kind.toUpperCase() + (hasZ ? ' Z' : '');
    if (shape.isEmpty() && (!collection || shape.getNumGeometries() === 0)) return name + (hasZ && nested ? 'EMPTY' : ' EMPTY');
    let body: string;
    if (kind === 'Point') body = '(' + coordinate(shape.getCoordinate()!) + ')';
    else if (kind === 'LineString' || kind === 'LinearRing') body = line(shape);
    else if (kind === 'Polygon') body = polygon(shape);
    else {
      const parts = Array.from({ length: shape.getNumGeometries() }, (_, index) => {
        const child = shape.getGeometryN(index);
        if (kind === 'GeometryCollection') return write(child, true);
        if (child.isEmpty()) return 'EMPTY';
        if (kind === 'MultiPoint') return '(' + coordinate(child.getCoordinate()!) + ')';
        if (kind === 'MultiLineString') return line(child);
        return polygon(child);
      });
      body = '(' + parts.join(', ') + ')';
    }
    return name + ' ' + body;
  };
  return write(geometry, false);
}

export function geometryClientText(value: GeometryValue): string {
  const geometry = readGeometry(value);
  for (const coordinate of geometry.getCoordinates()) {
    coordinate.z = NaN;
    coordinate.m = NaN;
  }
  return geometryValue(geometry).text;
}

export function readGeoJson(text: string): { readonly geometry: SpatialGeometry; readonly srid: number } {
  const invalid = (type: string): never => {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid GeoJSON: Could not parse ' + type + ' from GeoJson string.');
  };
  let root: unknown;
  try { root = JSON.parse(text); } catch { return invalid('Geometry'); }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return invalid('Geometry');
  const object = root as Record<string, unknown>;
  let srid = 4326;
  if (object.crs !== undefined && object.crs !== null) {
    const crs = object.crs as { properties?: { name?: unknown } };
    const name = crs?.properties?.name;
    const code = typeof name === 'string' ? name.split(':')[1] : undefined;
    if (code === undefined || !/^[+-]?\d+$/.test(code) || Number(code) < -2147483648 || Number(code) > 2147483647) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', "Invalid GeoJSON: Could not parse SRID from Geojson 'crs' object.");
    }
    srid = Number(code);
  }
  const ordinates = (value: unknown, depth: number): unknown[] => {
    if (value === null || value === undefined) return [];
    if (!Array.isArray(value)) return invalid('Geometry');
    if (depth > 0) return value.map((item) => ordinates(item, depth - 1));
    if (value.slice(0, 3).some((item) => typeof item !== 'number' || !Number.isFinite(item))) return invalid('Geometry');
    return [value[0] ?? 0, value[1] ?? 0, ...value.slice(2, 3)];
  };
  const read = (value: unknown): SpatialGeometry => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid('Geometry');
    const item = value as Record<string, unknown>;
    const type = item.type;
    if (type === 'Feature') {
      if (item.geometry === null || item.geometry === undefined) return invalid('Feature');
      return read(item.geometry);
    }
    if (type === 'FeatureCollection' || type === 'GeometryCollection') {
      const children = type === 'FeatureCollection' ? item.features : item.geometries;
      if (!Array.isArray(children)) return invalid(type);
      return (new GeometryFactory() as unknown as ReturnType<SpatialGeometry['getFactory']>).createGeometryCollection(children.map(read));
    }
    if (type !== 'Point' && type !== 'LineString' && type !== 'Polygon' && type !== 'MultiPoint'
      && type !== 'MultiLineString' && type !== 'MultiPolygon') return invalid('Geometry');
    const coordinates = item.coordinates;
    if (type === 'Point' && (coordinates === null || coordinates === undefined || Array.isArray(coordinates) && coordinates.length === 0)) {
      return readWkt('POINT EMPTY');
    }
    if (type === 'Polygon' && (coordinates === null || coordinates === undefined || Array.isArray(coordinates) && coordinates.length === 0)) {
      return readWkt('POLYGON EMPTY');
    }
    const depth = type === 'Point' ? 0 : type === 'LineString' || type === 'MultiPoint' ? 1 : type === 'MultiPolygon' ? 3 : 2;
    try {
      return jsonReader.read({ type, coordinates: ordinates(coordinates, depth) }) as unknown as SpatialGeometry;
    } catch (error) {
      if (error instanceof TrinoSqlError) throw error;
      return invalid(type);
    }
  };
  return { geometry: read(root), srid };
}

export function writeGeoJson(geometry: SpatialGeometry): string {
  const ordinate = (value: number): string => {
    if (Math.abs(value) >= 0.001 && value < 10_000_000) {
      const rounded = Math.floor(value * 100_000_000 + 0.5) / 100_000_000;
      if (Number.isInteger(rounded) && rounded >= -(2 ** 63) && rounded < 2 ** 63) return String(rounded);
      return formatFloatingPointKey(rounded, false);
    }
    return formatFloatingPointKey(value, false);
  };
  const coordinate = (point: Coordinate): string => '[' + [
    ordinate(point.x), ordinate(point.y),
    ...(point.z === undefined || Number.isNaN(point.z) ? [] : [ordinate(point.z)]),
  ].join(',') + ']';
  const line = (shape: SpatialGeometry): string => '[' + shape.getCoordinates().map(coordinate).join(',') + ']';
  const coordinates = (shape: SpatialGeometry, nested = false): string => {
    if (shape.isEmpty() && !shape.getGeometryType().startsWith('Multi')) {
      return nested && shape.getGeometryType() !== 'Polygon' ? '' : '[]';
    }
    switch (shape.getGeometryType()) {
      case 'Point': return coordinate(shape.getCoordinate()!);
      case 'LineString': return line(shape);
      case 'Polygon': return '[' + [
        line(shape.getExteriorRing()),
        ...Array.from({ length: shape.getNumInteriorRing() }, (_, index) => line(shape.getInteriorRingN(index))),
      ].join(',') + ']';
      default: return '[' + Array.from({ length: shape.getNumGeometries() }, (_, index) =>
        coordinates(shape.getGeometryN(index), true)).join(',') + ']';
    }
  };
  const write = (shape: SpatialGeometry): string => {
    const type = shape.getGeometryType();
    const body = type === 'GeometryCollection'
      ? '"geometries":[' + Array.from({ length: shape.getNumGeometries() }, (_, index) =>
        write(shape.getGeometryN(index))).join(',') + ']'
      : '"coordinates":' + coordinates(shape);
    return '{"type":' + JSON.stringify(type) + ',' + body + '}';
  };
  return write(geometry);
}

const typeNames = ['', 'POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION'];
const typeCodes = new Map(typeNames.map((name, index) => [name.toLowerCase(), index]));

export function writeWkb(geometry: SpatialGeometry, srid: number, extended: boolean): Uint8Array {
  const hasZ = geometry.getCoordinates().some((coordinate) => coordinate.z !== undefined && !Number.isNaN(coordinate.z));
  const parts: Buffer[] = [];
  const uint = (value: number): void => {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeUInt32BE(value >>> 0);
    parts.push(buffer);
  };
  const coordinate = (point: Coordinate | null): void => {
    const buffer = Buffer.allocUnsafe(hasZ ? 24 : 16);
    buffer.writeDoubleBE(point?.x ?? NaN, 0);
    buffer.writeDoubleBE(point?.y ?? NaN, 8);
    if (hasZ) buffer.writeDoubleBE(point?.z ?? NaN, 16);
    parts.push(buffer);
  };
  const line = (shape: SpatialGeometry): void => {
    const coordinates = shape.getCoordinates();
    uint(coordinates.length);
    coordinates.forEach(coordinate);
  };
  const write = (shape: SpatialGeometry, root: boolean): void => {
    const code = typeCodes.get(shape.getGeometryType().toLowerCase());
    if (code === undefined || code === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Unsupported geometry type');
    parts.push(Buffer.from([0]));
    let type = code;
    if (hasZ) type = extended ? type | 0x80000000 : type + 1000;
    if (extended && root) type |= 0x20000000;
    uint(type);
    if (extended && root) uint(srid);
    if (code === 1) coordinate(shape.isEmpty() ? null : shape.getCoordinate());
    else if (code === 2) line(shape);
    else if (code === 3) {
      if (shape.isEmpty()) uint(0);
      else {
        const count = shape.getNumInteriorRing() + 1;
        uint(count);
        line(shape.getExteriorRing());
        for (let index = 1; index < count; index++) line(shape.getInteriorRingN(index - 1));
      }
    } else {
      const count = shape.getNumGeometries();
      uint(count);
      for (let index = 0; index < count; index++) write(shape.getGeometryN(index), false);
    }
  };
  write(geometry, true);
  return Uint8Array.from(Buffer.concat(parts));
}

export function readWkb(input: Uint8Array): { readonly geometry: SpatialGeometry; readonly srid: number } {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  let offset = 0;
  let srid = 0;
  const fail = (): never => { throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid WKB'); };
  const read = (depth: number): string => {
    if (depth > 128 || offset + 5 > bytes.length) return fail();
    const order = bytes[offset++];
    if (order !== 0 && order !== 1) return fail();
    const little = order === 1;
    const uint = (): number => {
      if (offset + 4 > bytes.length) return fail();
      const value = little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
      offset += 4;
      return value;
    };
    const double = (): number => {
      if (offset + 8 > bytes.length) return fail();
      const value = little ? bytes.readDoubleLE(offset) : bytes.readDoubleBE(offset);
      offset += 8;
      return value;
    };
    const raw = uint();
    const hasSrid = (raw & 0x20000000) !== 0;
    let code = raw & 0x1fffffff;
    const dimension = Math.floor(code / 1000);
    code %= 1000;
    const hasZ = (raw & 0x80000000) !== 0 || dimension === 1 || dimension === 3;
    const hasM = (raw & 0x40000000) !== 0 || dimension === 2 || dimension === 3;
    if (hasM) throw new TrinoSqlError('NOT_SUPPORTED', 'Geospatial values with measure coordinates are not supported');
    if (hasSrid) {
      const current = uint() | 0;
      if (depth === 0) srid = current;
    }
    const name = typeNames[code];
    if (name === undefined || code === 0) return fail();
    const point = (): string | null => {
      const x = double();
      const y = double();
      const z = hasZ ? double() : undefined;
      if (Number.isNaN(x) && Number.isNaN(y)) return null;
      return [x, y, ...(z === undefined ? [] : [z])].map(String).join(' ');
    };
    const count = (): number => {
      const value = uint();
      if (value > bytes.length) return fail();
      return value;
    };
    const line = (): string => {
      const size = count();
      return '(' + Array.from({ length: size }, () => point() ?? fail()).join(', ') + ')';
    };
    const polygon = (): string => {
      const size = count();
      return '(' + Array.from({ length: size }, () => line()).join(', ') + ')';
    };
    const suffix = hasZ ? ' Z' : '';
    if (code === 1) {
      const coordinate = point();
      return coordinate === null ? name + ' EMPTY' : name + suffix + ' (' + coordinate + ')';
    }
    if (code === 2 || code === 3) {
      const start = offset;
      const size = uint();
      offset = start;
      return size === 0 ? (uint(), name + ' EMPTY') : name + suffix + ' ' + (code === 2 ? line() : polygon());
    }
    const size = count();
    if (size === 0) return name + ' EMPTY';
    const children = Array.from({ length: size }, () => read(depth + 1));
    if (code === 7) return name + ' (' + children.join(', ') + ')';
    const contents = children.map((child) => {
      const open = child.indexOf('(');
      if (open < 0) return 'EMPTY';
      return child.slice(open);
    });
    return name + suffix + ' (' + contents.join(', ') + ')';
  };
  try {
    const text = read(0);
    return { geometry: readWkt(text), srid };
  } catch (error) {
    if (error instanceof TrinoSqlError && error.errorName === 'NOT_SUPPORTED') throw error;
    return fail();
  }
}
