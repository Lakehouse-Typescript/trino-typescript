import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CatalogManager } from '../src/connectors/connector.js';
import { MemoryConnector } from '../src/connectors/memory.js';
import { QueryEngine } from '../src/execution/engine.js';
import { QueryManager } from '../src/query-manager.js';

interface Fixture {
  readonly sql: string;
  readonly language?: string;
  readonly clientCapabilities?: readonly string[];
  readonly timeZone?: string;
  readonly error?: string;
  readonly errorCode?: number;
  readonly errorType?: string;
  readonly maxUlps?: number;
  readonly absoluteTolerance?: number;
  readonly relativeTolerance?: number;
  readonly wktTolerance?: number;
  readonly columns?: readonly { readonly name: string; readonly type: string }[];
  readonly rows?: readonly unknown[][];
}

const fixtureFiles = [
  'trino-484.json', 'trino-484-text.json', 'trino-484-format.json', 'trino-484-casts.json',
  'trino-484-data-size.json', 'trino-484-json-map.json',
  'trino-484-statistics.json',
  'trino-484-hll.json',
  'trino-484-tdigest.json',
  'trino-484-ordered-aggregates.json',
  'trino-484-setdigest.json',
  'trino-484-qdigest.json',
  'trino-484-geometry.json',
  'trino-484-spatial-aggregates.json',
  'trino-484-geometry-edge.json',
  'trino-484-spatial-algorithms.json',
  'trino-484-bing-tiles.json',
  'trino-484-stem.json',
  'trino-484-geojson-edge.json',
  'trino-484-transform.json',
  'trino-484-transform-extended.json',
  'trino-484-kml.json',
  'trino-484-hadoop-shapes.json',
  'trino-484-mercator.json',
  'trino-484-kdb-tree.json',
  'trino-484-color.json',
  'trino-484-variant.json',
  'trino-484-variant-protocol.json',
  'trino-484-variant-casts.json',
  'trino-484-variant-edge.json',
  'trino-484-variant-hash.json',
  'trino-484-variant-timestamp.json',
  'trino-484-variant-nan.json',
  'trino-484-type-properties.json',
  'trino-484-joins.json',
  'trino-484-nearest.json',
  'trino-484-corresponding.json',
  'trino-484-table.json',
  'trino-484-sample.json',
  'trino-484-grouping.json',
  'trino-484-auto.json',
];
const fixtureSets = fixtureFiles.map((file) => JSON.parse(
  readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'),
  (_key, value: unknown, context?: { readonly source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
      ? BigInt(context!.source!)
      : value,
) as { readonly referenceVersion: string; readonly cases: readonly Fixture[] });

function normalize(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && 'rawJSON' in value && typeof value.rawJSON === 'string') {
    return normalize(Number(value.rawJSON));
  }
  if (typeof value === 'bigint' || typeof value === 'number') {
    return ['number', Object.is(value, -0) ? '-0' : String(value)];
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

function withinUlps(actual: unknown, expected: unknown, maxUlps: number): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual === 'number' && typeof expected === 'number') {
    if (!Number.isFinite(actual) || !Number.isFinite(expected) || Math.sign(actual) !== Math.sign(expected)) return false;
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, actual);
    const actualBits = view.getBigUint64(0);
    view.setFloat64(0, expected);
    const expectedBits = view.getBigUint64(0);
    const difference = actualBits > expectedBits ? actualBits - expectedBits : expectedBits - actualBits;
    return difference <= BigInt(maxUlps);
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((value, index) => withinUlps(value, expected[index], maxUlps));
  }
  return false;
}

function withinTolerance(actual: unknown, expected: unknown, absolute: number, relative: number): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual === 'number' && typeof expected === 'number') {
    return Number.isFinite(actual) && Number.isFinite(expected)
      && Math.abs(actual - expected) <= absolute + relative * Math.abs(expected);
  }
  return Array.isArray(actual) && Array.isArray(expected) && actual.length === expected.length
    && actual.every((value, index) => withinTolerance(value, expected[index], absolute, relative));
}

function withinWktTolerance(actual: unknown, expected: unknown, tolerance: number): boolean {
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((value, index) => withinWktTolerance(value, expected[index], tolerance));
  }
  if (typeof actual !== 'string' || typeof expected !== 'string') return Object.is(actual, expected);
  const pattern = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;
  const numbers = (text: string): number[] => [...text.matchAll(pattern)].map((match) => Number(match[0]));
  const left = numbers(actual), right = numbers(expected);
  return actual.replace(pattern, '#') === expected.replace(pattern, '#') && left.length === right.length
    && left.every((value, index) => Math.abs(value - right[index]!) <= tolerance);
}

for (const [index, fixtures] of fixtureSets.entries()) {
  test(`Trino ${fixtures.referenceVersion} SQL results ${fixtureFiles[index]}`, { concurrency: 4 }, async (t) => {
    await Promise.all(fixtures.cases.map((fixture) => t.test(
      fixture.sql + (fixture.language === undefined ? '' : ` [${fixture.language}]`), async () => {
      const engine = new QueryEngine(new CatalogManager().register('memory', new MemoryConnector()));
      const queries = new QueryManager(engine);
      let page = await queries.submit(fixture.sql, { user: 'fixture', timeZone: fixture.timeZone ?? 'UTC', properties: {},
        ...(fixture.language === undefined ? {} : { language: fixture.language }),
        ...(fixture.clientCapabilities === undefined ? {} : { clientCapabilities: fixture.clientCapabilities }) });
      const columns = page.columns;
      const rows = [...page.data];
      while (page.nextPage !== undefined && page.error === undefined) {
        page = await queries.fetchPage(page.queryId, page.nextPage);
        rows.push(...page.data);
      }
      if (fixture.error !== undefined) {
        assert.ok(page.error, `Expected Trino error ${fixture.error}`);
        assert.equal(page.error.errorName, fixture.error, page.error.message);
        if (fixture.errorCode !== undefined) assert.equal(page.error.errorCode, fixture.errorCode);
        if (fixture.errorType !== undefined) assert.equal(page.error.errorType, fixture.errorType);
        return;
      }
      assert.equal(page.error, undefined, page.error?.message);
      const normalizeType = (type: string) => type.toLowerCase().replace(/\s+/g, '');
      assert.deepEqual(columns.map(({ name, type }) => ({ name, type: normalizeType(type) })),
        fixture.columns?.map(({ name, type }) => ({ name, type: normalizeType(type) })));
      if (fixture.wktTolerance !== undefined) {
        assert.ok(withinWktTolerance(rows, fixture.rows, fixture.wktTolerance), 'WKT results exceed the specified tolerance');
      } else if (fixture.absoluteTolerance !== undefined || fixture.relativeTolerance !== undefined) {
        if (!withinTolerance(rows, fixture.rows, fixture.absoluteTolerance ?? 0, fixture.relativeTolerance ?? 0)) {
          assert.deepEqual(normalize(rows), normalize(fixture.rows), 'Results exceed the specified tolerance');
        }
      } else if (fixture.maxUlps !== undefined) {
        if (!withinUlps(rows, fixture.rows, fixture.maxUlps)) {
          assert.deepEqual(normalize(rows), normalize(fixture.rows), `Expected results within ${fixture.maxUlps} ULP`);
        }
      } else {
        assert.deepEqual(normalize(rows), normalize(fixture.rows));
      }
    })));
  });
}
