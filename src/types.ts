export type DecimalTrinoType = `decimal(${number},${number})`;
export type TemporalTrinoType =
  | 'date'
  | `time(${number})`
  | `time(${number}) with time zone`
  | `timestamp(${number})`
  | `timestamp(${number}) with time zone`;
export type IntervalTrinoType = `interval ${string}`;
export type ArrayTrinoType = `array(${string})`;
export type MapTrinoType = `map(${string},${string})`;
export type RowTrinoType = `row(${string})`;
export type VarcharTrinoType = 'varchar' | `varchar(${number})`;
export type CharTrinoType = `char(${number})`;
export type CharacterTrinoType = VarcharTrinoType | CharTrinoType;
export type ComplexTrinoType = ArrayTrinoType | MapTrinoType | RowTrinoType;
export type JsonNode =
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'number'; readonly text: string; readonly floating?: true; readonly negativeZero?: true }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'array'; readonly values: readonly JsonNode[] }
  | { readonly kind: 'object'; readonly entries: readonly { readonly key: string; readonly value: JsonNode }[] };

export interface JsonValue {
  readonly kind: 'json';
  readonly value: JsonNode;
}

export type IntegerTrinoType = 'tinyint' | 'smallint' | 'integer' | 'bigint';
export type QuantileValueType = 'bigint' | 'real' | 'double';
export type QuantileDigestType = `qdigest(${QuantileValueType})`;

export function quantileDigestValueType(type: string): QuantileValueType | undefined {
  if (type === 'qdigest(bigint)') return 'bigint';
  if (type === 'qdigest(real)') return 'real';
  if (type === 'qdigest(double)') return 'double';
  return undefined;
}

export type TrinoType =
  | IntegerTrinoType
  | 'real'
  | 'double'
  | 'number'
  | 'boolean'
  | CharacterTrinoType
  | 'json'
  | 'uuid'
  | 'varbinary'
  | 'hyperloglog'
  | 'p4hyperloglog'
  | 'tdigest'
  | 'setdigest'
  | 'geometry'
  | 'sphericalgeography'
  | 'bingtile'
  | 'kdbtree'
  | 'color'
  | 'variant'
  | QuantileDigestType
  | 'unknown'
  | DecimalTrinoType
  | TemporalTrinoType
  | IntervalTrinoType
  | ComplexTrinoType;

const integerTypeOrder: readonly IntegerTrinoType[] = ['tinyint', 'smallint', 'integer', 'bigint'];

export function isIntegerType(type: TrinoType): type is IntegerTrinoType {
  return integerTypeOrder.includes(type as IntegerTrinoType);
}

export function commonIntegerType(types: readonly TrinoType[]): IntegerTrinoType | undefined {
  if (types.length === 0 || !types.every(isIntegerType)) return undefined;
  return (types as readonly IntegerTrinoType[]).reduce((common, type) =>
    integerTypeOrder.indexOf(type) > integerTypeOrder.indexOf(common) ? type : common);
}

export function integerDecimalPrecision(type: TrinoType): number | undefined {
  switch (type) {
    case 'tinyint': return 3;
    case 'smallint': return 5;
    case 'integer': return 10;
    case 'bigint': return 19;
    default: return undefined;
  }
}

export interface DecimalValue {
  readonly kind: 'decimal';
  readonly unscaled: bigint;
  readonly precision: number;
  readonly scale: number;
}

export type NumberSpecialValue = 'NaN' | 'Infinity' | '-Infinity';

export type NumberValue =
  | { readonly kind: 'number'; readonly unscaled: bigint; readonly scale: number }
  | { readonly kind: 'number'; readonly special: NumberSpecialValue };

export interface TemporalValue {
  readonly kind: 'temporal';
  readonly type: TemporalTrinoType;
  readonly value: string;
  readonly timeZone?: string;
}

export interface CharValue {
  readonly kind: 'char';
  readonly type: CharTrinoType;
  readonly value: string;
}

export interface IntervalValue {
  readonly kind: 'interval';
  readonly type: IntervalTrinoType;
  readonly value: bigint;
}

export interface GeometryValue {
  readonly kind: 'geometry';
  readonly type: 'geometry' | 'sphericalgeography';
  readonly text: string;
  readonly srid: number;
}

export interface BingTileValue {
  readonly kind: 'bingtile';
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface VariantValue {
  readonly kind: 'variant';
  readonly metadata: string;
  readonly value: string;
}

export interface ColorValue {
  readonly kind: 'color';
  readonly value: number;
}

export interface KdbRectangle {
  readonly xmin: number;
  readonly ymin: number;
  readonly xmax: number;
  readonly ymax: number;
}

export type KdbNode = { readonly extent: KdbRectangle } & (
  | { readonly leafId: number }
  | { readonly left: KdbNode; readonly right: KdbNode }
);

export interface KdbTreeValue {
  readonly kind: 'kdbtree';
  readonly root: KdbNode;
}

export interface ArrayValue {
  readonly kind: 'array';
  readonly type: ArrayTrinoType;
  readonly values: readonly TrinoValue[];
}

export interface MapValue {
  readonly kind: 'map';
  readonly type: MapTrinoType;
  readonly entries: readonly (readonly [TrinoValue, TrinoValue])[];
}

export interface RowValue {
  readonly kind: 'row';
  readonly type: RowTrinoType;
  readonly values: readonly TrinoValue[];
}

export type TrinoValue = string | number | boolean | bigint | Uint8Array | DecimalValue | NumberValue
  | TemporalValue | CharValue | IntervalValue | GeometryValue | BingTileValue | KdbTreeValue | ColorValue | VariantValue | ArrayValue | MapValue | RowValue | JsonValue | null;

export type Row = Readonly<Record<string, TrinoValue>>;

export interface Column {
  readonly name: string;
  readonly type: TrinoType;
  readonly nullable: boolean;
  readonly hidden?: boolean;
  readonly comment?: string | null;
}

export interface TableHandle {
  readonly schema: string;
  readonly name: string;
  readonly columns: readonly Column[];
  readonly comment?: string | null;
  readonly connectorData?: unknown;
}

export interface ColumnStatistics {
  readonly dataSizeBytes?: number;
  readonly distinctValuesCount?: number;
  readonly nullsFraction?: number;
  readonly lowValue?: string;
  readonly highValue?: string;
}

export interface TableStatistics {
  readonly rowCount?: number;
  readonly dataSizeBytes?: number;
  readonly columnStatistics?: Readonly<Record<string, ColumnStatistics>>;
}

export interface ConnectorSplit {
  readonly id: string;
  readonly connectorData?: unknown;
}

export interface SessionContext {
  readonly user: string;
  readonly groups?: readonly string[];
  readonly originalUser?: string;
  readonly catalog?: string;
  readonly schema?: string;
  readonly source?: string;
  readonly timeZone?: string;
  readonly language?: string;
  readonly path?: string;
  readonly clientCapabilities?: readonly string[];
  readonly properties: Readonly<Record<string, string>>;
  readonly preparedStatements?: Readonly<Record<string, string>>;
  readonly selectedRoles?: Readonly<Record<string, string>>;
  readonly bypassObjectPrivileges?: readonly {
    readonly catalog: string;
    readonly schema: string;
    readonly table: string;
  }[];
  readonly transactionId?: string;
}

export type SessionAuthorizationCheck = (
  originalUser: string,
  targetUser: string,
) => void | Promise<void>;

export interface ConnectorSession {
  readonly user: string;
  readonly catalog: string;
  readonly schema: string;
  readonly source?: string;
  readonly timeZone?: string;
  readonly language?: string;
  readonly properties: Readonly<Record<string, string>>;
  readonly selectedRoles?: Readonly<Record<string, string>>;
  readonly transactionId?: string;
}

export interface QueryEvaluationContext {
  readonly queryStartTime: number;
  readonly timeZone: string;
  readonly spatialPartitionCount?: number;
  readonly language?: string;
  readonly user?: string;
  readonly groups?: readonly string[];
  readonly currentRole?: string;
  readonly catalog?: string;
  readonly schema?: string;
  readonly path?: string;
}

export interface QueryColumn {
  readonly name: string;
  readonly type: TrinoType;
}

export type QueryState = 'QUEUED' | 'RUNNING' | 'FINISHED' | 'FAILED' | 'CANCELED';

export interface DecimalTypeParameters {
  readonly precision: number;
  readonly scale: number;
}

export function decimalType(precision: number, scale: number): DecimalTrinoType {
  return `decimal(${precision},${scale})` as DecimalTrinoType;
}

export function decimalTypeParameters(type: TrinoType): DecimalTypeParameters | undefined {
  const match = /^decimal\((\d+)\s*,\s*(\d+)\)$/i.exec(type);
  if (match === null) return undefined;
  return { precision: Number(match[1]), scale: Number(match[2]) };
}

export interface CharacterTypeParameters {
  readonly kind: 'varchar' | 'char';
  readonly length?: number;
}

export function varcharType(length?: number): VarcharTrinoType {
  return length === undefined ? 'varchar' : `varchar(${length})`;
}

export function charType(length = 1): CharTrinoType {
  return `char(${length})`;
}

export function characterTypeParameters(type: TrinoType): CharacterTypeParameters | undefined {
  if (type === 'varchar') return { kind: 'varchar' };
  const varchar = /^varchar\((\d+)\)$/i.exec(type);
  if (varchar !== null) return { kind: 'varchar', length: Number(varchar[1]) };
  const character = /^char\((\d+)\)$/i.exec(type);
  if (character !== null) return { kind: 'char', length: Number(character[1]) };
  return undefined;
}

export function isCharacterType(type: TrinoType): type is CharacterTrinoType {
  return characterTypeParameters(type) !== undefined;
}

export function isVarcharType(type: TrinoType): type is VarcharTrinoType {
  return characterTypeParameters(type)?.kind === 'varchar';
}

export function isCharType(type: TrinoType): type is CharTrinoType {
  return characterTypeParameters(type)?.kind === 'char';
}

export function commonCharacterType(types: readonly TrinoType[]): CharacterTrinoType | undefined {
  if (types.length === 0 || !types.every(isCharacterType)) return undefined;
  const parameters = types.map((type) => characterTypeParameters(type)!);
  const kinds = new Set(parameters.map(({ kind }) => kind));
  if (kinds.size === 1 && kinds.has('char')) {
    return charType(Math.max(...parameters.map(({ length }) => length ?? 1)));
  }
  if (parameters.some(({ kind, length }) => kind === 'varchar' && length === undefined)) return 'varchar';
  return varcharType(Math.max(...parameters.map(({ length }) => length ?? 0)));
}

export function isCharValue(value: unknown): value is CharValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<CharValue>;
  return candidate.kind === 'char'
    && typeof candidate.type === 'string'
    && isCharType(candidate.type as TrinoType)
    && typeof candidate.value === 'string';
}

export function isDecimalValue(value: unknown): value is DecimalValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<DecimalValue>;
  return candidate.kind === 'decimal'
    && typeof candidate.unscaled === 'bigint'
    && Number.isSafeInteger(candidate.precision)
    && Number.isSafeInteger(candidate.scale);
}

export function isNumberValue(value: unknown): value is NumberValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { readonly kind?: unknown; readonly special?: unknown; readonly unscaled?: unknown; readonly scale?: unknown };
  if (candidate.kind !== 'number') return false;
  if (candidate.special !== undefined) {
    return candidate.special === 'NaN'
      || candidate.special === 'Infinity'
      || candidate.special === '-Infinity';
  }
  return typeof candidate.unscaled === 'bigint' && Number.isSafeInteger(candidate.scale);
}

export function isTemporalValue(value: unknown): value is TemporalValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<TemporalValue>;
  return candidate.kind === 'temporal'
    && typeof candidate.type === 'string'
    && typeof candidate.value === 'string'
    && (candidate.timeZone === undefined || typeof candidate.timeZone === 'string');
}

export function isGeometryValue(value: unknown): value is GeometryValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<GeometryValue>;
  return candidate.kind === 'geometry' && (candidate.type === 'geometry' || candidate.type === 'sphericalgeography')
    && typeof candidate.text === 'string' && Number.isInteger(candidate.srid);
}

export function isBingTileValue(value: unknown): value is BingTileValue {
  if (value === null || typeof value !== 'object') return false;
  const tile = value as Partial<BingTileValue>;
  return tile.kind === 'bingtile' && Number.isInteger(tile.x) && Number.isInteger(tile.y) && Number.isInteger(tile.zoom);
}

export function isVariantValue(value: unknown): value is VariantValue {
  return value !== null && typeof value === 'object' && (value as Partial<VariantValue>).kind === 'variant'
    && typeof (value as Partial<VariantValue>).metadata === 'string' && typeof (value as Partial<VariantValue>).value === 'string';
}

export function isColorValue(value: unknown): value is ColorValue {
  return value !== null && typeof value === 'object' && (value as Partial<ColorValue>).kind === 'color'
    && Number.isInteger((value as Partial<ColorValue>).value);
}

export function isKdbTreeValue(value: unknown): value is KdbTreeValue {
  return value !== null && typeof value === 'object' && (value as Partial<KdbTreeValue>).kind === 'kdbtree'
    && typeof (value as Partial<KdbTreeValue>).root === 'object' && (value as Partial<KdbTreeValue>).root !== null;
}

export function isIntervalValue(value: unknown): value is IntervalValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<IntervalValue>;
  return candidate.kind === 'interval'
    && typeof candidate.type === 'string'
    && candidate.type.startsWith('interval ')
    && typeof candidate.value === 'bigint';
}

export function isArrayValue(value: unknown): value is ArrayValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<ArrayValue>;
  return candidate.kind === 'array'
    && typeof candidate.type === 'string'
    && candidate.type.startsWith('array(')
    && Array.isArray(candidate.values);
}

export function isMapValue(value: unknown): value is MapValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<MapValue>;
  return candidate.kind === 'map'
    && typeof candidate.type === 'string'
    && candidate.type.startsWith('map(')
    && Array.isArray(candidate.entries)
    && candidate.entries.every((entry) => Array.isArray(entry) && entry.length === 2);
}

export function isRowValue(value: unknown): value is RowValue {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<RowValue>;
  return candidate.kind === 'row'
    && typeof candidate.type === 'string'
    && candidate.type.startsWith('row(')
    && Array.isArray(candidate.values);
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value !== 'object') return false;
  return (value as Partial<JsonValue>).kind === 'json'
    && typeof (value as Partial<JsonValue>).value === 'object'
    && (value as Partial<JsonValue>).value !== null;
}

export function inferType(value: TrinoValue): TrinoType {
  if (value === null) return 'unknown';
  if (value instanceof Uint8Array) return 'varbinary';
  if (isDecimalValue(value)) return decimalType(value.precision, value.scale);
  if (isNumberValue(value)) return 'number';
  if (isCharValue(value)) return value.type;
  if (isTemporalValue(value)) return value.type;
  if (isGeometryValue(value)) return value.type;
  if (isBingTileValue(value)) return 'bingtile';
  if (isKdbTreeValue(value)) return 'kdbtree';
  if (isColorValue(value)) return 'color';
  if (isVariantValue(value)) return 'variant';
  if (isIntervalValue(value)) return value.type;
  if (isJsonValue(value)) return 'json';
  if (isArrayValue(value) || isMapValue(value) || isRowValue(value)) return value.type;
  if (typeof value === 'bigint') return 'bigint';
  if (typeof value === 'number') {
    // Large DOUBLEs can look integral in JS but cannot be coerced to a signed BIGINT.
    return Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63 ? 'bigint' : 'double';
  }
  if (typeof value === 'boolean') return 'boolean';
  return 'varchar';
}
