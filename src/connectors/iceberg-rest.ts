import {
  alwaysTrue,
  bucket,
  day,
  defineSchema,
  getIcebergErrorCode,
  hour,
  identity,
  month,
  optional,
  partitionBy,
  required,
  truncate,
  voidTransform,
  year,
} from 'iceberg-typescript';
import { schemaFor, selectSnapshot } from 'iceberg-typescript/metadata';
import type { PartitionSpec } from 'iceberg-typescript/metadata';
import type {
  RestCatalog,
  RestScanTaskGroup,
  RestScanTaskGroupPlan,
  RestTable,
  FormatVersion,
  IcebergType,
  PartitionDefinition,
  TypeDefinition,
} from 'iceberg-typescript';
import type {
  Connector,
  ConnectorBranch,
  ConnectorBranchCreateOptions,
  ConnectorBranchRetention,
  TableAlteration,
} from './connector.js';
import { normalizeName } from './connector.js';
import type { Column, ConnectorSession, ConnectorSplit, Row, TableHandle, TableStatistics, TrinoType, TrinoValue } from '../types.js';
import {
  isArrayValue,
  isCharValue,
  isDecimalValue,
  isIntervalValue,
  isJsonValue,
  isMapValue,
  isNumberValue,
  isRowValue,
  isTemporalValue,
  isVariantValue,
} from '../types.js';
import { characterTypeParameters, decimalType, decimalTypeParameters } from '../types.js';
import { decimalFromString } from '../sql/decimal.js';
import { checkedInteger, normalizeUuid, uuidFromBytes } from '../sql/primitives.js';
import { formatTemporalValue, temporalEpochMilliseconds, temporalTypeForIceberg, temporalTypeParameters, temporalValue } from '../sql/temporal.js';
import { arrayType, coerceNestedValue, mapType, parseComplexType, rowType, type RowTypeField } from '../sql/complex.js';
import { variantFromBinary } from '../sql/variant-codec.js';

// Iceberg 0.9 accepts mutable schemas, while newer releases return immutable schemas.
type IcebergSchema = Parameters<typeof partitionBy>[0];

interface IcebergTableContext {
  readonly identifier: {
    readonly namespace: readonly string[];
    readonly name: string;
  };
  readonly table: RestTable;
  readonly selectedSnapshotId?: bigint | null;
  readonly useSnapshotSchema?: boolean;
}

interface IcebergTaskGroupSplit {
  readonly kind: 'iceberg-rest-task-group';
  readonly group: RestScanTaskGroup;
  readonly useSnapshotSchema: boolean;
}

interface IcebergSnapshotSplit {
  readonly kind: 'iceberg-rest-snapshot';
  readonly snapshotId: bigint;
  readonly useSnapshotSchema: boolean;
}

/** Read and write Iceberg tables through a configured Iceberg REST catalog. */
export class IcebergRestConnector implements Connector {
  constructor(
    private readonly catalog: RestCatalog,
    private readonly namespaceSeparator = '.',
  ) {
    if (namespaceSeparator.length === 0) throw new Error('Namespace separator must not be empty');
  }

  async listSchemas(): Promise<readonly string[]> {
    const schemas = new Set<string>();
    const visited = new Set<string>();
    const visit = async (parent: readonly string[]): Promise<void> => {
      const parentKey = JSON.stringify(parent.map(normalizeName));
      if (visited.has(parentKey)) return;
      visited.add(parentKey);
      for (const namespace of await this.catalog.listNamespaces(parent)) {
        schemas.add(namespace.join(this.namespaceSeparator));
        await visit(namespace);
      }
    };
    await visit([]);
    return [...schemas].sort();
  }

  async listTables(schema: string): Promise<readonly string[]> {
    const namespace = parseNamespace(schema, this.namespaceSeparator);
    const tables = await this.catalog.listTables(namespace);
    return tables.map(({ name }) => name).sort((left, right) => left.localeCompare(right));
  }

  async getTable(schema: string, table: string): Promise<TableHandle | undefined> {
    const namespace = parseNamespace(schema, this.namespaceSeparator);
    const identifiers = await this.catalog.listTables(namespace);
    const identifier = identifiers.find(({ name }) => normalizeName(name) === normalizeName(table));
    if (identifier === undefined) return undefined;
    const icebergTable = await this.catalog.loadTable(identifier);
    return this.tableHandle(identifier, icebergTable);
  }

  async createTable(
    schema: string,
    name: string,
    columns: readonly Column[],
    ifNotExists: boolean,
    initialRows?: AsyncIterable<Row>,
    signal?: AbortSignal,
    properties?: Readonly<Record<string, TrinoValue>>,
    replace = false,
  ): Promise<{ readonly table: TableHandle; readonly created: boolean; readonly updateCount: number }> {
    signal?.throwIfAborted();
    const identifier = { namespace: parseNamespace(schema, this.namespaceSeparator), name };
    const operationOptions = signal === undefined ? {} : { signal };
    if (!replace && await this.catalog.tableExists(identifier, operationOptions)) {
      if (!ifNotExists) throw new Error(`Table ${schema}.${name} already exists`);
      const table = await this.catalog.loadTable(identifier, operationOptions);
      return { table: this.tableHandle(identifier, table), created: false, updateCount: 0 };
    }

    const icebergSchema = icebergSchemaForColumns(columns);
    const tableOptions = icebergTableCreationOptions(icebergSchema, properties);
    const createOptions = { ...tableOptions, ...operationOptions };
    let updateCount = 0;
    let table: RestTable;
    try {
      if (initialRows === undefined) {
        if (replace) {
          await this.catalog.createOrReplaceTransaction(
            identifier,
            { schema: icebergSchema, ...tableOptions },
            async () => {},
            operationOptions,
          );
          table = await this.catalog.loadTable(identifier, operationOptions);
        } else {
          table = await this.catalog.createTable(identifier, icebergSchema, createOptions);
        }
      } else {
        const rowsToAppend = () => (async function* () {
          for await (const row of icebergWriteRows(icebergSchema.fields, initialRows, signal)) {
            updateCount++;
            yield row;
          }
        })();
        if (replace) {
          await this.catalog.createOrReplaceTransaction(
            identifier,
            { schema: icebergSchema, ...tableOptions },
            async (transaction) => transaction.append(rowsToAppend(), operationOptions),
            operationOptions,
          );
        } else {
          await this.catalog.createTransaction(
            identifier,
            { schema: icebergSchema, ...tableOptions },
            async (transaction) => transaction.append(rowsToAppend(), operationOptions),
            operationOptions,
          );
        }
        table = await this.catalog.loadTable(identifier, operationOptions);
      }
    } catch (error) {
      if (ifNotExists && getIcebergErrorCode(error) === 'CATALOG_ALREADY_EXISTS'
        && await this.catalog.tableExists(identifier, operationOptions)) {
        table = await this.catalog.loadTable(identifier, operationOptions);
        return { table: this.tableHandle(identifier, table), created: false, updateCount: 0 };
      }
      throw error;
    }
    return { table: this.tableHandle(identifier, table), created: true, updateCount };
  }

  async createOrReplaceTable(
    schema: string,
    name: string,
    columns: readonly Column[],
    initialRows?: AsyncIterable<Row>,
    signal?: AbortSignal,
    properties?: Readonly<Record<string, TrinoValue>>,
  ): Promise<{ readonly table: TableHandle; readonly created: boolean; readonly updateCount: number }> {
    return this.createTable(schema, name, columns, false, initialRows, signal, properties, true);
  }

  async dropTable(
    schema: string,
    table: string,
    ifExists: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    const identifier = { namespace: parseNamespace(schema, this.namespaceSeparator), name: table };
    const operationOptions = signal === undefined ? {} : { signal };
    const dropped = await this.catalog.dropTable(identifier, { purge: true, ...operationOptions });
    if (!dropped && !ifExists) throw new Error(`Table ${schema}.${table} does not exist`);
    return dropped;
  }

  async alterTable(table: TableHandle, alteration: TableAlteration, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const context = tableContext(table);
    const operationOptions = signal === undefined ? {} : { signal };

    if (alteration.kind === 'renameTable') {
      const destination = {
        namespace: parseNamespace(alteration.schema, this.namespaceSeparator),
        name: alteration.name,
      };
      const sameNamespace = context.identifier.namespace.length === destination.namespace.length
        && context.identifier.namespace.every((part, index) =>
          normalizeName(part) === normalizeName(destination.namespace[index]!));
      if (sameNamespace && normalizeName(context.identifier.name) === normalizeName(destination.name)) return;
      await this.catalog.renameTable(context.identifier, destination, operationOptions);
      return;
    }

    if (alteration.kind === 'addColumn') {
      if (!alteration.column.nullable) {
        throw new Error('Iceberg does not support adding NOT NULL columns');
      }
      const icebergType = icebergTypeDefinition(alteration.column.type) as unknown as IcebergType;
      const defaultValue = alteration.defaultValue === undefined || alteration.defaultValue === null
        ? undefined
        : toIcebergWriteValue(alteration.defaultValue, icebergType, alteration.column.name);
      await context.table.updateSchema((update) => {
        update.caseSensitive(false);
        update.addColumn(alteration.column.name, icebergType, {
          required: false,
          ...(alteration.column.comment == null ? {} : { doc: alteration.column.comment }),
          ...(defaultValue === undefined ? {} : { defaultValue }),
        });
        if (alteration.position?.kind === 'FIRST') update.moveFirst(alteration.column.name);
        else if (alteration.position?.kind === 'AFTER') {
          update.moveAfter(alteration.column.name, alteration.position.column);
        }
      }, operationOptions);
      return;
    }

    const column = table.columns.find(
      (candidate) => normalizeName(candidate.name) === normalizeName(alteration.column),
    );
    if (column === undefined) throw new Error(`Column ${alteration.column} does not exist`);
    const field = context.table.schema.fields.find(
      (candidate) => normalizeName(candidate.name) === normalizeName(column.name),
    );
    if (field === undefined) throw new Error(`Column ${column.name} does not exist in the Iceberg schema`);

    if (alteration.kind === 'renameColumn') {
      await context.table.updateSchema((update) => {
        update.caseSensitive(false).renameColumn(field.name, alteration.newName);
      }, operationOptions);
      return;
    }

    if (table.columns.length === 1) throw new Error('Cannot drop the only column in a table');
    const metadata = context.table.metadata;
    const partitionSpecs = metadata['partition-specs'] ?? [];
    const currentSpecId = metadata['default-spec-id'] ?? context.table.spec()['spec-id'];
    const usesField = (spec: {
      readonly fields: readonly {
        readonly 'source-id'?: number;
        readonly 'source-ids'?: readonly number[];
      }[];
    }) => spec.fields.some(
      (partitionField) => partitionField['source-id'] === field.id
        || partitionField['source-ids']?.includes(field.id) === true,
    );
    const currentSpec = partitionSpecs.find(
      (spec) => spec['spec-id'] === currentSpecId,
    );
    if (currentSpec !== undefined && usesField(currentSpec)) {
      throw new Error(`Cannot drop partition field: ${column.name}`);
    }
    const sortOrders = metadata['sort-orders'] ?? [];
    const currentSortOrderId = metadata['default-sort-order-id'];
    const currentSortOrder = sortOrders.find(
      (order) => order['order-id'] === currentSortOrderId,
    );
    if (currentSortOrder?.fields?.some((sortField) => sortField['source-id'] === field.id)) {
      throw new Error(`Cannot drop sort field: ${column.name}`);
    }
    if (partitionSpecs.some(
      (spec) => spec['spec-id'] !== currentSpecId && usesField(spec),
    )) {
      throw new Error(`Cannot drop column which is used by an old partition spec: ${column.name}`);
    }
    await context.table.updateSchema((update) => {
      update.caseSensitive(false).deleteColumn(field.name);
    }, operationOptions);
  }

  getTableForVersion(
    table: TableHandle,
    version: TrinoValue,
    _session?: ConnectorSession,
    options?: { readonly useCurrentSchema?: boolean },
  ): TableHandle {
    const context = tableContext(table);
    let snapshotId: bigint | null;
    if (typeof version === 'string') {
      if (version === 'main') {
        snapshotId = context.table.currentSnapshot()?.['snapshot-id'] ?? null;
      } else {
        const reference = context.table.refs()[version];
        if (reference === undefined) {
          throw new Error(`Cannot find snapshot with reference name: ${version}`);
        }
        snapshotId = BigInt(reference['snapshot-id']);
      }
    } else if (typeof version === 'bigint'
      || (typeof version === 'number' && Number.isSafeInteger(version))) {
      snapshotId = typeof version === 'bigint' ? version : BigInt(version);
      const exists = context.table.metadata.snapshots?.some((snapshot) => snapshot['snapshot-id'] === snapshotId) === true;
      if (!exists) throw new Error(`Iceberg snapshot ID does not exist: ${snapshotId}`);
    } else {
      throw new Error('Unsupported type for Iceberg table version; expected a VARCHAR reference or BIGINT snapshot ID');
    }
    return tableForSnapshot(table, context, snapshotId, options?.useCurrentSchema !== true);
  }

  getTableForTimestamp(
    table: TableHandle,
    timestamp: TrinoValue,
    session?: ConnectorSession,
  ): TableHandle {
    if (!isTemporalValue(timestamp)) throw new Error('Expected a DATE or TIMESTAMP for time travel');
    const context = tableContext(table);
    const epochMillis = temporalEpochMilliseconds(timestamp, session?.timeZone ?? 'UTC');
    const snapshot = selectSnapshot(context.table.metadata, { asOf: BigInt(epochMillis) });
    if (snapshot === undefined) throw new Error(`No Iceberg snapshot exists at or before ${formatTemporalValue(timestamp)}`);
    return tableForSnapshot(table, context, snapshot['snapshot-id'], true);
  }

  getTableVersionId(table: TableHandle): bigint | null | undefined {
    return tableContext(table).selectedSnapshotId;
  }

  async listBranches(table: TableHandle): Promise<readonly ConnectorBranch[]> {
    const refs = tableContext(table).table.refs();
    return Object.entries(refs)
      .filter(([, reference]) => reference.type === 'branch')
      .map(([name, reference]) => ({
        name,
        snapshotId: BigInt(reference['snapshot-id']),
        ...(reference['max-ref-age-ms'] === undefined
          ? {} : { maxReferenceAgeInMs: BigInt(reference['max-ref-age-ms']) }),
        ...(reference['min-snapshots-to-keep'] === undefined
          ? {} : { minSnapshotsToKeep: reference['min-snapshots-to-keep'] }),
        ...(reference['max-snapshot-age-ms'] === undefined
          ? {} : { maxSnapshotAgeInMs: BigInt(reference['max-snapshot-age-ms']) }),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async createBranch(
    table: TableHandle,
    branch: string,
    options: ConnectorBranchCreateOptions,
  ): Promise<void> {
    const context = tableContext(table);
    const sourceName = options.sourceBranch ?? 'main';
    const refs = context.table.refs();
    const existing = refs[branch];
    if (existing?.type === 'branch' && !options.replace) {
      if (options.ifNotExists) return;
      throw new Error(`Branch ${branch} already exists on ${table.schema}.${table.name}`);
    }
    const source = refs[sourceName];
    if (source === undefined || source.type !== 'branch') {
      throw new Error(`Source branch ${sourceName} does not exist on ${table.schema}.${table.name}`);
    }
    const retention = icebergRetention(options.retention);
    if (options.replace) {
      await this.catalog.setRef(
        context.identifier,
        branch,
        source['snapshot-id'],
        'branch',
        retention,
      );
      return;
    }
    await this.catalog.createRef(
      context.identifier,
      branch,
      source['snapshot-id'],
      'branch',
      options.ifNotExists,
      retention,
    );
  }

  async fastForwardBranch(
    table: TableHandle,
    branch: string,
    targetBranch: string,
  ): Promise<void> {
    const context = tableContext(table);
    await this.catalog.fastForwardBranch(context.identifier, branch, targetBranch);
  }

  async dropBranch(table: TableHandle, branch: string, ifExists: boolean): Promise<void> {
    const context = tableContext(table);
    const reference = context.table.refs()[branch];
    if (reference === undefined) {
      if (ifExists) return;
      throw new Error(`Branch ${branch} does not exist on ${table.schema}.${table.name}`);
    }
    if (reference.type !== 'branch') {
      throw new Error(`Reference ${branch} is a tag, not a branch`);
    }
    if (branch === 'main') throw new Error('The main branch cannot be dropped');
    await this.catalog.removeRef(context.identifier, branch);
  }

  async getTableStatistics(table: TableHandle): Promise<TableStatistics | undefined> {
    const context = tableContext(table);
    const snapshot = context.selectedSnapshotId === undefined
      ? context.table.currentSnapshot()
      : context.selectedSnapshotId === null
        ? undefined
        : context.table.metadata.snapshots?.find((candidate) => candidate['snapshot-id'] === context.selectedSnapshotId);
    const summary = snapshot?.summary;
    if (summary === undefined) return undefined;
    const rowCount = nonNegativeEstimate(summary['total-records']);
    const dataSizeBytes = nonNegativeEstimate(summary['total-files-size']);
    if (rowCount === undefined && dataSizeBytes === undefined) return undefined;
    return {
      ...(rowCount === undefined ? {} : { rowCount }),
      ...(dataSizeBytes === undefined ? {} : { dataSizeBytes }),
    };
  }

  private tableHandle(identifier: IcebergTableContext['identifier'], table: RestTable): TableHandle {
    const columns = trinoColumns(table.schema.fields);
    const context: IcebergTableContext = { identifier, table };
    return {
      schema: identifier.namespace.join(this.namespaceSeparator),
      name: identifier.name,
      columns,
      connectorData: context,
    };
  }

  async getSplits(table: TableHandle): Promise<readonly ConnectorSplit[]> {
    const context = tableContext(table);
    const icebergTable = context.table;
    const snapshotId = context.selectedSnapshotId === undefined
      ? icebergTable.currentSnapshot()?.['snapshot-id']
      : context.selectedSnapshotId;
    if (snapshotId === undefined || snapshotId === null) return [];
    const useSnapshotSchema = context.useSnapshotSchema === true;
    let plan: RestScanTaskGroupPlan;
    try {
      plan = await this.catalog.planTableTaskGroups(context.identifier, { snapshotId, useSnapshotSchema });
    } catch (error) {
      if (getIcebergErrorCode(error) !== 'UNSUPPORTED_FEATURE') throw error;
      return [{
        id: snapshotId.toString(),
        connectorData: { kind: 'iceberg-rest-snapshot', snapshotId, useSnapshotSchema } satisfies IcebergSnapshotSplit,
      }];
    }
    if (plan.snapshotId === null) return [];
    return plan.taskGroups.map((tasks, index) => {
      const group: RestScanTaskGroup = {
        snapshotId: plan.snapshotId!,
        tasks,
        storageCredentials: plan.storageCredentials,
        ...(plan.planId !== undefined && { planId: plan.planId }),
        ...(plan.metadataLocation !== undefined && { metadataLocation: plan.metadataLocation }),
        ...(plan.tableUuid !== undefined && { tableUuid: plan.tableUuid }),
      };
      return {
        id: `${plan.snapshotId}:${index}`,
        connectorData: { kind: 'iceberg-rest-task-group', group, useSnapshotSchema } satisfies IcebergTaskGroupSplit,
      };
    });
  }

  async *readSplit(
    table: TableHandle,
    split: ConnectorSplit,
    columns: readonly Column[],
    signal: AbortSignal,
  ): AsyncIterable<Row> {
    if (signal.aborted) return;
    const payload = split.connectorData as
      | Partial<IcebergTaskGroupSplit>
      | Partial<IcebergSnapshotSplit>
      | undefined;
    const context = tableContext(table);
    const icebergTable = context.table;
    let rows: AsyncIterable<Readonly<Record<string, unknown>>>;
    let fields: readonly { readonly name: string; readonly type: unknown }[] = icebergTable.schema.fields;
    if (payload?.kind === 'iceberg-rest-snapshot' && typeof payload.snapshotId === 'bigint') {
      if (payload.useSnapshotSchema === true) fields = snapshotSchemaFields(icebergTable, payload.snapshotId);
      rows = icebergTable.scan({
        columns: columns.map(({ name }) => name),
        snapshotId: payload.snapshotId,
        useSnapshotSchema: payload.useSnapshotSchema === true,
        signal,
      }).rows();
    } else {
      const taskGroup = taskGroupSplit(split);
      if (taskGroup.useSnapshotSchema) fields = snapshotSchemaFields(icebergTable, taskGroup.group.snapshotId);
      if (taskGroup.group.tableUuid !== undefined && icebergTable.uuid() !== taskGroup.group.tableUuid) {
        throw new Error(`Iceberg scan task group for ${split.id} belongs to a different table`);
      }
      rows = this.catalog.scanPlannedTaskGroup(context.identifier, taskGroup.group, {
        columns: columns.map(({ name }) => name),
        useSnapshotSchema: taskGroup.useSnapshotSchema,
        signal,
      }).rows();
    }
    // The scan returns the same physical column names requested above. Resolve
    // the types once per split, including the selected historical schema.
    const fieldTypes = new Map(fields.map((field) => [field.name, field.type]));
    const projection = columns.map(({ name }) => ({ name, type: fieldTypes.get(name) }));
    for await (const source of rows) {
      if (signal.aborted) return;
      const row: Record<string, TrinoValue> = Object.create(null);
      for (const { name, type } of projection) {
        row[name] = Object.hasOwn(source, name) ? toTrinoValue(source[name], type) : null;
      }
      yield row;
    }
  }

  async insertRows(table: TableHandle, rows: AsyncIterable<Row>, signal: AbortSignal): Promise<number> {
    return this.appendRowsToBranch(table, 'main', rows, signal);
  }

  async insertRowsOnBranch(
    table: TableHandle,
    branch: string,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<number> {
    return this.appendRowsToBranch(table, branch, rows, signal);
  }

  async replaceRows(table: TableHandle, rows: AsyncIterable<Row>, signal: AbortSignal): Promise<void> {
    await this.replaceRowsOnBranch(table, 'main', rows, signal);
  }

  async replaceRowsOnBranch(
    table: TableHandle,
    branch: string,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<void> {
    const context = tableContext(table);
    const expectedSnapshotId = context.selectedSnapshotId;
    await this.catalog.transaction(context.identifier, async (transaction) => {
      const branchReference = transaction.table.refs()[branch];
      const currentSnapshotId = branch === 'main'
        ? transaction.table.currentSnapshot()?.['snapshot-id'] ?? null
        : branchReference === undefined ? null : BigInt(branchReference['snapshot-id']);
      if (expectedSnapshotId !== undefined && currentSnapshotId !== expectedSnapshotId) {
        throw new Error(`Branch ${branch} changed while the Trino mutation was being prepared`);
      }
      await transaction.deleteWhere(alwaysTrue(), { branch, signal });
      await transaction.append(icebergWriteRows(context.table.schema.fields, rows, signal), { branch, signal });
    }, { signal });
  }

  private async appendRowsToBranch(
    table: TableHandle,
    branch: string,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<number> {
    const context = tableContext(table);
    let count = 0;
    await context.table.append((async function* () {
      for await (const row of icebergWriteRows(context.table.schema.fields, rows, signal)) {
        count++;
        yield row;
      }
    })(), { branch, signal });
    return count;
  }
}

function trinoColumns(fields: RestTable['schema']['fields']): readonly Column[] {
  return fields.map((field) => ({
    name: field.name,
    type: trinoType(field.type),
    nullable: !field.required,
  }));
}

function snapshotSchemaFields(table: RestTable, snapshotId: bigint): RestTable['schema']['fields'] {
  const snapshot = table.metadata.snapshots?.find((candidate) => candidate['snapshot-id'] === snapshotId);
  if (snapshot === undefined) throw new Error(`Iceberg snapshot ID does not exist: ${snapshotId}`);
  return schemaFor(table.metadata, snapshot['schema-id']).fields;
}

function tableForSnapshot(
  table: TableHandle,
  context: IcebergTableContext,
  snapshotId: bigint | null,
  useSnapshotSchema: boolean,
): TableHandle {
  const columns = useSnapshotSchema && snapshotId !== null
    ? trinoColumns(snapshotSchemaFields(context.table, snapshotId))
    : table.columns;
  return {
    ...table,
    columns,
    connectorData: { ...context, selectedSnapshotId: snapshotId, useSnapshotSchema } satisfies IcebergTableContext,
  };
}

function icebergSchemaForColumns(columns: readonly Column[]): IcebergSchema {
  return defineSchema(columns.map(({ name, type, nullable }) => {
    const icebergType = icebergTypeDefinition(type);
    return nullable ? optional(name, icebergType) : required(name, icebergType);
  }));
}

function icebergTableCreationOptions(
  schema: IcebergSchema,
  properties: Readonly<Record<string, TrinoValue>> | undefined,
): { readonly formatVersion?: FormatVersion; readonly location?: string; readonly partitionSpec?: PartitionSpec } {
  let formatVersion: FormatVersion | undefined;
  let location: string | undefined;
  let partitioning: readonly string[] | undefined;
  for (const [name, value] of Object.entries(properties ?? {})) {
    switch (normalizeName(name)) {
      case 'format_version': {
        const parsed = integerTableProperty(value, 'format_version');
        if (parsed !== 1 && parsed !== 2 && parsed !== 3) {
          throw new Error('Iceberg format_version must be 1, 2, or 3');
        }
        formatVersion = parsed;
        break;
      }
      case 'location':
        if (typeof value !== 'string') throw new Error('Iceberg location must be a VARCHAR');
        location = value;
        break;
      case 'partitioning':
        if (!isArrayValue(value)) throw new Error('Iceberg partitioning must be an ARRAY(VARCHAR)');
        partitioning = value.values.map((item) => {
          if (typeof item === 'string') return item;
          if (isCharValue(item)) return item.value;
          throw new Error('Iceberg partitioning entries must be VARCHAR values');
        });
        break;
      default:
        throw new Error(`Unsupported Iceberg table property ${name}`);
    }
  }

  return {
    ...(formatVersion === undefined ? {} : { formatVersion }),
    ...(location === undefined ? {} : { location }),
    ...(partitioning === undefined ? {} : {
      partitionSpec: partitionBy(
        schema,
        icebergPartitionDefinitions(schema, partitioning),
        { formatVersion: formatVersion ?? 2 },
      ),
    }),
  };
}

function icebergPartitionDefinitions(
  schema: IcebergSchema,
  expressions: readonly string[],
): readonly PartitionDefinition[] {
  const usedNames = new Set(schema.fields.map((field) => normalizeName(field.name)));
  return expressions.map((expression) => {
    const definition = icebergPartitionDefinition(schema, expression);
    const sourceName = typeof definition.column === 'string'
      ? definition.column
      : definition.column.join('.');
    const transform = definition.transform.split('[', 1)[0]!;
    const suffix = transform === 'truncate'
      ? 'trunc'
      : transform === 'void'
        ? 'null'
        : transform;
    const baseName = transform === 'identity' ? sourceName : `${sourceName}_${suffix}`;
    let name = baseName;
    let sequence = 2;
    while (usedNames.has(normalizeName(name))) name = `${baseName}_${sequence++}`;
    usedNames.add(normalizeName(name));
    return { ...definition, name };
  });
}

function integerTableProperty(value: TrinoValue, name: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'bigint') return safeNumberFromBigInt(value, name);
  if (isDecimalValue(value)) return safeIntegerFromScaled(value.unscaled, value.scale, name);
  if (isNumberValue(value) && !('special' in value)) {
    return safeIntegerFromScaled(value.unscaled, value.scale, name);
  }
  throw new Error(`Iceberg ${name} must be an integer`);
}

function safeIntegerFromScaled(unscaled: bigint, scale: number, name: string): number {
  let integer = unscaled;
  if (scale < 0) integer *= 10n ** BigInt(-scale);
  else if (scale > 0) {
    const divisor = 10n ** BigInt(scale);
    if (integer % divisor !== 0n) throw new Error(`Iceberg ${name} must be an integer`);
    integer /= divisor;
  }
  return safeNumberFromBigInt(integer, name);
}

function safeNumberFromBigInt(value: bigint, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`Iceberg ${name} is outside the supported integer range`);
  return number;
}

function icebergPartitionDefinition(schema: IcebergSchema, expression: string): PartitionDefinition {
  const input = expression.trim();
  let column = input;
  let definition: (path: readonly string[]) => PartitionDefinition = identity;

  const functionCall = /^([a-z_][a-z0-9_]*)\s*\((.*)\)$/i.exec(input);
  if (functionCall !== null) {
    const transform = functionCall[1]!.toLowerCase();
    const argument = functionCall[2]!.trim();
    switch (transform) {
      case 'year':
        definition = year;
        column = icebergPartitionIdentifier(argument, input);
        break;
      case 'month':
        definition = month;
        column = icebergPartitionIdentifier(argument, input);
        break;
      case 'day':
        definition = day;
        column = icebergPartitionIdentifier(argument, input);
        break;
      case 'hour':
        definition = hour;
        column = icebergPartitionIdentifier(argument, input);
        break;
      case 'void':
        definition = voidTransform;
        column = icebergPartitionIdentifier(argument, input);
        break;
      case 'bucket':
      case 'truncate': {
        const sizedTransform = /^(.+?)\s*,\s*(\d+)$/.exec(argument);
        if (sizedTransform === null) throw new Error(`Invalid Iceberg partition transform ${input}`);
        column = icebergPartitionIdentifier(sizedTransform[1]!.trim(), input);
        const width = Number(sizedTransform[2]);
        if (!Number.isSafeInteger(width) || width < 1 || width > 2_147_483_647) {
          throw new Error(`Invalid Iceberg partition transform ${input}`);
        }
        definition = transform === 'bucket'
          ? (path) => bucket(path, width)
          : (path) => truncate(path, width);
        break;
      }
      default:
        throw new Error(`Invalid Iceberg partition transform ${input}`);
    }
  } else {
    column = icebergPartitionIdentifier(input, input);
  }

  return definition(resolveIcebergColumnPath(schema, column));
}

function icebergPartitionIdentifier(value: string, expression: string): string {
  const input = value.trim();
  if (!/^(?:[a-z_][a-z0-9_]*|"(?:""|[^"])*")$/i.test(input)) {
    throw new Error(`Invalid Iceberg partition transform ${expression}`);
  }
  return input;
}

function resolveIcebergColumnPath(schema: IcebergSchema, input: string): readonly string[] {
  let requested = parseIcebergColumnPath(input);
  if (requested.length === 1 && requested[0]!.includes('.')) {
    const exactFieldExists = schema.fields.some(
      (field) => normalizeName(field.name) === normalizeName(requested[0]!),
    );
    if (!exactFieldExists) requested = requested[0]!.split('.');
  }
  let fields = schema.fields;
  const resolved: string[] = [];
  for (let index = 0; index < requested.length; index++) {
    const name = requested[index]!;
    const matches = fields.filter((field) => normalizeName(field.name) === normalizeName(name));
    if (matches.length === 0) throw new Error(`Unknown Iceberg partition column ${input}`);
    if (matches.length > 1) throw new Error(`Ambiguous Iceberg partition column ${name}`);
    const field = matches[0]!;
    resolved.push(field.name);
    if (index < requested.length - 1) {
      if (typeof field.type === 'string' || field.type.type !== 'struct') {
        throw new Error(`Iceberg partition column ${input} must reference a ROW field`);
      }
      fields = field.type.fields;
    }
  }
  return resolved;
}

function parseIcebergColumnPath(input: string): readonly string[] {
  const parts: string[] = [];
  let part = '';
  let quoted = false;
  for (let index = 0; index < input.length; index++) {
    const character = input[index]!;
    if (character === '"') {
      if (quoted && input[index + 1] === '"') {
        part += '"';
        index++;
      } else {
        quoted = !quoted;
      }
    } else if (character === '.' && !quoted) {
      parts.push(part.trim());
      part = '';
    } else {
      part += character;
    }
  }
  if (quoted) throw new Error(`Invalid quoted Iceberg partition column ${input}`);
  parts.push(part.trim());
  if (parts.some((part) => part.length === 0)) {
    throw new Error(`Invalid Iceberg partition column ${input}`);
  }
  return parts;
}

function icebergTypeDefinition(type: TrinoType): TypeDefinition {
  const decimal = decimalTypeParameters(type);
  if (decimal !== undefined) return `decimal(${decimal.precision},${decimal.scale})`;

  const complex = parseComplexType(type);
  if (complex?.kind === 'array') {
    return {
      type: 'list',
      element: icebergTypeDefinition(complex.elementType),
      elementRequired: false,
    };
  }
  if (complex?.kind === 'map') {
    const key = icebergTypeDefinition(complex.keyType);
    if (typeof key !== 'string') throw new Error(`Iceberg map keys must be primitive types, got ${complex.keyType}`);
    return {
      type: 'map',
      key,
      value: icebergTypeDefinition(complex.valueType),
      valueRequired: false,
    };
  }
  if (complex?.kind === 'row') {
    return {
      type: 'struct',
      fields: complex.fields.map((field, index) => ({
        name: field.name ?? `field${index}`,
        required: false,
        type: icebergTypeDefinition(field.type),
      })),
    };
  }

  if (type === 'integer') return 'int';
  if (type === 'bigint') return 'long';
  if (characterTypeParameters(type)?.kind === 'varchar') return 'string';
  const temporal = temporalTypeParameters(type);
  if (temporal !== undefined) {
    if (temporal.kind === 'date') return 'date';
    if (temporal.kind === 'time') {
      if (temporal.withTimeZone || temporal.precision !== 6) {
        throw new Error(`Iceberg does not support Trino type ${type}`);
      }
      return 'time';
    }
    if (temporal.precision === 6) return temporal.withTimeZone ? 'timestamptz' : 'timestamp';
    if (temporal.precision === 9) return temporal.withTimeZone ? 'timestamptz_ns' : 'timestamp_ns';
    throw new Error(`Iceberg does not support Trino type ${type}`);
  }

  switch (type) {
    case 'boolean': return 'boolean';
    case 'real': return 'float';
    case 'double': return 'double';
    case 'uuid': return 'uuid';
    case 'varbinary': return 'binary';
    case 'variant': return 'variant';
    default: throw new Error(`Iceberg does not support Trino type ${type}`);
  }
}

function icebergRetention(retention: ConnectorBranchRetention) {
  return {
    ...(retention.maxReferenceAgeInMs === undefined
      ? {} : { maxRefAgeMs: retention.maxReferenceAgeInMs }),
    ...(retention.minSnapshotsToKeep === undefined
      ? {} : { minSnapshotsToKeep: retention.minSnapshotsToKeep }),
    ...(retention.maxSnapshotAgeInMs === undefined
      ? {} : { maxSnapshotAgeMs: retention.maxSnapshotAgeInMs }),
  };
}

function parseNamespace(schema: string, separator: string): readonly string[] {
  const parts = schema.split(separator).map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length === 0) throw new Error('An Iceberg schema name is required');
  return parts;
}

function tableContext(table: TableHandle): IcebergTableContext {
  const context = table.connectorData as Partial<IcebergTableContext> | undefined;
  if (context?.table === undefined || context.identifier === undefined) {
    throw new Error(`Table ${table.schema}.${table.name} was not loaded from an Iceberg REST catalog`);
  }
  return context as IcebergTableContext;
}

async function* icebergWriteRows(
  fields: readonly { readonly name: string; readonly type: unknown }[],
  rows: AsyncIterable<Row>,
  signal?: AbortSignal,
): AsyncIterable<Readonly<Record<string, unknown>>> {
  for await (const row of rows) {
    signal?.throwIfAborted();
    let names: Map<string, string> | undefined;
    const output: Record<string, unknown> = Object.create(null);
    for (const field of fields) {
      if (!Object.hasOwn(row, field.name)) {
        names ??= new Map(Object.keys(row).map((name) => [normalizeName(name), name]));
      }
      const sourceName = names === undefined ? field.name : names.get(normalizeName(field.name));
      output[field.name] = sourceName === undefined
        ? null
        : toIcebergWriteValue(row[sourceName], field.type, field.name);
    }
    yield output;
  }
}

function toIcebergWriteValue(value: TrinoValue | undefined, icebergType: unknown, path: string): unknown {
  if (value === null || value === undefined) return null;
  if (icebergType === 'variant') {
    if (!isVariantValue(value)) throw new Error(`Trino value for ${path} is not a VARIANT`);
    return {
      metadata: new Uint8Array(Buffer.from(value.metadata, 'base64')),
      value: new Uint8Array(Buffer.from(value.value, 'base64')),
    };
  }
  if (icebergType !== null && typeof icebergType === 'object') {
    const type = icebergType as Record<string, unknown>;
    if (type.type === 'list') {
      const items = isArrayValue(value) ? value.values : Array.isArray(value) ? value as TrinoValue[] : undefined;
      if (items === undefined) throw new Error(`Trino value for ${path} is not an array`);
      return items.map((item) => toIcebergWriteValue(item, type.element, path));
    }
    if (type.type === 'map') {
      const entries = isMapValue(value) ? value.entries : icebergMapEntries(value);
      if (entries === undefined) throw new Error(`Trino value for ${path} is not a map`);
      return new Map(entries.map(([key, item]) => [
        toIcebergWriteValue(key as TrinoValue, type.key, path),
        toIcebergWriteValue(item as TrinoValue, type.value, path),
      ]));
    }
    if (type.type === 'struct' && Array.isArray(type.fields)) {
      const fields = type.fields as readonly Record<string, unknown>[];
      const values = isRowValue(value) ? value.values : undefined;
      const record = value !== null && typeof value === 'object' && !Array.isArray(value) && !isRowValue(value)
        ? value as Readonly<Record<string, unknown>>
        : undefined;
      return Object.fromEntries(fields.map((field, index) => {
        const name = String(field.name ?? '');
        const source = values === undefined
          ? record === undefined ? undefined : findObjectField(record, name)
          : values[index];
        return [name, toIcebergWriteValue(source as TrinoValue | undefined, field.type, `${path}.${name}`)];
      }));
    }
  }
  if (isDecimalValue(value)) return formatTrinoDecimal(value.unscaled, value.scale);
  if (isTemporalValue(value)) return value.value.replace(' ', 'T');
  if (isCharValue(value)) return value.value;
  if (isNumberValue(value)) {
    if ('special' in value) return Number(value.special);
    return Number(formatTrinoDecimal(value.unscaled, value.scale));
  }
  if (isIntervalValue(value)) throw new Error(`Iceberg does not support writing interval values in ${path}`);
  if (isJsonValue(value)) throw new Error(`Iceberg does not support writing JSON values in ${path}`);
  return value;
}

function formatTrinoDecimal(unscaled: bigint, scale: number): string {
  const negative = unscaled < 0n;
  const digits = (negative ? -unscaled : unscaled).toString().padStart(scale + 1, '0');
  const integer = scale === 0 ? digits : digits.slice(0, -scale);
  const fraction = scale === 0 ? '' : `.${digits.slice(-scale)}`;
  return `${negative ? '-' : ''}${integer}${fraction}`;
}

function nonNegativeEstimate(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const estimate = Number(value);
  return Number.isSafeInteger(estimate) && estimate >= 0 ? estimate : undefined;
}

function taskGroupSplit(split: ConnectorSplit): IcebergTaskGroupSplit {
  const payload = split.connectorData as Partial<IcebergTaskGroupSplit> | undefined;
  if (
    payload?.kind !== 'iceberg-rest-task-group'
    || payload.group === undefined
    || typeof payload.group.snapshotId !== 'bigint'
    || !Array.isArray(payload.group.tasks)
    || !Array.isArray(payload.group.storageCredentials)
  ) {
    throw new Error(`Invalid Iceberg task group split ${split.id}`);
  }
  return payload as IcebergTaskGroupSplit;
}

function trinoType(type: unknown): TrinoType {
  if (type !== null && typeof type === 'object') {
    const complex = type as Record<string, unknown>;
    if (complex.type === 'list') return arrayType(trinoType(complex.element));
    if (complex.type === 'map') return mapType(trinoType(complex.key), trinoType(complex.value));
    if (complex.type === 'struct' && Array.isArray(complex.fields)) {
      const fields = complex.fields.map((field) => {
        if (field === null || typeof field !== 'object') throw new Error('Invalid Iceberg struct field');
        const record = field as Record<string, unknown>;
        if (typeof record.name !== 'string') throw new Error('Iceberg struct field is missing a name');
        return { name: record.name, type: trinoType(record.type) } satisfies RowTypeField;
      });
      return rowType(fields);
    }
    return 'unknown';
  }
  if (typeof type !== 'string') return 'unknown';
  const decimal = /^decimal\((\d+)\s*,\s*(\d+)\)$/i.exec(type);
  if (decimal !== null) return decimalType(Number(decimal[1]), Number(decimal[2]));
  switch (type) {
    case 'boolean': return 'boolean';
    case 'int': return 'integer';
    case 'long': return 'bigint';
    case 'float': return 'real';
    case 'double': return 'double';
    case 'string':
      return 'varchar';
    case 'date':
    case 'time':
    case 'timestamp':
    case 'timestamptz':
    case 'timestamp_ns':
    case 'timestamptz_ns':
      return temporalTypeForIceberg(type)!;
    case 'uuid': return 'uuid';
    case 'binary': return 'varbinary';
    case 'variant': return 'variant';
    case 'unknown': return 'unknown';
    default:
      return type.startsWith('fixed[') ? 'varbinary' : 'unknown';
  }
}

function toTrinoValue(value: unknown, icebergType: unknown): TrinoValue {
  if (icebergType !== null && typeof icebergType === 'object') {
    if (value === null || value === undefined) return null;
    const complex = icebergType as Record<string, unknown>;
    if (complex.type === 'list') {
      if (!Array.isArray(value)) throw new Error('Iceberg list value is not an array');
      const converted = value.map((item) => toTrinoValue(item, complex.element));
      return coerceNestedValue(converted, trinoType(icebergType));
    }
    if (complex.type === 'struct' && Array.isArray(complex.fields)) {
      const fields = complex.fields as readonly Record<string, unknown>[];
      const converted = fields.map((field, index) => {
        const source = value !== null && typeof value === 'object' && !Array.isArray(value)
          ? findObjectField(value as Record<string, unknown>, String(field.name ?? ''))
          : Array.isArray(value) ? value[index] : undefined;
        return toTrinoValue(source, field.type);
      });
      return coerceNestedValue(converted, trinoType(icebergType));
    }
    if (complex.type === 'map') {
      const entries = icebergMapEntries(value);
      if (entries === undefined) throw new Error('Iceberg map value is not a map or entry list');
      const converted = entries.map(([key, item]) => [
        toTrinoValue(key, complex.key),
        toTrinoValue(item, complex.value),
      ] as const);
      return coerceNestedValue(converted, trinoType(icebergType));
    }
    return value as TrinoValue;
  }
  if (typeof icebergType === 'string') {
    if (icebergType === 'variant' && value !== null && value !== undefined) {
      if (typeof value !== 'object' || !('metadata' in value) || !('value' in value)
        || !(value.metadata instanceof Uint8Array) || !(value.value instanceof Uint8Array)) {
        throw new Error('Iceberg VARIANT value must contain metadata and value bytes');
      }
      return variantFromBinary(value.metadata, value.value);
    }
    const decimal = /^decimal\((\d+)\s*,\s*(\d+)\)$/i.exec(icebergType);
    if (decimal !== null && value !== null && value !== undefined) {
      return decimalFromString(String(value), Number(decimal[1]), Number(decimal[2]), true);
    }
    if (icebergType === 'int' && value !== null && value !== undefined) {
      const integer = typeof value === 'bigint'
        ? value
        : typeof value === 'number' && Number.isSafeInteger(value)
          ? BigInt(value)
          : typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())
            ? BigInt(value.trim())
            : undefined;
      if (integer === undefined) throw new Error('Iceberg int value is not an exact integer');
      return checkedInteger(integer, 'integer');
    }
    if (icebergType === 'float' && value !== null && value !== undefined) {
      if (typeof value !== 'number' && typeof value !== 'bigint') {
        throw new Error('Iceberg float value is not numeric');
      }
      return Math.fround(Number(value));
    }
    if (icebergType === 'uuid' && value !== null && value !== undefined) {
      if (typeof value === 'string') return normalizeUuid(value);
      if (value instanceof Uint8Array) return uuidFromBytes(value);
      throw new Error('Iceberg UUID value is not a UUID or 16-byte value');
    }
    if ((icebergType === 'binary' || icebergType.startsWith('fixed[')) && value !== null && value !== undefined) {
      if (!(value instanceof Uint8Array)) throw new Error('Iceberg binary value is not a byte array');
      return new Uint8Array(value);
    }
    const temporalType = temporalTypeForIceberg(icebergType);
    if (temporalType !== undefined) {
      if (value === null || value === undefined) return null;
      const formatted = icebergType === 'date'
        ? formatDate(value)
        : icebergType === 'time'
          ? formatTime(value)
          : formatTimestamp(value, icebergType);
      return temporalValue(formatted, temporalType);
    }
  }
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return value;
  }
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'undefined') return null;
  const encoded = JSON.stringify(value, (_key, current: unknown) => (
    typeof current === 'bigint' ? current.toString() : current
  ));
  return encoded ?? String(value);
}

function icebergMapEntries(value: unknown): readonly (readonly [unknown, unknown])[] | undefined {
  if (value instanceof Map) return [...value.entries()];
  if (Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2)) {
    return value as readonly (readonly [unknown, unknown])[];
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value);
  }
  return undefined;
}

function findObjectField(value: Readonly<Record<string, unknown>>, fieldName: string): unknown {
  const key = Object.keys(value).find((candidate) => normalizeName(candidate) === normalizeName(fieldName));
  return key === undefined ? undefined : value[key];
}

function formatDate(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Iceberg date value is not a date or epoch-day integer');
  return new Date(Number(value) * 86_400_000).toISOString().slice(0, 10);
}

function formatTime(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString().slice(11, 19);
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Iceberg time value is not a time or microsecond integer');
  const micros = typeof value === 'bigint' ? value : BigInt(value);
  const seconds = micros / 1_000_000n;
  const fraction = micros % 1_000_000n;
  const hours = Number(seconds / 3_600n);
  const minutes = Number((seconds % 3_600n) / 60n);
  const wholeSeconds = Number(seconds % 60n);
  const fractionText = fraction === 0n ? '' : `.${fraction.toString().padStart(6, '0').replace(/0+$/, '')}`;
  return `${twoDigits(hours)}:${twoDigits(minutes)}:${twoDigits(wholeSeconds)}${fractionText}`;
}

function formatTimestamp(value: unknown, type: string): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) {
    const iso = value.toISOString();
    return type.startsWith('timestamptz') ? iso : iso.slice(0, -1);
  }
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Iceberg timestamp value is not a timestamp or epoch integer');
  const nanos = type.endsWith('_ns');
  const scale = nanos ? 1_000_000_000n : 1_000_000n;
  let seconds = (typeof value === 'bigint' ? value : BigInt(value)) / scale;
  let fraction = (typeof value === 'bigint' ? value : BigInt(value)) % scale;
  if (fraction < 0n) {
    seconds--;
    fraction += scale;
  }
  const whole = new Date(Number(seconds) * 1_000).toISOString().slice(0, 19);
  const digits = nanos ? 9 : 6;
  const fractionalText = fraction === 0n
    ? ''
    : `.${fraction.toString().padStart(digits, '0').replace(/0+$/, '')}`;
  return `${whole}${fractionalText}${type.startsWith('timestamptz') ? 'Z' : ''}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
