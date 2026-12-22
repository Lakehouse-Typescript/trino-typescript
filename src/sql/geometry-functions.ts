import 'jsts/org/locationtech/jts/monkey.js';
import Coordinate from 'jsts/org/locationtech/jts/geom/Coordinate.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import PrecisionModel from 'jsts/org/locationtech/jts/geom/PrecisionModel.js';
import Centroid from 'jsts/org/locationtech/jts/algorithm/Centroid.js';
import ConvexHull from 'jsts/org/locationtech/jts/algorithm/ConvexHull.js';
import InteriorPoint from 'jsts/org/locationtech/jts/algorithm/InteriorPoint.js';
import MinimumBoundingCircle from 'jsts/org/locationtech/jts/algorithm/MinimumBoundingCircle.js';
import MinimumDiameter from 'jsts/org/locationtech/jts/algorithm/MinimumDiameter.js';
import LengthIndexedLine from 'jsts/org/locationtech/jts/linearref/LengthIndexedLine.js';
import IsSimpleOp from 'jsts/org/locationtech/jts/operation/IsSimpleOp.js';
import BufferOp from 'jsts/org/locationtech/jts/operation/buffer/BufferOp.js';
import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js';
import LineMerger from 'jsts/org/locationtech/jts/operation/linemerge/LineMerger.js';
import OverlayOp from 'jsts/org/locationtech/jts/operation/overlay/OverlayOp.js';
import Polygonizer from 'jsts/org/locationtech/jts/operation/polygonize/Polygonizer.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import UnaryUnionOp from 'jsts/org/locationtech/jts/operation/union/UnaryUnionOp.js';
import IsValidOp from 'jsts/org/locationtech/jts/operation/valid/IsValidOp.js';
import GeometryPrecisionReducer from 'jsts/org/locationtech/jts/precision/GeometryPrecisionReducer.js';
import TopologyPreservingSimplifier from 'jsts/org/locationtech/jts/simplify/TopologyPreservingSimplifier.js';
import VoronoiDiagramBuilder from 'jsts/org/locationtech/jts/triangulate/VoronoiDiagramBuilder.js';
import { isArrayValue, isCharValue, isDecimalValue, isGeometryValue, isIntegerType, type GeometryValue, type TrinoType, type TrinoValue } from '../types.js';
import { globalFunctions } from './builtin-function-catalog.js';
import { arrayType, coerceNestedValue, parseComplexType, rowType } from './complex.js';
import { decimalToString } from './decimal.js';
import { TrinoSqlError } from './errors.js';
import { geometryValue, readGeoJson, readGeometry, readWkb, readWkt, writeGeoJson, writeTrinoWkt, writeWkb, type Coordinate as Position, type SpatialGeometry } from './geometry-io.js';
import { formatFloatingPointKey } from './floating-point.js';
import { transformGeometry } from './coordinate-transform.js';
import { readHadoopShape } from './hadoop-shape.js';
import { readKml } from './kml.js';
import { spatialPartitionIds } from './kdb-tree.js';

const names = new Set(`st_point st_geometryfromtext st_geomfromewkt st_geomfrombinary st_linefromtext st_polygon
st_astext st_asewkt st_asbinary st_asewkb st_srid st_setsrid st_force2d st_force3d
to_spherical_geography to_geometry great_circle_distance st_area st_length st_distance
st_centroid st_convexhull st_coorddim st_dimension st_geometrytype st_isclosed st_isempty st_issimple st_isvalid geometry_invalid_reason
st_xmax st_xmin st_ymax st_ymin st_numinteriorring st_interiorrings st_numgeometries st_geometryn st_pointn
st_geometries st_interiorringn st_numpoints st_isring st_startpoint st_endpoint st_points st_x st_y st_z
st_boundary st_pointonsurface st_envelope st_envelopeaspts st_buffer st_contains st_crosses st_disjoint
st_equals st_intersects st_overlaps st_relate st_touches st_within st_union st_difference st_intersection
st_symdifference st_exteriorring st_linemerge st_normalize st_reduceprecision simplify_geometry
st_linestring st_makepolygon st_multipoint st_multi st_collect st_makeline geometry_union
line_locate_point line_interpolate_point line_interpolate_points from_geojson_geometry to_geojson_geometry
from_encoded_polyline to_encoded_polyline geometry_from_hadoop_shape st_geomfromkml geometry_nearest_points st_minimumboundingcircle
st_orientedenvelope st_polygonize st_voronoipolygons st_transform st_transformxy spatial_partitions`.split(/\s+/));

interface Signature {
  readonly result: TrinoType;
  readonly arguments: readonly string[];
}

const signatures = new Map<string, Signature[]>();
for (const [name, result, arguments_, kind] of globalFunctions) {
  const normalized = name.toLowerCase();
  if (kind !== 'scalar' || !names.has(normalized)) continue;
  const entry = { result: result as TrinoType, arguments: arguments_.split(', ') };
  const existing = signatures.get(normalized) ?? [];
  existing.push(entry);
  signatures.set(normalized, existing);
}

export function isSpatialFunction(name: string): boolean {
  return names.has(name.toLowerCase());
}

function coercion(actual: TrinoType, expected: string): number {
  if (actual === expected) return 0;
  if (actual === 'unknown') return 1;
  const target = parseComplexType(expected as TrinoType);
  const source = parseComplexType(actual);
  if (target?.kind === 'array' && source?.kind === 'array') return coercion(source.elementType, target.elementType);
  if (expected === 'integer' && (actual === 'tinyint' || actual === 'smallint')) return 1;
  if (expected === 'double' && (isIntegerType(actual) || actual === 'real' || actual.startsWith('decimal('))) return 3;
  if (expected === 'varchar' && (actual.startsWith('varchar(') || actual.startsWith('char('))) return 1;
  return Infinity;
}

function signature(name: string, types: readonly TrinoType[]): Signature {
  const candidates = (signatures.get(name.toLowerCase()) ?? []).filter((item) => item.arguments.length === types.length)
    .map((item) => ({ item, score: item.arguments.reduce((score, expected, index) => score + coercion(types[index]!, expected), 0) }))
    .filter((item) => Number.isFinite(item.score)).sort((a, b) => a.score - b.score);
  if (candidates.length === 0) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for ' + name);
  if (candidates.length > 1 && candidates[0]!.score === candidates[1]!.score) {
    throw new TrinoSqlError('AMBIGUOUS_FUNCTION_CALL', 'Could not choose a best candidate for ' + name);
  }
  return candidates[0]!.item;
}

export function spatialFunctionType(name: string, types: readonly TrinoType[]): TrinoType {
  return signature(name, types).result;
}

function invalid(message: string): never {
  throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', message);
}

function number(value: TrinoValue | undefined): number {
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value);
  if (isDecimalValue(value)) return Number(decimalToString(value));
  return NaN;
}

function text(value: TrinoValue | undefined): string {
  if (typeof value === 'string') return value;
  if (isCharValue(value)) return value.value.trimEnd();
  return invalid('Expected a string');
}

function geometry(value: TrinoValue | undefined): { shape: SpatialGeometry; srid: number; type: GeometryValue['type'] } {
  if (!isGeometryValue(value)) return invalid('Expected a geometry');
  return { shape: readGeometry(value), srid: value.srid, type: value.type };
}

function sridOf(left: number, right: number): number {
  if (left !== 0 && right !== 0 && left !== right) invalid('SRID mismatch: ' + left + ' vs ' + right);
  return left || right;
}

function validate(shape: SpatialGeometry, functionName: string, types: readonly string[]): void {
  const type = shape.getGeometryType();
  if (!types.includes(type)) {
    invalid(functionName + ' only applies to ' + types.map((item) => item.toUpperCase()).join(' or ') + '. Input type is: ' + type.toUpperCase());
  }
}

function point(x: number, y: number, z?: number): SpatialGeometry {
  const coordinate = z === undefined ? new Coordinate(x, y) : new Coordinate(x, y, z);
  return new GeometryFactory().createPoint(coordinate) as unknown as SpatialGeometry;
}

function finiteZ(z: number): void {
  if (!Number.isFinite(z)) invalid('Z coordinate must be finite');
}

function latitude(value: number): void {
  if (!Number.isFinite(value) || value < -90 || value > 90) invalid('Latitude must be between -90 and 90');
}

function longitude(value: number): void {
  if (!Number.isFinite(value) || value < -180 || value > 180) invalid('Longitude must be between -180 and 180');
}

function radians(value: number): number {
  return value / 180 * Math.PI;
}

export function greatCircleDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  latitude(lat1); longitude(lon1); latitude(lat2); longitude(lon2);
  const a = radians(lat1), b = radians(lat2);
  const sin1 = Math.sin(a), cos1 = Math.cos(a), sin2 = Math.sin(b), cos2 = Math.cos(b);
  const delta = radians(lon1) - radians(lon2);
  const cosDelta = Math.cos(delta);
  const t1 = cos2 * Math.sin(delta);
  const t2 = cos1 * sin2 - sin1 * cos2 * cosDelta;
  const t3 = sin1 * sin2 + cos1 * cos2 * cosDelta;
  return Math.atan2(Math.sqrt(t1 * t1 + t2 * t2), t3) * 6371.01;
}

function spherical(shape: SpatialGeometry): void {
  const envelope = shape.getEnvelopeInternal();
  if (!envelope.isNull()) {
    latitude(envelope.getMinY()); latitude(envelope.getMaxY());
    longitude(envelope.getMinX()); longitude(envelope.getMaxX());
  }
  if (shape.getCoordinates().some((coordinate) => coordinate.z !== undefined && !Number.isNaN(coordinate.z))) {
    invalid('Cannot convert 3D geometry to a spherical geography');
  }
}

function sphericalExcess(coordinates: readonly Position[]): number {
  let end = coordinates.length;
  if (end > 1 && coordinates[0]!.x === coordinates[end - 1]!.x && coordinates[0]!.y === coordinates[end - 1]!.y) end--;
  if (end < 3) return invalid('Polygon is not valid: a loop contains less then 3 vertices.');
  const last = coordinates[end - 1]!;
  let phi = radians(last.y), lon = radians(last.x);
  let cos = Math.cos(phi), sin = Math.sin(phi), tan = Math.tan(phi / 2);
  let excess = 0, course = 0, firstBearing = 0, previousBearing = 0;
  const turn = (angle: number): number => (angle + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
  for (let index = 0; index < end; index++) {
    const coordinate = coordinates[index]!;
    const nextPhi = radians(coordinate.y), nextLon = radians(coordinate.x);
    if (nextLon === lon && nextPhi === phi) invalid('Polygon is not valid: it has two identical consecutive vertices');
    const nextTan = Math.tan(nextPhi / 2), nextCos = Math.cos(nextPhi), nextSin = Math.sin(nextPhi);
    const delta = nextLon - lon, sinDelta = Math.sin(delta), cosDelta = Math.cos(delta);
    excess += 2 * Math.atan2(Math.tan(delta / 2) * (tan + nextTan), 1 + tan * nextTan);
    const initial = (Math.atan2(sinDelta * nextCos, cos * nextSin - sin * nextCos * cosDelta) + 2 * Math.PI) % (2 * Math.PI);
    const final = (Math.atan2(-sinDelta * cos, sin * nextCos - cos * nextSin * cosDelta) + Math.PI) % (2 * Math.PI);
    if (index === 0) firstBearing = initial;
    else course += turn(initial - previousBearing);
    course += turn(final - initial);
    previousBearing = final;
    phi = nextPhi; lon = nextLon; tan = nextTan; cos = nextCos; sin = nextSin;
  }
  course += turn(firstBearing - previousBearing);
  if (Math.abs(course) < Math.PI / 4) excess = Math.abs(excess) - 2 * Math.PI;
  return excess;
}

function sphericalArea(shape: SpatialGeometry): number | null {
  if (shape.isEmpty()) return null;
  if (!['Polygon', 'MultiPolygon'].includes(shape.getGeometryType())) {
    return invalid('When applied to SphericalGeography inputs, ST_Area only supports POLYGON or MULTI_POLYGON. Input type is: ' + shape.getGeometryType());
  }
  let area = 0;
  for (let index = 0; index < shape.getNumGeometries(); index++) {
    const polygon = shape.getGeometryN(index);
    area += Math.abs(sphericalExcess(polygon.getExteriorRing().getCoordinates()));
    for (let hole = 0; hole < polygon.getNumInteriorRing(); hole++) {
      area -= Math.abs(sphericalExcess(polygon.getInteriorRingN(hole).getCoordinates()));
    }
  }
  return Math.abs(area * 6371010 * 6371010);
}

function spatialArray(value: TrinoValue | undefined): readonly TrinoValue[] {
  if (!isArrayValue(value)) return invalid('Expected an array of geometries');
  return value.values;
}

function collect(values: readonly TrinoValue[], union: boolean): GeometryValue {
  let srid = 0;
  const shapes: SpatialGeometry[] = [];
  for (const value of values) {
    if (value === null) continue;
    const item = geometry(value);
    srid = sridOf(srid, item.srid);
    if (!union || !item.shape.isEmpty()) shapes.push(item.shape);
  }
  const factory = new GeometryFactory() as unknown as ReturnType<SpatialGeometry['getFactory']>;
  if (shapes.length === 0) return geometryValue(factory.createGeometryCollection(), srid);
  const collection = factory.createGeometryCollection(shapes);
  if (union) return geometryValue(UnaryUnionOp.union(collection) as SpatialGeometry, srid);
  if (shapes.length === 1) return geometryValue(shapes[0]!, srid);
  const type = shapes[0]!.getGeometryType();
  if (shapes.every((shape) => shape.getGeometryType() === type)) {
    if (type === 'Point') return geometryValue(factory.createMultiPoint(shapes), srid);
    if (type === 'LineString') return geometryValue(factory.createMultiLineString(shapes), srid);
    if (type === 'Polygon') return geometryValue(factory.createMultiPolygon(shapes), srid);
  }
  return geometryValue(collection, srid);
}

function arrayOfShapes(shapes: readonly SpatialGeometry[], srid: number): TrinoValue {
  return coerceNestedValue(shapes.map((shape) => geometryValue(shape, srid)), arrayType('geometry'));
}

function convexHull(shape: SpatialGeometry): SpatialGeometry {
  const unique: Position[] = [];
  for (const coordinate of shape.getCoordinates()) {
    if (!unique.some((point) => point.x === coordinate.x && point.y === coordinate.y)) unique.push(coordinate);
    if (unique.length > 2) {
      const hull = new ConvexHull(shape).getConvexHull() as SpatialGeometry;
      if (hull.getGeometryType() !== 'LineString') return hull;
      const ends = hull.getCoordinates();
      if (ends.length === 2 && (ends[0]!.y > ends[1]!.y
        || ends[0]!.y === ends[1]!.y && ends[0]!.x > ends[1]!.x)) ends.reverse();
      return shape.getFactory().createLineString(ends);
    }
  }
  if (unique.length !== 2) return new ConvexHull(shape).getConvexHull() as SpatialGeometry;
  // JTS returns two distinct coordinates in Java HashSet iteration order.
  const hash = (point: Position): number => {
    const bits = new DataView(new ArrayBuffer(8));
    const coordinateHash = (value: number): number => {
      bits.setFloat64(0, value);
      return bits.getInt32(0) ^ bits.getInt32(4);
    };
    const value = (Math.imul(17 * 37 + coordinateHash(point.x), 37) + coordinateHash(point.y)) | 0;
    return (value ^ (value >>> 16)) & 15;
  };
  if (hash(unique[0]!) > hash(unique[1]!)) unique.reverse();
  return shape.getFactory().createLineString(unique);
}

export function mergeGeometrySrid(left: number, right: number): number {
  return sridOf(left, right);
}

export function collectGeometries(values: readonly GeometryValue[]): GeometryValue {
  return collect(values, false);
}

export function combineSpatialAggregate(
  mode: 'hull' | 'union', left: GeometryValue | null, right: GeometryValue,
): GeometryValue {
  try {
    const shape = readGeometry(right);
    if (left === null) return mode === 'hull' ? geometryValue(convexHull(shape), right.srid) : right;
    const srid = sridOf(left.srid, right.srid);
    if (shape.isEmpty()) return { ...left, srid };
    if (mode === 'union') return collect([left, right], true);
    const first = readGeometry(left);
    const collection = first.getFactory().createGeometryCollection([first, convexHull(shape)]);
    return geometryValue(convexHull(collection), srid);
  } catch (error) {
    if (error instanceof TrinoSqlError) throw error;
    return invalid(error instanceof Error ? error.message : 'Invalid geometry');
  }
}

function interpolate(shape: SpatialGeometry, fraction: number): SpatialGeometry {
  if (!(fraction >= 0 && fraction <= 1)) return invalid('fraction must be between 0 and 1');
  const indexed = new LengthIndexedLine(shape);
  return indexed.extractPoint(fraction * shape.getLength()) instanceof Coordinate
    ? shape.getFactory().createPoint(indexed.extractPoint(fraction * shape.getLength()))
    : invalid('Cannot interpolate point');
}

function decodePolyline(input: string): SpatialGeometry {
  let index = 0, latitude = 0, longitude = 0;
  const coordinates: Position[] = [];
  const delta = (): number => {
    let value = 1, shift = 0, byte: number;
    do {
      if (index >= input.length || shift > 35) {
        throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Invalid encoded polyline');
      }
      byte = input.charCodeAt(index++) - 64;
      value = (value + (byte << shift)) | 0;
      shift += 5;
    } while (byte >= 31);
    return (value & 1) !== 0 ? ~(value >> 1) : value >> 1;
  };
  while (index < input.length) {
    latitude = (latitude + delta()) | 0;
    longitude = (longitude + delta()) | 0;
    coordinates.push(new Coordinate(longitude * 1e-5, latitude * 1e-5));
  }
  const factory = new GeometryFactory() as unknown as ReturnType<SpatialGeometry['getFactory']>;
  return factory.createLineString(coordinates.length < 2 ? [] : coordinates);
}

function encodePolyline(shape: SpatialGeometry): string {
  validate(shape, 'encode_polyline', ['LineString', 'MultiPoint']);
  let latitude = 0n, longitude = 0n, output = '';
  const encode = (delta: bigint): void => {
    let value = delta < 0n ? ~(delta << 1n) : delta << 1n;
    while (value >= 32n) {
      output += String.fromCharCode(Number((value & 31n) | 32n) + 63);
      value >>= 5n;
    }
    output += String.fromCharCode(Number(value) + 63);
  };
  for (const coordinate of shape.getCoordinates()) {
    const lat = BigInt(Math.round(coordinate.y * 100_000));
    const lon = BigInt(Math.round(coordinate.x * 100_000));
    encode(lat - latitude);
    encode(lon - longitude);
    latitude = lat; longitude = lon;
  }
  return output;
}

export function evaluateSpatialFunction(name: string, args: readonly TrinoValue[], types: readonly TrinoType[]): TrinoValue {
  const normalized = name.toLowerCase();
  const bound = signature(normalized, types);
  if (args.some((value) => value === null)) return null;
  try {
    switch (normalized) {
      case 'spatial_partitions': {
        const ids = spatialPartitionIds(args[0]!, args[1]!, args[2] === undefined ? 0 : number(args[2]));
        return ids === null ? null : coerceNestedValue(ids, arrayType('integer'));
      }
      case 'great_circle_distance':
        return greatCircleDistance(number(args[0]), number(args[1]), number(args[2]), number(args[3]));
      case 'st_point': {
        const x = number(args[0]), y = number(args[1]);
        const hasZ = bound.arguments[2] === 'double';
        const z = hasZ ? number(args[2]) : undefined;
        if (z !== undefined) finiteZ(z);
        const srid = bound.arguments.at(-1) === 'integer' ? number(args.at(-1)) : 0;
        return geometryValue(point(x, y, z), srid);
      }
      case 'st_geometryfromtext':
      case 'st_linefromtext':
      case 'st_polygon':
      case 'st_geomfromewkt': {
        let wkt = text(args[0]), srid = 0;
        if (normalized === 'st_geomfromewkt' && /^SRID=/i.test(wkt)) {
          const match = /^SRID=([+-]?\d+);([\s\S]*)$/i.exec(wkt);
          if (match === null || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) < -2147483648 || Number(match[1]) > 2147483647) {
            return invalid('Invalid EWKT: ' + wkt);
          }
          srid = Number(match[1]); wkt = match[2]!;
        }
        const shape = readWkt(wkt);
        if (normalized === 'st_linefromtext') validate(shape, 'ST_LineFromText', ['LineString']);
        if (normalized === 'st_polygon') validate(shape, 'ST_Polygon', ['Polygon']);
        return geometryValue(shape, srid);
      }
      case 'st_geomfrombinary': {
        if (!(args[0] instanceof Uint8Array)) return invalid('Invalid WKB');
        const { geometry: shape, srid } = readWkb(args[0]);
        return geometryValue(shape, srid);
      }
      case 'st_geomfromkml': {
        const shape = readKml(text(args[0]));
        return shape === null ? null : geometryValue(shape);
      }
      case 'geometry_from_hadoop_shape': {
        if (!(args[0] instanceof Uint8Array)) return invalid('Invalid Hadoop shape');
        const { geometry: shape, srid } = readHadoopShape(args[0]);
        return geometryValue(shape, srid);
      }
      case 'from_geojson_geometry': {
        const { geometry: shape, srid } = readGeoJson(text(args[0]));
        return geometryValue(shape, srid, 'sphericalgeography');
      }
      case 'from_encoded_polyline':
        return geometryValue(decodePolyline(text(args[0])));
      case 'st_collect':
      case 'geometry_union':
        return collect(spatialArray(args[0]), normalized === 'geometry_union');
      case 'st_polygonize': {
        const polygonizer = new Polygonizer();
        let srid = 0;
        for (const value of spatialArray(args[0])) {
          if (value === null) continue;
          const item = geometry(value);
          srid = sridOf(srid, item.srid);
          polygonizer.add(item.shape);
        }
        return geometryValue(polygonizer.getGeometry() as SpatialGeometry, srid);
      }
      case 'st_linestring':
      case 'st_multipoint':
      case 'st_makeline': {
        const values = spatialArray(args[0]);
        let srid = 0;
        const shapes: SpatialGeometry[] = [];
        const coordinates: Position[] = [];
        for (let index = 0; index < values.length; index++) {
          const value = values[index];
          if (value === null) return invalid('Invalid input to ' + name + ': null at index ' + (index + 1));
          const item = geometry(value);
          srid = sridOf(srid, item.srid);
          if (normalized !== 'st_makeline' && item.shape.getGeometryType() !== 'Point') {
            return invalid(name + ' takes only an array of valid points');
          }
          if (item.shape.isEmpty()) {
            if (normalized === 'st_makeline') continue;
            return invalid('Invalid input to ' + name + ': empty point at index ' + (index + 1));
          }
          if (normalized === 'st_multipoint') shapes.push(item.shape);
          else {
            if (!['Point', 'LineString'].includes(item.shape.getGeometryType())) return invalid('ST_MakeLine only applies to POINT or LINE_STRING inputs');
            for (const coordinate of item.shape.getCoordinates()) {
              const previous = coordinates.at(-1);
              const same = previous !== undefined && previous.x === coordinate.x && previous.y === coordinate.y
                && (previous.z === coordinate.z || Number.isNaN(previous.z) && Number.isNaN(coordinate.z));
              if (same && normalized === 'st_linestring') return invalid('Invalid input to ST_LineString: consecutive duplicate points at index ' + (index + 1));
              if (!same) coordinates.push(coordinate);
            }
          }
        }
        const factory = new GeometryFactory() as unknown as ReturnType<SpatialGeometry['getFactory']>;
        if (normalized === 'st_multipoint') return shapes.length === 0 ? null : geometryValue(factory.createMultiPoint(shapes), srid);
        return geometryValue(factory.createLineString(coordinates.length < 2 ? [] : coordinates), srid);
      }
    }

    const first = geometry(args[0]);
    const shape = first.shape, srid = first.srid;
    const result = (value: SpatialGeometry): GeometryValue => geometryValue(value, srid);
    const kind = shape.getGeometryType();
    const empty = shape.isEmpty();
    const coord = shape.getCoordinate();
    const envelope = shape.getEnvelopeInternal();
    switch (normalized) {
      case 'to_geometry': return geometryValue(shape, srid);
      case 'to_spherical_geography':
        spherical(shape);
        return geometryValue(shape, srid, 'sphericalgeography');
      case 'to_geojson_geometry': return writeGeoJson(shape);
      case 'to_encoded_polyline': return encodePolyline(shape);
      case 'st_astext': return writeTrinoWkt(shape);
      case 'st_asewkt': return (srid === 0 ? '' : 'SRID=' + srid + ';') + writeTrinoWkt(shape);
      case 'st_asbinary': return writeWkb(shape, srid, false);
      case 'st_asewkb': return writeWkb(shape, srid, true);
      case 'st_srid': return srid;
      case 'st_setsrid': return geometryValue(shape, number(args[1]));
      case 'st_transform':
      case 'st_transformxy': {
        const target = number(args[1]);
        return geometryValue(transformGeometry(shape, srid, target, normalized === 'st_transformxy'), target);
      }
      case 'st_geometrytype': return ({
        Point: 'ST_Point', MultiPoint: 'ST_MultiPoint', LineString: 'ST_LineString',
        MultiLineString: 'ST_MultiLineString', Polygon: 'ST_Polygon', MultiPolygon: 'ST_MultiPolygon',
        GeometryCollection: 'ST_GeomCollection',
      } as Record<string, string>)[kind] ?? invalid('Unsupported geometry type');
      case 'st_coorddim': return shape.getCoordinates().some((p) => p.z !== undefined && !Number.isNaN(p.z)) ? 3 : 2;
      case 'st_dimension': return shape.getDimension();
      case 'st_isempty': return empty;
      case 'st_issimple': return empty || IsSimpleOp.isSimple(shape);
      case 'st_isvalid': return new IsValidOp(shape).isValid();
      case 'geometry_invalid_reason': {
        const operation = new IsValidOp(shape);
        if (operation.isValid()) return null;
        const error = operation.getValidationError();
        if (error === null) return null;
        const coordinate = error.getCoordinate();
        return error.getMessage() + (coordinate === null ? '' : ' at or near (' +
          formatFloatingPointKey(coordinate.x, false) + ' ' + formatFloatingPointKey(coordinate.y, false) + ')');
      }
      case 'st_area': return first.type === 'sphericalgeography' ? sphericalArea(shape) : shape.getArea();
      case 'st_length': {
        if (first.type !== 'sphericalgeography') {
          validate(shape, 'ST_Length', ['LineString', 'MultiLineString']);
          return shape.getLength();
        }
        if (empty) return null;
        validate(shape, 'ST_Length', ['LineString', 'MultiLineString']);
        let distance = 0;
        for (let index = 0; index < shape.getNumGeometries(); index++) {
          const points = shape.getGeometryN(index).getCoordinates();
          for (let i = 1; i < points.length; i++) {
            const a = points[i - 1]!, b = points[i]!;
            distance += greatCircleDistance(a.y, a.x, b.y, b.x);
          }
        }
        return distance * 1000;
      }
      case 'st_xmin': return envelope.isNull() ? null : envelope.getMinX();
      case 'st_xmax': return envelope.isNull() ? null : envelope.getMaxX();
      case 'st_ymin': return envelope.isNull() ? null : envelope.getMinY();
      case 'st_ymax': return envelope.isNull() ? null : envelope.getMaxY();
      case 'st_x':
      case 'st_y':
      case 'st_z':
        validate(shape, name.toUpperCase().replace('ST_', 'ST_'), ['Point']);
        if (coord === null) return null;
        return normalized === 'st_x' ? coord.x : normalized === 'st_y' ? coord.y
          : coord.z === undefined || Number.isNaN(coord.z) ? null : coord.z;
      case 'st_numgeometries': return empty ? 0 : kind.startsWith('Multi') || kind === 'GeometryCollection' ? shape.getNumGeometries() : 1;
      case 'st_numpoints': return BigInt(shape.getNumPoints());
      case 'st_numinteriorring':
        validate(shape, 'ST_NumInteriorRing', ['Polygon']);
        return empty ? null : BigInt(shape.getNumInteriorRing());
      case 'st_geometryn': {
        const index = number(args[1]) - 1;
        if (empty || index < 0 || index >= shape.getNumGeometries()) return null;
        return result(shape.getGeometryN(index));
      }
      case 'st_geometries':
        return empty ? null : arrayOfShapes(Array.from({ length: shape.getNumGeometries() }, (_, index) => shape.getGeometryN(index)), srid);
      case 'st_pointn': {
        validate(shape, 'ST_PointN', ['LineString']);
        const index = number(args[1]) - 1;
        return index < 0 || index >= shape.getNumPoints() ? null : result(shape.getPointN(index));
      }
      case 'st_startpoint':
      case 'st_endpoint':
        validate(shape, normalized === 'st_startpoint' ? 'ST_StartPoint' : 'ST_EndPoint', ['LineString']);
        return empty ? null : result(normalized === 'st_startpoint' ? shape.getStartPoint() : shape.getEndPoint());
      case 'st_exteriorring':
        validate(shape, 'ST_ExteriorRing', ['Polygon']);
        return empty ? null : result(shape.getExteriorRing());
      case 'st_interiorringn': {
        validate(shape, 'ST_InteriorRingN', ['Polygon']);
        const index = number(args[1]) - 1;
        return index < 0 || index >= shape.getNumInteriorRing() ? null : result(shape.getInteriorRingN(index));
      }
      case 'st_interiorrings':
        validate(shape, 'ST_InteriorRings', ['Polygon']);
        return empty ? null : arrayOfShapes(Array.from({ length: shape.getNumInteriorRing() }, (_, index) => shape.getInteriorRingN(index)), srid);
      case 'st_points':
        return empty ? null : arrayOfShapes(shape.getCoordinates().map((p) => point(p.x, p.y, p.z !== undefined && !Number.isNaN(p.z) ? p.z : undefined)), srid);
      case 'st_isclosed':
        validate(shape, 'ST_IsClosed', ['LineString', 'MultiLineString']);
        return Array.from({ length: shape.getNumGeometries() }, (_, index) => shape.getGeometryN(index)).every((part) => part.isClosed());
      case 'st_isring':
        validate(shape, 'ST_IsRing', ['LineString']);
        return shape.isRing();
      case 'st_centroid': {
        validate(shape, 'ST_Centroid', ['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon']);
        if (kind === 'Point') return result(shape);
        if (empty) return result(shape.getFactory().createPoint());
        return result(shape.getFactory().createPoint(Centroid.getCentroid(shape)));
      }
      case 'st_pointonsurface':
        return empty ? null : result(shape.getFactory().createPoint(InteriorPoint.getInteriorPoint(shape)));
      case 'st_convexhull':
        return empty || kind === 'Point' ? result(shape) : result(convexHull(shape));
      case 'st_orientedenvelope':
        if (empty) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Cannot compute an oriented envelope for an empty geometry');
        return result(MinimumDiameter.getMinimumRectangle(shape) as SpatialGeometry);
      case 'st_minimumboundingcircle':
        return result(new MinimumBoundingCircle(shape).getCircle() as SpatialGeometry);
      case 'st_voronoipolygons': {
        const tolerance = args[1] === undefined ? 0 : number(args[1]);
        if (Number.isNaN(tolerance)) return invalid('tolerance is NaN');
        if (!Number.isFinite(tolerance)) return invalid('tolerance is infinite');
        if (tolerance < 0) return invalid('tolerance is negative');
        if (empty) return result(readWkt('GEOMETRYCOLLECTION EMPTY'));
        const builder = new VoronoiDiagramBuilder();
        builder.setSites(shape);
        builder.setTolerance(tolerance);
        return result(builder.getDiagram(shape.getFactory()) as SpatialGeometry);
      }
      case 'st_boundary': return result(shape.getBoundary());
      case 'st_envelope':
        return result(empty ? readWkt('POLYGON EMPTY') : shape.getFactory().toGeometry(envelope));
      case 'st_envelopeaspts':
        return empty ? null : arrayOfShapes([point(envelope.getMinX(), envelope.getMinY()), point(envelope.getMaxX(), envelope.getMaxY())], srid);
      case 'st_buffer': {
        const distance = number(args[1]);
        if (Number.isNaN(distance)) return invalid('distance is NaN');
        if (distance < 0) return invalid('distance is negative');
        if (distance === 0) return result(shape);
        return empty ? null : result(BufferOp.bufferOp(shape, distance) as SpatialGeometry);
      }
      case 'st_force2d':
      case 'st_force3d': {
        const z = args[1] === undefined ? 0 : number(args[1]);
        if (normalized === 'st_force3d') finiteZ(z);
        for (const p of shape.getCoordinates()) {
          if (normalized === 'st_force2d') p.z = NaN;
          else if (p.z === undefined || Number.isNaN(p.z)) p.z = z;
        }
        return result(shape);
      }
      case 'st_multi': {
        const multi = kind === 'Point' ? 'MultiPoint' : kind === 'LineString' ? 'MultiLineString' : kind === 'Polygon' ? 'MultiPolygon' : undefined;
        if (multi === undefined) return result(shape);
        const factory = shape.getFactory();
        return result(multi === 'MultiPoint' ? factory.createMultiPoint(empty ? [] : [shape])
          : multi === 'MultiLineString' ? factory.createMultiLineString(empty ? [] : [shape])
            : factory.createMultiPolygon(empty ? [] : [shape]));
      }
      case 'st_makepolygon': {
        validate(shape, 'ST_MakePolygon', ['LineString']);
        if (empty) return result(readWkt('POLYGON EMPTY'));
        const shell = shape.getCoordinates();
        const closed = (points: readonly Position[], label: string): void => {
          if (points.length === 0 || points[0]!.x !== points.at(-1)!.x || points[0]!.y !== points.at(-1)!.y) invalid('ST_MakePolygon ' + label + ' must be closed');
          if (points.length < 4) invalid('ST_MakePolygon ' + label + ' must have at least four points');
        };
        closed(shell, 'shell');
        let combinedSrid = srid;
        const rings: Position[][] = [shell];
        if (args[1] !== undefined) {
          const holes = spatialArray(args[1]);
          for (let index = 0; index < holes.length; index++) {
            if (holes[index] === null) return invalid('Invalid input to ST_MakePolygon: null hole at index ' + (index + 1));
            const hole = geometry(holes[index]);
            validate(hole.shape, 'ST_MakePolygon', ['LineString']);
            combinedSrid = sridOf(combinedSrid, hole.srid);
            if (hole.shape.isEmpty()) continue;
            const points = hole.shape.getCoordinates();
            closed(points, 'hole at index ' + (index + 1));
            rings.push(points);
          }
        }
        const ring = (points: readonly Position[]): string => '(' + points.map((p) =>
          [p.x, p.y, ...(p.z === undefined || Number.isNaN(p.z) ? [] : [p.z])].join(' ')).join(', ') + ')';
        return geometryValue(readWkt('POLYGON (' + rings.map(ring).join(', ') + ')'), combinedSrid);
      }
      case 'st_normalize': {
        const copy = shape.copy();
        copy.normalize();
        return result(copy);
      }
      case 'simplify_geometry': {
        const tolerance = number(args[1]);
        if (Number.isNaN(tolerance)) return invalid('distanceTolerance is NaN');
        if (tolerance < 0) return invalid('distanceTolerance is negative');
        return tolerance === 0 ? result(shape) : result(TopologyPreservingSimplifier.simplify(shape, tolerance) as SpatialGeometry);
      }
      case 'st_reduceprecision': {
        const grid = number(args[1]);
        if (!Number.isFinite(grid) || grid <= 0) return invalid('gridSize must be positive');
        return result(GeometryPrecisionReducer.reduce(shape, new PrecisionModel(1 / grid)) as SpatialGeometry);
      }
      case 'st_linemerge': {
        if (!['LineString', 'MultiLineString'].includes(kind)) return result(readWkt('GEOMETRYCOLLECTION EMPTY'));
        const merger = new LineMerger();
        merger.add(shape);
        const merged = merger.getMergedLineStrings().toArray() as SpatialGeometry[];
        if (merged.length === 0) return result(readWkt('GEOMETRYCOLLECTION EMPTY'));
        return result(merged.length === 1 ? merged[0]! : shape.getFactory().createMultiLineString(merged));
      }
      case 'line_interpolate_point':
      case 'line_interpolate_points': {
        if (empty) return null;
        validate(shape, 'line_interpolate_point', ['LineString']);
        const fraction = number(args[1]);
        if (!(fraction >= 0 && fraction <= 1)) return invalid('fraction must be between 0 and 1');
        if (normalized === 'line_interpolate_point') return result(interpolate(shape, fraction));
        const count = fraction === 0 || fraction === 1 ? 1 : Math.floor(1 / fraction);
        if (count > 1_000_000) return invalid('Too many interpolated points');
        return arrayOfShapes(Array.from({ length: count }, (_, index) => interpolate(shape, fraction === 0 ? 0 : (index + 1) * fraction)), srid);
      }
    }

    const second = geometry(args[1]);
    const other = second.shape;
    const combinedSrid = sridOf(srid, second.srid);
    if (normalized === 'geometry_nearest_points') {
      if (empty || other.isEmpty()) return null;
      const points = DistanceOp.nearestPoints(shape, other) as Position[];
      return coerceNestedValue(points.map((coordinate) => geometryValue(
        shape.getFactory().createPoint(coordinate), combinedSrid,
      )), rowType([{ type: 'geometry' }, { type: 'geometry' }]));
    }
    if (normalized === 'st_distance') {
      if (empty || other.isEmpty()) return null;
      if (first.type === 'sphericalgeography') {
        validate(shape, 'ST_Distance', ['Point']); validate(other, 'ST_Distance', ['Point']);
        const a = shape.getCoordinate()!, b = other.getCoordinate()!;
        return greatCircleDistance(a.y, a.x, b.y, b.x) * 1000;
      }
      return DistanceOp.distance(shape, other) as number;
    }
    if (normalized === 'line_locate_point') {
      validate(shape, 'line_locate_point', ['LineString', 'MultiLineString']);
      validate(other, 'line_locate_point', ['Point']);
      if (empty || other.isEmpty()) return null;
      return (new LengthIndexedLine(shape).indexOf(other.getCoordinate()) as number) / shape.getLength();
    }
    switch (normalized) {
      case 'st_contains': return Boolean(RelateOp.contains(shape, other));
      case 'st_within': return Boolean(RelateOp.contains(other, shape));
      case 'st_crosses': return Boolean(RelateOp.crosses(shape, other));
      case 'st_disjoint': return RelateOp.disjoint(shape, other);
      case 'st_equals': return Boolean(RelateOp.equalsTopo(shape, other));
      case 'st_intersects': return Boolean(RelateOp.intersects(shape, other));
      case 'st_overlaps': return Boolean(RelateOp.overlaps(shape, other));
      case 'st_touches': return Boolean(RelateOp.touches(shape, other));
      case 'st_relate': return Boolean(RelateOp.relate(shape, other).matches(text(args[2])));
      case 'st_union': return collect([args[0]!, args[1]!], true);
      case 'st_difference': return geometryValue(OverlayOp.difference(shape, other) as SpatialGeometry, combinedSrid);
      case 'st_intersection': return geometryValue(OverlayOp.intersection(shape, other) as SpatialGeometry, combinedSrid);
      case 'st_symdifference': return geometryValue(OverlayOp.symDifference(shape, other) as SpatialGeometry, combinedSrid);
    }
    return invalid('Unsupported spatial function ' + name);
  } catch (error) {
    if (error instanceof TrinoSqlError) throw error;
    return invalid(error instanceof Error ? error.message : 'Invalid geometry');
  }
}
