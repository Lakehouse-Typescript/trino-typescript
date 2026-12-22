import Coordinate from 'jsts/org/locationtech/jts/geom/Coordinate.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import { SaxesParser } from 'saxes';
import { TrinoSqlError } from './errors.js';
import type { SpatialGeometry } from './geometry-io.js';

interface Element {
  readonly name: string;
  readonly children: Element[];
  text: string;
}

const geometryNames = new Set(['Point', 'LineString', 'Polygon', 'MultiGeometry']);
const factory = new GeometryFactory();

function internal(message: string): never {
  throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', message);
}

function number(text: string): number {
  if (/^[+-]?(?:NaN|Infinity)$/.test(text)) return Number(text.replace(/^\+/, ''));
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fFdD]?$/.test(text)) {
    return internal('For input string: "' + text + '"');
  }
  return Number(text.replace(/[fFdD]$/, ''));
}

function coordinates(element: Element, invalid: () => never): InstanceType<typeof Coordinate>[] {
  if (element.children.length !== 0 || element.text.length === 0) return invalid();
  const text = element.text.trim();
  if (text.length === 0) return [];
  return text.split(/\s+/).map((tuple) => {
    const parts = tuple.split(',');
    if (parts.length < 2 || parts[0] === '' || parts.length === 2 && parts[1] === '') return invalid();
    const x = number(parts[0]!), y = number(parts[1]!);
    const z = parts.length === 2 ? NaN : number(parts.slice(2).join(','));
    return new Coordinate(x, y, z);
  });
}

function descendants(element: Element, name: string): Element[] {
  const found: Element[] = [];
  const visit = (node: Element): void => {
    for (const child of node.children) {
      if (child.name === name) found.push(child);
      visit(child);
    }
  };
  visit(element);
  return found;
}

export function readKml(input: string): SpatialGeometry | null {
  const invalid = (): never => { throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Invalid KML: ' + input); };
  const stack: Element[] = [];
  let root: Element | undefined;
  try {
    const parser = new SaxesParser({ xmlns: true });
    parser.on('opentag', (tag) => {
      if (stack.length >= 256) invalid();
      const element: Element = { name: tag.local, children: [], text: '' };
      const parent = stack.at(-1);
      if (parent === undefined) root = element;
      else parent.children.push(element);
      stack.push(element);
    });
    const append = (text: string): void => {
      const current = stack.at(-1);
      if (current !== undefined) current.text += text;
    };
    parser.on('text', append);
    parser.on('cdata', append);
    parser.on('closetag', () => { stack.pop(); });
    parser.on('error', invalid);
    parser.write(input).close();
  } catch {
    return invalid();
  }
  if (root === undefined || !geometryNames.has(root.name)) return invalid();

  const parse = (element: Element): SpatialGeometry | null => {
    if (element.name === 'Point' || element.name === 'LineString') {
      const matches = descendants(element, 'coordinates');
      if (matches.length === 0) return invalid();
      let points: InstanceType<typeof Coordinate>[] = [];
      for (const match of matches) points = coordinates(match, invalid);
      if (element.name === 'Point') {
        if (points.length === 0) return internal('Index 0 out of bounds for length 0');
        return factory.createPoint(points[0]) as SpatialGeometry;
      }
      if (points.length === 1) return internal('Invalid number of points in LineString (found 1 - must be 0 or >= 2)');
      return factory.createLineString(points) as SpatialGeometry;
    }
    if (element.name === 'Polygon') {
      let shell: ReturnType<typeof factory.createLinearRing> | undefined;
      const holes: ReturnType<typeof factory.createLinearRing>[] = [];
      const boundaries = (node: Element): void => {
        for (const child of node.children) {
          if (child.name === 'outerBoundaryIs' || child.name === 'innerBoundaryIs') {
            const match = descendants(child, 'coordinates')[0];
            if (match === undefined) return invalid();
            const ring = factory.createLinearRing(coordinates(match, invalid));
            if (child.name === 'outerBoundaryIs') shell = ring;
            else holes.push(ring);
          } else boundaries(child);
        }
      };
      boundaries(element);
      if (shell === undefined) return invalid();
      try { return factory.createPolygon(shell, holes) as SpatialGeometry; }
      catch (error) { return internal(error instanceof Error ? error.message : 'Invalid polygon'); }
    }
    const shapes: SpatialGeometry[] = [];
    const collect = (node: Element): void => {
      for (const child of node.children) {
        if (geometryNames.has(child.name)) {
          const shape = parse(child);
          if (shape === null) return internal('Empty nested geometry');
          shapes.push(shape);
        } else collect(child);
      }
    };
    collect(element);
    if (shapes.length === 0) return null;
    if (shapes.length === 1) return shapes[0]!;
    const type = shapes[0]!.getGeometryType();
    if (shapes.every((shape) => shape.getGeometryType() === type)) {
      if (type === 'Point') return factory.createMultiPoint(shapes) as SpatialGeometry;
      if (type === 'LineString') return factory.createMultiLineString(shapes) as unknown as SpatialGeometry;
      if (type === 'Polygon') return factory.createMultiPolygon(shapes) as unknown as SpatialGeometry;
    }
    return factory.createGeometryCollection(shapes) as unknown as SpatialGeometry;
  };
  try { return parse(root); }
  catch (error) {
    if (error instanceof TrinoSqlError) throw error;
    return internal(error instanceof Error ? error.message : 'Invalid KML geometry');
  }
}
