import Coordinate from 'jsts/org/locationtech/jts/geom/Coordinate.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import { TrinoSqlError } from './errors.js';
import type { SpatialGeometry } from './geometry-io.js';

const factory = new GeometryFactory();
const expectedTypes = [undefined, 1, 3, 5, 8, 3, 5];

export function readHadoopShape(input: Uint8Array): { readonly geometry: SpatialGeometry; readonly srid: number } {
  if (input.length <= 5) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Hadoop shape input is too short');
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const srid = bytes.readInt32LE(0), ogcType = bytes.readInt8(4);
  if (ogcType < 0 || ogcType > 6) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid Hadoop shape type: ' + ogcType);
  const invalid = (): never => { throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid Hadoop shape'); };
  let offset = 5;
  const int = (): number => { const value = bytes.readInt32LE(offset); offset += 4; return value; };
  const double = (): number => { const value = bytes.readDoubleLE(offset); offset += 8; return value; };
  const coordinate = (): InstanceType<typeof Coordinate> => new Coordinate(double(), double());
  const emptyValue = (value: number): boolean => Number.isNaN(value) || Math.abs(value) >= Number.MAX_VALUE;
  const empty = (): SpatialGeometry => {
    switch (ogcType) {
      case 4: return factory.createMultiPoint() as SpatialGeometry;
      case 5: return factory.createMultiLineString() as unknown as SpatialGeometry;
      case 6: return factory.createMultiPolygon() as unknown as SpatialGeometry;
      default: return factory.createPoint() as SpatialGeometry;
    }
  };
  try {
    const type = int();
    if (type !== 0 && ogcType !== 0 && type !== expectedTypes[ogcType]) return invalid();
    if (type === 0) return { geometry: empty(), srid };
    if (type === 1) {
      const point = coordinate();
      const shape = emptyValue(point.x) || emptyValue(point.y) ? empty() : factory.createPoint(point) as SpatialGeometry;
      return { geometry: shape, srid };
    }
    if (type !== 3 && type !== 5 && type !== 8) return invalid();
    const emptyBox = emptyValue(double());
    offset += 24;
    const parts = type === 8 ? 0 : int(), points = int();
    if (emptyBox || points === 0 || type !== 8 && parts === 0) {
      const shape = type === 3 ? factory.createLineString() : type === 5 ? factory.createPolygon() : factory.createMultiPoint();
      if (ogcType >= 4) return { geometry: empty(), srid };
      return { geometry: shape as SpatialGeometry, srid };
    }
    if (parts < 0 || points < 0 || parts > Math.floor((bytes.length - offset) / 4)
      || points > Math.floor((bytes.length - offset - parts * 4) / 16)) return invalid();
    if (type === 8) {
      const coordinates = Array.from({ length: points }, coordinate);
      return { geometry: factory.createMultiPointFromCoords(coordinates) as SpatialGeometry, srid };
    }
    const indices = Array.from({ length: parts }, int);
    if (indices.some((index, position) => index < 0 || index > points || position > 0 && index < indices[position - 1]!)) return invalid();
    const coordinates = Array.from({ length: points }, coordinate);
    const sections = indices.map((index, position) => coordinates.slice(index, indices[position + 1] ?? points));
    if (type === 3) {
      const lines = sections.map((section) => factory.createLineString(section));
      const shape = lines.length === 1 ? lines[0] : factory.createMultiLineString(lines);
      return { geometry: shape as SpatialGeometry, srid };
    }
    const clockwise = (ring: readonly InstanceType<typeof Coordinate>[]): boolean => {
      let area = 0;
      for (let index = 1; index < ring.length; index++) {
        const a = ring[index - 1]!, b = ring[index]!;
        area += (b.x - a.x) * (b.y + a.y);
      }
      return area < 0;
    };
    const rings = sections.map((section) => factory.createLinearRing(section));
    const shellOrientation = clockwise(sections[0]!);
    const polygons: ReturnType<typeof factory.createPolygon>[] = [];
    let shell = rings[0], holes: ReturnType<typeof factory.createLinearRing>[] = [];
    for (let index = 1; index < rings.length; index++) {
      if (clockwise(sections[index]!) === shellOrientation) {
        polygons.push(factory.createPolygon(shell, holes));
        shell = rings[index];
        holes = [];
      } else holes.push(rings[index]);
    }
    polygons.push(factory.createPolygon(shell, holes));
    return { geometry: (polygons.length === 1 ? polygons[0] : factory.createMultiPolygon(polygons)) as SpatialGeometry, srid };
  } catch (error) {
    if (error instanceof TrinoSqlError) throw error;
    return invalid();
  }
}
