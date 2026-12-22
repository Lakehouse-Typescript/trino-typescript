import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import proj4 from 'proj4';
import { TrinoSqlError } from './errors.js';
import type { SpatialGeometry } from './geometry-io.js';
import { transverseMercator, type CoordinateProjection } from './transverse-mercator.js';
import { mercator } from './mercator.js';

interface CatalogEntry {
  readonly block: number;
  readonly offset: number;
  readonly length: number;
}

interface Section {
  readonly entries: ReadonlyMap<number, CatalogEntry>;
  readonly blocks: readonly { readonly data: Buffer; readonly length: number }[];
  readonly expanded: Map<number, Buffer>;
}

interface Catalog {
  readonly crs: Section;
  readonly operations: Section;
  readonly pairs: ReadonlyMap<string, readonly number[]>;
  geographicCodes?: ReadonlyMap<string, readonly number[]>;
}

let catalog: Catalog | undefined;
const transforms = new Map<string, Pick<CoordinateProjection, 'forward'>>();
const transformFailure = 'Cannot handle this instance of ‘MathTransform2D’ because arbitrary implementations are not yet supported.';

function loadCatalog(): Catalog {
  if (catalog !== undefined) return catalog;
  const bytes = readFileSync(new URL('../data/epsg-catalog.bin', import.meta.url));
  let offset = 0;
  const integer = (): number => {
    const value = bytes.readInt32BE(offset);
    offset += 4;
    return value;
  };
  if (integer() !== 0x54524745 || integer() !== 1) throw new Error('Invalid EPSG catalog');
  const section = (): Section => {
    const entries = new Map<number, CatalogEntry>();
    const count = integer();
    for (let index = 0; index < count; index++) {
      entries.set(integer(), { block: integer(), offset: integer(), length: integer() });
    }
    const blocks: { data: Buffer; length: number }[] = [];
    const blockCount = integer();
    for (let index = 0; index < blockCount; index++) {
      const length = integer(), compressedLength = integer();
      blocks.push({ data: bytes.subarray(offset, offset + compressedLength), length });
      offset += compressedLength;
    }
    return { entries, blocks, expanded: new Map() };
  };
  const crs = section(), operations = section(), pairs = new Map<string, number[]>();
  const pairCount = integer();
  for (let index = 0; index < pairCount; index++) {
    const source = integer(), target = integer(), count = integer();
    pairs.set(source + ':' + target, Array.from({ length: count }, integer));
  }
  catalog = { crs, operations, pairs };
  return catalog;
}

function wkt(data: Section, code: number): string | undefined {
  const entry = data.entries.get(code);
  if (entry === undefined) return undefined;
  let block = data.expanded.get(entry.block);
  if (block === undefined) {
    const compressed = data.blocks[entry.block]!;
    block = zstdDecompressSync(compressed.data);
    if (block.length !== compressed.length) throw new Error('Invalid EPSG catalog block');
    if (data.expanded.size >= 16) data.expanded.delete(data.expanded.keys().next().value!);
    data.expanded.set(entry.block, block);
  }
  return block.toString('utf8', entry.offset, entry.offset + entry.length);
}

function crs(code: number): string {
  const definition = wkt(loadCatalog().crs, code);
  if (definition === undefined) throw new Error('No EPSG CoordinateReferenceSystem for code ' + code);
  const dimensions = [...definition.matchAll(/\bCS\[[^,]+,\s*(\d+)\]/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  if (dimensions !== 2) throw new Error('ST_Transform only supports two-dimensional CRS. SRID ' + code + ' has dimension ' + dimensions);
  return definition;
}

function datum(wkt: string): string | undefined {
  return /\b(?:ENSEMBLE|DATUM)\["([^"]+)"/.exec(wkt)?.[1];
}

function ellipsoid(wkt: string): readonly [number, number] | undefined {
  const match = /\bELLIPSOID\["[^"]+",\s*([\d.]+),\s*([\d.]+)/.exec(wkt);
  return match === null ? undefined : [Number(match[1]), Number(match[2])];
}

function geographicCode(code: number, definition: string): number | undefined {
  if (definition.startsWith('GEOGCRS[')) return code;
  const data = loadCatalog();
  if (data.geographicCodes === undefined) {
    const codes = new Map<string, number[]>();
    for (const candidate of data.crs.entries.keys()) {
      const value = wkt(data.crs, candidate)!;
      if (!value.startsWith('GEOGCRS[') || !/\bCS\[ellipsoidal,\s*2\]/.test(value)) continue;
      const name = datum(value);
      if (name === undefined) continue;
      const matches = codes.get(name) ?? [];
      matches.push(candidate);
      codes.set(name, matches);
    }
    data.geographicCodes = codes;
  }
  return (data.geographicCodes.get(datum(definition) ?? '') ?? [])
    .find((candidate) => data.pairs.has(candidate + ':4326'));
}

function bounds(wkt: string): readonly number[] | undefined {
  const match = /\bBBOX\[\s*([-+\d.]+),\s*([-+\d.]+),\s*([-+\d.]+),\s*([-+\d.]+)\s*\]/.exec(wkt);
  return match === null ? undefined : match.slice(1).map(Number);
}

function intersectionArea(left: readonly number[] | undefined, right: readonly number[] | undefined): number {
  if (left === undefined || right === undefined) return 0;
  const south = Math.max(left[0]!, right[0]!), north = Math.min(left[2]!, right[2]!);
  if (north <= south) return 0;
  const intervals = (box: readonly number[]): readonly (readonly [number, number])[] => box[1]! <= box[3]!
    ? [[box[1]!, box[3]!]] : [[box[1]!, 180], [-180, box[3]!]];
  let width = 0;
  for (const [a, b] of intervals(left)) for (const [c, d] of intervals(right)) {
    width += Math.max(0, Math.min(b, d) - Math.max(a, c));
  }
  return width * (Math.sin(north * Math.PI / 180) - Math.sin(south * Math.PI / 180));
}

function datumShift(code: number, definition: string): readonly number[] | undefined {
  const geographic = geographicCode(code, definition);
  if (geographic === undefined) return undefined;
  const data = loadCatalog();
  let best: { area: number; accuracy: number; parameters: number[] } | undefined;
  const areaOfInterest = bounds(definition);
  for (const operation of data.pairs.get(geographic + ':4326') ?? []) {
    const value = wkt(data.operations, operation);
    if (value === undefined || !value.startsWith('COORDINATEOPERATION[')) continue;
    const method = /\bMETHOD\["([^"]+)"/.exec(value)?.[1];
    if (method === undefined || !/^(Geocentric translations|Position Vector transformation|Coordinate Frame rotation) \(geog2D domain\)$/.test(method)) continue;
    const accuracy = Number(/\bOPERATIONACCURACY\[([-+\d.eE]+)/.exec(value)?.[1] ?? Infinity);
    const area = intersectionArea(areaOfInterest, bounds(value));
    if (best !== undefined && (best.area > area || best.area === area && best.accuracy <= accuracy)) continue;
    const parameters = new Map<string, number>();
    for (const match of value.matchAll(/\bPARAMETER\["([^"]+)",\s*([-+\d.eE]+),\s*(ANGLEUNIT|LENGTHUNIT|SCALEUNIT)\["[^"]+",\s*([-+\d.eE]+)/g)) {
      const unit = Number(match[4]);
      const factor = match[3] === 'ANGLEUNIT' ? unit * 180 / Math.PI * 3600 : match[3] === 'SCALEUNIT' ? unit * 1e6 : unit;
      parameters.set(match[1]!, Number(match[2]) * factor);
    }
    const shift = ['X-axis translation', 'Y-axis translation', 'Z-axis translation'].map((name) => parameters.get(name) ?? 0);
    if (method !== 'Geocentric translations (geog2D domain)') {
      const sign = method.startsWith('Coordinate Frame') ? -1 : 1;
      shift.push(...['X-axis rotation', 'Y-axis rotation', 'Z-axis rotation'].map((name) => sign * (parameters.get(name) ?? 0)),
        parameters.get('Scale difference') ?? 0);
    }
    best = { area, accuracy, parameters: shift };
  }
  return best?.parameters;
}

function changeEllipsoid(coordinate: number[], source: readonly [number, number]): number[] {
  const latitude = coordinate[1]! * Math.PI / 180;
  const flattening = source[1] === 0 ? 0 : 1 / source[1], eccentricity = flattening * (2 - flattening);
  const sin = Math.sin(latitude), cos = Math.cos(latitude);
  const normal = source[0] / Math.sqrt(1 - eccentricity * sin * sin);
  const horizontal = normal * cos, vertical = normal * (1 - eccentricity) * sin;
  const wgsFlattening = 1 / 298.257223563, wgsEccentricity = wgsFlattening * (2 - wgsFlattening);
  let result = Math.atan2(vertical, horizontal * (1 - wgsEccentricity));
  for (let index = 0; index < 12; index++) {
    const sine = Math.sin(result);
    const radius = 6378137 / Math.sqrt(1 - wgsEccentricity * sine * sine);
    const next = Math.atan2(vertical + wgsEccentricity * radius * sine, horizontal);
    if (next === result) break;
    result = next;
  }
  return [coordinate[0]!, result * 180 / Math.PI];
}

function geographicDefinition(definition: string): string {
  const axes = ellipsoid(definition);
  if (axes === undefined) throw new Error(transformFailure);
  return '+proj=longlat +a=' + axes[0] + (axes[1] === 0 ? ' +b=' + axes[0] : ' +rf=' + axes[1]) + ' +no_defs';
}

function projection(wkt: string): string {
  if (!/\bMETHOD\["Lambert Cylindrical Equal Area"/.test(wkt)) return wkt;
  const ellipsoid = /\bELLIPSOID\["[^"]+",\s*([\d.]+),\s*([\d.]+)/.exec(wkt);
  if (ellipsoid === null) return wkt;
  const parameters = new Map<string, number>();
  for (const match of wkt.matchAll(/\bPARAMETER\["([^"]+)",\s*([-+\d.eE]+),\s*(ANGLEUNIT|LENGTHUNIT|SCALEUNIT)\["[^"]+",\s*([-+\d.eE]+)/g)) {
    const factor = Number(match[3] === 'ANGLEUNIT' ? Number(match[4]) * 180 / Math.PI : match[4]);
    parameters.set(match[1]!, Number(match[2]) * factor);
  }
  const unit = [...wkt.matchAll(/\bLENGTHUNIT\["[^"]+",\s*([-+\d.eE]+)/g)].at(-1)?.[1] ?? '1';
  return '+proj=cea +a=' + ellipsoid[1] + ' +rf=' + ellipsoid[2]
    + ' +lat_ts=' + (parameters.get('Latitude of 1st standard parallel') ?? 0)
    + ' +lon_0=' + (parameters.get('Longitude of natural origin') ?? 0)
    + ' +x_0=' + (parameters.get('False easting') ?? 0)
    + ' +y_0=' + (parameters.get('False northing') ?? 0) + ' +to_meter=' + unit + ' +no_defs';
}

function projectionWithoutDatum(wkt: string): InstanceType<typeof proj4.Proj> {
  const { datum: _datum, ...definition } = new proj4.Proj(projection(wkt));
  const clean = definition as typeof definition & { datum_params?: string | number[]; nadgrids?: string };
  delete clean.datum_params;
  delete clean.nadgrids;
  return new proj4.Proj({ ...clean, datumCode: 'none' });
}

function converter(source: number, target: number): Pick<CoordinateProjection, 'forward'> {
  const key = source + ':' + target;
  let transform = transforms.get(key);
  if (transform === undefined) {
    const sourceWkt = crs(source), targetWkt = crs(target), wgs = datum(crs(4326));
    const sourceDatum = datum(sourceWkt), targetDatum = datum(targetWkt);
    let shift: readonly number[] | undefined;
    if (sourceDatum !== targetDatum) {
      const sourceShift = sourceDatum === wgs ? [0, 0, 0] : datumShift(source, sourceWkt);
      const targetShift = targetDatum === wgs ? [0, 0, 0] : datumShift(target, targetWkt);
      const sourceAxes = ellipsoid(sourceWkt), targetAxes = ellipsoid(targetWkt);
      const sameAxes = sourceAxes !== undefined && targetAxes !== undefined
        && sourceAxes[0] === targetAxes[0] && sourceAxes[1] === targetAxes[1];
      const zero = (values: readonly number[] | undefined): boolean => values !== undefined && values.every((value) => value === 0);
      if (targetDatum === wgs && sourceShift !== undefined) shift = sourceShift;
      else if (!(sameAxes && zero(sourceShift) && zero(targetShift))) throw new Error(transformFailure);
    }
    const sourceProjection = transverseMercator(sourceWkt) ?? mercator(sourceWkt);
    const targetProjection = transverseMercator(targetWkt) ?? mercator(targetWkt);
    if (sourceProjection === undefined && targetProjection === undefined && shift === undefined) {
      transform = proj4(projectionWithoutDatum(sourceWkt), projectionWithoutDatum(targetWkt));
    } else {
      const geographic = geographicDefinition(sourceWkt);
      const inverse = sourceProjection === undefined ? proj4(projectionWithoutDatum(sourceWkt), geographic) : undefined;
      const zeroShift = shift !== undefined && shift.every((value) => value === 0);
      const shifted = shift === undefined || zeroShift ? undefined : proj4(geographic + ' +towgs84=' + shift.join(','), 'EPSG:4326');
      const forward = targetProjection === undefined ? proj4(shift === undefined ? geographic : 'EPSG:4326', projectionWithoutDatum(targetWkt)) : undefined;
      transform = {
        forward(coordinate) {
          if (coordinate.some(Number.isNaN)) return [NaN, NaN];
          const point = sourceProjection === undefined ? inverse!.forward(coordinate) : sourceProjection.inverse(coordinate);
          const adjusted = zeroShift ? changeEllipsoid(point, ellipsoid(sourceWkt)!) : shifted === undefined ? point : shifted.forward(point);
          return targetProjection === undefined ? forward!.forward(adjusted) : targetProjection.forward(adjusted);
        },
      };
    }
    if (transforms.size >= 1000) transforms.delete(transforms.keys().next().value!);
    transforms.set(key, transform);
  }
  return transform;
}

export function transformGeometry(shape: SpatialGeometry, source: number, target: number, preserveZ: boolean): SpatialGeometry {
  if (source === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Cannot transform geometry with SRID 0; use ST_SetSRID to set the source SRID');
  if (target === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'targetSrid must be non-zero');
  const result = shape.copy();
  if (source === target || shape.isEmpty()) return result;
  let operation: ReturnType<typeof converter>;
  try {
    operation = converter(source, target);
  } catch (error) {
    const message = error instanceof Error && (error.message.startsWith('No EPSG ') || error.message.startsWith('ST_Transform only'))
      ? error.message : transformFailure;
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Cannot transform geometry from SRID ' + source + ' to ' + target + ': ' + message);
  }
  if (!preserveZ && result.getCoordinates().some((point) => point.z !== undefined && !Number.isNaN(point.z))) {
    throw new TrinoSqlError('NOT_SUPPORTED', 'ST_Transform cannot transform Z coordinates using a two-dimensional CRS; use ST_TransformXY to transform X and Y while preserving Z unchanged');
  }
  try {
    for (const point of result.getCoordinates()) {
      const [x, y] = operation.forward([point.x, point.y]);
      point.x = x!;
      point.y = y!;
    }
  } catch {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Cannot transform coordinate from SRID ' + source + ' to ' + target);
  }
  return result;
}
