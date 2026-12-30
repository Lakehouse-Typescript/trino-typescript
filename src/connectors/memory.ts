import type { Column, ConnectorSession, ConnectorSplit, Row, TableHandle, TableStatistics, TrinoType, TrinoValue } from '../types.js';
import {
  commonIntegerType,
  isCharValue,
  decimalTypeParameters,
  inferType,
  integerDecimalPrecision,
  isDecimalValue,
  isCharacterType,
  isIntegerType,
  isIntervalValue,
  isNumberValue,
  isTemporalValue,
} from '../types.js';
import type {
  Connector,
  ConnectorCommentTarget,
  ObjectPrivilege,
  MaterializedViewPropertyChange,
  PrivilegeGrantFilter,
  PrivilegeObject,
  RoleStoreSnapshot,
  SecurityPrincipal,
  StoredCatalogFunction,
  StoredPrivilegeDeny,
  StoredPrivilegeGrant,
  StoredRoleGrant,
  TableAlteration,
  SchemaDefinition,
} from './connector.js';
import { RoleStore } from './connector.js';
import type { MaterializedViewDefinition, ViewDefinition } from './connector.js';
import { normalizeName } from './connector.js';
import { decimalCanonicalString, decimalCommonType, decimalCompare, decimalFromString, decimalRescale, decimalToString } from '../sql/decimal.js';
import { numberCanonicalString, numberCompare, numberFromString, numberToDouble } from '../sql/number.js';
import { checkedInteger, normalizeUuid } from '../sql/primitives.js';
import { commonTemporalType, isTemporalType, temporalValue } from '../sql/temporal.js';
import { coerceNestedValue, parseComplexType } from '../sql/complex.js';
import { castInterval, commonIntervalType, isIntervalType } from '../sql/interval.js';
import { tokenize } from '../sql/lexer.js';
import { readArrowTable, type ArrowTable } from './memory-arrow.js';

const memoryTextEncoder = new TextEncoder();

function samePrincipal(left: SecurityPrincipal, right: SecurityPrincipal): boolean {
  return left.kind === right.kind && normalizeName(left.name) === normalizeName(right.name);
}

function formatPrivilegeObject(object: PrivilegeObject, catalog?: string): string {
  const name = object.kind === 'SCHEMA' ? object.schema : `${object.schema}.${object.table}`;
  return `${catalog === undefined ? '' : `${catalog}.`}${name}`;
}

interface MemoryTable {
  readonly handle: TableHandle;
  readonly rows: readonly Row[];
}

interface MemoryTransaction {
  readonly connector: MemoryConnector;
  readonly readOnly: boolean;
  readonly schemas: ReadonlySet<string>;
  readonly schemaDefinitions: ReadonlyMap<string, SchemaDefinition>;
  readonly tables: ReadonlyMap<string, MemoryTable>;
  readonly views: ReadonlyMap<string, ViewDefinition>;
  readonly materializedViews: ReadonlyMap<string, MaterializedViewDefinition>;
  readonly materializedViewRefreshTimes: ReadonlyMap<string, number>;
  readonly functions: ReadonlyMap<string, readonly StoredCatalogFunction[]>;
  readonly roles: RoleStoreSnapshot;
}

export interface MemoryConnectorOptions {
  readonly enforcePrivileges?: boolean;
  readonly privilegeAdmins?: readonly string[];
}

export class MemoryConnector implements Connector {
  readonly supportsRemoteExecution = false;
  readonly #schemas = new Set<string>();
  readonly #schemaDefinitions = new Map<string, SchemaDefinition>();
  readonly #tables = new Map<string, MemoryTable>();
  readonly #views = new Map<string, ViewDefinition>();
  readonly #materializedViews = new Map<string, MaterializedViewDefinition>();
  readonly #materializedViewRefreshTimes = new Map<string, number>();
  readonly #functions = new Map<string, readonly StoredCatalogFunction[]>();
  readonly #roles = new RoleStore();
  readonly #transactions = new Map<string, MemoryTransaction>();
  readonly #enforcePrivileges: boolean;
  readonly #privilegeAdmins: ReadonlySet<string>;
  #readOnly = false;

  constructor(readonly splitSize = 1024, options: MemoryConnectorOptions = {}) {
    if (!Number.isSafeInteger(splitSize) || splitSize < 1) {
      throw new RangeError('splitSize must be a positive safe integer');
    }
    this.#enforcePrivileges = options.enforcePrivileges ?? false;
    this.#privilegeAdmins = new Set((options.privilegeAdmins ?? []).map(normalizeName));
    this.createSchema('default');
  }

  listRoles(): readonly string[] {
    return this.#roles.listRoles();
  }

  listRoleGrants(grantee?: SecurityPrincipal): readonly StoredRoleGrant[] {
    return this.#roles.listRoleGrants(grantee);
  }

  createRole(role: string, admin: SecurityPrincipal): void {
    this.ensureWritable();
    this.#roles.createRole(role, admin);
  }

  dropRole(role: string, ifExists: boolean): void {
    this.ensureWritable();
    this.#roles.dropRole(role, ifExists);
  }

  grantRoles(
    roles: readonly string[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    adminOption: boolean,
  ): void {
    this.ensureWritable();
    this.#roles.grantRoles(roles, grantees, grantor, adminOption);
  }

  revokeRoles(
    roles: readonly string[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    adminOptionOnly: boolean,
  ): void {
    this.ensureWritable();
    this.#roles.revokeRoles(roles, grantees, grantor, adminOptionOnly);
  }

  checkCanManageRoles(
    action: 'CREATE' | 'DROP' | 'GRANT' | 'REVOKE',
    roles: readonly string[],
    session: ConnectorSession,
  ): void {
    if (!this.#enforcePrivileges || action === 'CREATE' || this.isPrivilegeAdmin(session.user)) return;
    const principals: SecurityPrincipal[] = [
      { kind: 'USER', name: session.user },
      ...[...this.grantedRolesToUser(session.user)].map((name) => ({ kind: 'ROLE' as const, name })),
    ];
    for (const role of roles) {
      if (action === 'DROP' && !this.#roles.listRoles().some((existing) => normalizeName(existing) === normalizeName(role))) {
        continue;
      }
      if (!this.#roles.isRoleAdmin(role, principals)) {
        throw new Error(`Access denied: cannot ${action.toLocaleLowerCase('en-US')} ROLE ${role}`);
      }
    }
  }

  listPrivilegeGrants(filter?: PrivilegeGrantFilter): readonly StoredPrivilegeGrant[] {
    return this.#roles.listPrivilegeGrants(filter);
  }

  listPrivilegeDenials(filter?: PrivilegeGrantFilter): readonly StoredPrivilegeDeny[] {
    return this.#roles.listPrivilegeDenials(filter);
  }

  grantPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    grantOption: boolean,
  ): void {
    this.ensureWritable();
    this.#roles.grantPrivileges(object, privileges, grantees, grantor, grantOption);
  }

  revokePrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
    grantOptionOnly: boolean,
  ): void {
    this.ensureWritable();
    this.#roles.revokePrivileges(object, privileges, grantees, grantor, grantOptionOnly);
  }

  denyPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    grantor: SecurityPrincipal,
  ): void {
    this.ensureWritable();
    this.#roles.denyPrivileges(object, privileges, grantees, grantor);
  }

  removeDeniedPrivileges(
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
  ): void {
    this.ensureWritable();
    this.#roles.removeDeniedPrivileges(object, privileges, grantees);
  }

  checkCanAccess(object: PrivilegeObject, privilege: ObjectPrivilege, session: ConnectorSession): void {
    if (!this.#enforcePrivileges || this.isPrivilegeAdmin(session.user)) return;
    if (this.hasDeniedPrivilege(object, privilege, session)) {
      throw new Error(`Access denied: cannot ${privilege.toLocaleLowerCase('en-US')} ${formatPrivilegeObject(object, session.catalog)}`);
    }
    if (!this.hasPrivilege(object, privilege, session)) {
      throw new Error(`Access denied: cannot ${privilege.toLocaleLowerCase('en-US')} ${formatPrivilegeObject(object, session.catalog)}`);
    }
  }

  checkCanManageTable(action: 'ALTER' | 'DROP', object: Extract<PrivilegeObject, { readonly kind: 'TABLE' }>, session: ConnectorSession): void {
    if (!this.#enforcePrivileges || this.isPrivilegeAdmin(session.user)) return;
    throw new Error(`Access denied: cannot ${action.toLocaleLowerCase('en-US')} TABLE ${object.schema}.${object.table}`);
  }

  checkCanManageFunction(action: 'CREATE' | 'DROP', schema: string, functionName: string, session: ConnectorSession): void {
    if (!this.#enforcePrivileges || this.isPrivilegeAdmin(session.user)) return;
    throw new Error(`Access denied: cannot ${action.toLocaleLowerCase('en-US')} FUNCTION ${schema}.${functionName}`);
  }

  checkCanManagePrivileges(
    action: 'GRANT' | 'REVOKE' | 'REVOKE_GRANT_OPTION' | 'DENY',
    object: PrivilegeObject,
    privileges: readonly ObjectPrivilege[],
    grantees: readonly SecurityPrincipal[],
    session: ConnectorSession,
  ): void {
    if (!this.#enforcePrivileges || this.isPrivilegeAdmin(session.user)) return;
    if (action === 'DENY') {
      throw new Error(`Access denied: cannot DENY ${privileges.join(', ')} on ${formatPrivilegeObject(object, session.catalog)}`);
    }
    const hasGrantOption = privileges.every((privilege) => this.hasPrivilege(object, privilege, session, true));
    if (hasGrantOption) return;
    const privilegeList = privileges.join(', ');
    throw new Error(`Access denied: cannot ${action.toLocaleLowerCase('en-US')} ${privilegeList} on ${formatPrivilegeObject(object, session.catalog)}`);
  }

  beginTransaction(transactionId: string, readOnly: boolean): void {
    const existing = this.#transactions.get(transactionId);
    if (existing !== undefined) {
      if (existing.readOnly !== readOnly) throw new Error(`Transaction ${transactionId} already has a different mode`);
      return;
    }
    const connector = new MemoryConnector(this.splitSize, {
      enforcePrivileges: this.#enforcePrivileges,
      privilegeAdmins: [...this.#privilegeAdmins],
    });
    connector.#schemas.clear();
    this.#schemas.forEach((schema) => connector.#schemas.add(schema));
    connector.#schemaDefinitions.clear();
    this.#schemaDefinitions.forEach((definition, schema) => connector.#schemaDefinitions.set(schema, definition));
    connector.#tables.clear();
    this.#tables.forEach((table, key) => connector.#tables.set(key, table));
    connector.#views.clear();
    this.#views.forEach((view, key) => connector.#views.set(key, view));
    connector.#materializedViews.clear();
    this.#materializedViews.forEach((view, key) => connector.#materializedViews.set(key, view));
    connector.#materializedViewRefreshTimes.clear();
    this.#materializedViewRefreshTimes.forEach((refreshedAt, key) => connector.#materializedViewRefreshTimes.set(key, refreshedAt));
    connector.#functions.clear();
    this.#functions.forEach((functions, key) => connector.#functions.set(key, functions));
    const roleSnapshot = this.#roles.snapshot();
    connector.#roles.restore(roleSnapshot);
    connector.#readOnly = readOnly;
    this.#transactions.set(transactionId, {
      connector,
      readOnly,
      schemas: new Set(this.#schemas),
      schemaDefinitions: new Map(this.#schemaDefinitions),
      tables: new Map(this.#tables),
      views: new Map(this.#views),
      materializedViews: new Map(this.#materializedViews),
      materializedViewRefreshTimes: new Map(this.#materializedViewRefreshTimes),
      functions: new Map(this.#functions),
      roles: roleSnapshot,
    });
  }

  getTransactionConnector(transactionId: string): Connector | undefined {
    return this.#transactions.get(transactionId)?.connector;
  }

  prepareTransaction(transactionId: string): void {
    const transaction = this.#transactions.get(transactionId);
    if (transaction !== undefined && !transaction.readOnly) this.assertUnchanged(transaction, transactionId);
  }

  commitTransaction(transactionId: string): void {
    const transaction = this.#transactions.get(transactionId);
    if (transaction === undefined) return;
    if (!transaction.readOnly) {
      this.assertUnchanged(transaction, transactionId);
      this.#schemas.clear();
      transaction.connector.#schemas.forEach((schema) => this.#schemas.add(schema));
      this.#schemaDefinitions.clear();
      transaction.connector.#schemaDefinitions.forEach((definition, schema) => {
        this.#schemaDefinitions.set(schema, definition);
      });
      this.#tables.clear();
      transaction.connector.#tables.forEach((table, key) => this.#tables.set(key, table));
      this.#views.clear();
      transaction.connector.#views.forEach((view, key) => this.#views.set(key, view));
      this.#materializedViews.clear();
      transaction.connector.#materializedViews.forEach((view, key) => this.#materializedViews.set(key, view));
      this.#materializedViewRefreshTimes.clear();
      transaction.connector.#materializedViewRefreshTimes.forEach((refreshedAt, key) => {
        this.#materializedViewRefreshTimes.set(key, refreshedAt);
      });
      this.#functions.clear();
      transaction.connector.#functions.forEach((functions, key) => this.#functions.set(key, functions));
      this.#roles.restore(transaction.connector.#roles.snapshot());
    }
    this.#transactions.delete(transactionId);
  }

  rollbackTransaction(transactionId: string): void {
    this.#transactions.delete(transactionId);
  }

  getSchemaDefinition(schema: string): SchemaDefinition | undefined {
    const definition = this.#schemaDefinitions.get(normalizeName(schema));
    if (definition === undefined) return undefined;
    return {
      ...(definition.owner === undefined ? {} : { owner: { ...definition.owner } }),
      properties: { ...(definition.properties ?? {}) },
    };
  }

  createSchema(
    schema: string,
    ifNotExists = true,
    properties: Readonly<Record<string, TrinoValue>> = {},
    owner?: SecurityPrincipal,
  ): boolean {
    this.ensureWritable();
    const key = normalizeName(schema);
    if (this.#schemas.has(key)) {
      if (ifNotExists) return false;
      throw new Error(`Schema ${schema} already exists`);
    }
    const normalizedProperties = Object.fromEntries(Object.entries(properties)
      .map(([name, value]) => [normalizeName(name), value]));
    const normalizedOwner = owner === undefined ? undefined : this.normalizeSchemaOwner(owner);
    this.#schemas.add(key);
    this.#schemaDefinitions.set(key, {
      properties: normalizedProperties,
      ...(normalizedOwner === undefined ? {} : { owner: normalizedOwner }),
    });
    return true;
  }

  setSchemaAuthorization(schema: string, owner: SecurityPrincipal): void {
    this.ensureWritable();
    const key = normalizeName(schema);
    const definition = this.#schemaDefinitions.get(key);
    if (!this.#schemas.has(key) || definition === undefined) throw new Error(`Schema ${schema} does not exist`);
    this.#schemaDefinitions.set(key, { ...definition, owner: this.normalizeSchemaOwner(owner) });
  }

  renameSchema(schema: string, newName: string): void {
    this.ensureWritable();
    const oldKey = normalizeName(schema);
    const newKey = normalizeName(newName);
    if (!this.#schemas.has(oldKey)) throw new Error(`Schema ${schema} does not exist`);
    if (oldKey === newKey) return;
    if (this.#schemas.has(newKey)) throw new Error(`Schema ${newName} already exists`);

    const oldPrefix = `${oldKey}.`;
    for (const [key, table] of [...this.#tables]) {
      if (!key.startsWith(oldPrefix)) continue;
      this.#tables.delete(key);
      const name = key.slice(oldPrefix.length);
      this.#tables.set(`${newKey}.${name}`, {
        ...table,
        handle: { ...table.handle, schema: newKey },
      });
    }
    for (const [key, view] of [...this.#views]) {
      if (!key.startsWith(oldPrefix)) continue;
      this.#views.delete(key);
      this.#views.set(`${newKey}.${key.slice(oldPrefix.length)}`, { ...view, schema: newKey });
    }
    for (const [key, view] of [...this.#materializedViews]) {
      if (!key.startsWith(oldPrefix)) continue;
      this.#materializedViews.delete(key);
      this.#materializedViews.set(`${newKey}.${key.slice(oldPrefix.length)}`, { ...view, schema: newKey });
    }
    const schemaDefinition = this.#schemaDefinitions.get(oldKey);
    if (schemaDefinition !== undefined) {
      this.#schemaDefinitions.delete(oldKey);
      this.#schemaDefinitions.set(newKey, schemaDefinition);
    }
    for (const [key, refreshedAt] of [...this.#materializedViewRefreshTimes]) {
      if (!key.startsWith(oldPrefix)) continue;
      this.#materializedViewRefreshTimes.delete(key);
      this.#materializedViewRefreshTimes.set(`${newKey}.${key.slice(oldPrefix.length)}`, refreshedAt);
    }
    for (const [key, functions] of [...this.#functions]) {
      if (!key.startsWith(oldPrefix)) continue;
      this.#functions.delete(key);
      this.#functions.set(`${newKey}.${key.slice(oldPrefix.length)}`, functions.map((stored) => ({
        ...stored,
        createSql: renameFunctionSchema(stored.createSql, oldKey, newKey),
      })));
    }
    this.#roles.renamePrivilegeSchema(oldKey, newKey);
    this.#schemas.delete(oldKey);
    this.#schemas.add(newKey);
  }

  registerTable(
    schema: string,
    name: string,
    rows: readonly Row[],
    columns?: readonly Column[],
  ): TableHandle {
    return this.register(schema, name, () => {
      const fields = (columns ?? inferColumns(rows)).map((column) => ({ ...column }));
      const names = fields.map((column) => normalizeName(column.name));
      let previousKeys: string[] | undefined;
      let sources: (string | undefined)[] = [];
      const normalizedRows = rows.map((row) => {
        // Adjacent records usually have the same keys in the same order.
        // Rebind on any change, preserving the first case-insensitive match.
        const keys = Object.keys(row);
        if (keys.length !== previousKeys?.length || keys.some((key, i) => key !== previousKeys![i])) {
          const first = new Map<string, string>();
          for (const key of keys) {
            const name = normalizeName(key);
            if (!first.has(name)) { first.set(name, key); }
          }
          sources = names.map((name) => first.get(name));
          previousKeys = keys;
        }
        const normalized: Record<string, TrinoValue> = Object.create(null);
        for (let i = 0; i < fields.length; i++) {
          const column = fields[i]!;
          const sourceName = sources[i];
          normalized[column.name] = sourceName === undefined
            ? null
            : coerceMemoryValue(row[sourceName] ?? null, column.type);
        }
        return normalized;
      });
      return { columns: fields, rows: normalizedRows };
    });
  }

  /** Snapshot an Arrow table or record batch, preserving field order and nullability. */
  registerArrow(schema: string, name: string, table: ArrowTable): TableHandle {
    return this.register(schema, name, () => readArrowTable(table));
  }

  private register(
    schema: string,
    name: string,
    prepare: () => { columns: readonly Column[]; rows: readonly Row[] },
  ): TableHandle {
    this.ensureWritable();
    const schemaKey = normalizeName(schema);
    const tableKey = normalizeName(name);
    const key = `${schemaKey}.${tableKey}`;
    if (this.#tables.has(key)) throw new Error(`Table ${schema}.${name} is already registered`);
    if (this.#views.has(key)) throw new Error(`View ${schema}.${name} already exists`);
    if (this.#materializedViews.has(key)) throw new Error(`Materialized view ${schema}.${name} already exists`);

    const { columns, rows } = prepare();
    const handle: TableHandle = { schema: schemaKey, name: tableKey, columns };
    this.createSchema(schemaKey);
    this.#tables.set(key, { handle, rows });
    return handle;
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
    this.ensureWritable();
    if (properties !== undefined && Object.keys(properties).length > 0) {
      throw new Error('Memory connector does not support CREATE TABLE properties');
    }
    const schemaKey = normalizeName(schema);
    const tableKey = normalizeName(name);
    if (!this.#schemas.has(schemaKey)) throw new Error(`Schema ${schema} does not exist`);
    const key = `${schemaKey}.${tableKey}`;
    if (this.#views.has(key)) throw new Error(`View ${schema}.${name} already exists`);
    if (this.#materializedViews.has(key)) throw new Error(`Materialized view ${schema}.${name} already exists`);
    const existing = this.#tables.get(key);
    if (existing !== undefined && !replace) {
      if (!ifNotExists) throw new Error(`Table ${schema}.${name} already exists`);
      return { table: existing.handle, created: false, updateCount: 0 };
    }

    const normalizedColumns = columns.map((column) => ({ ...column, name: normalizeName(column.name) }));
    const columnNames = new Set<string>();
    for (const column of normalizedColumns) {
      if (columnNames.has(column.name)) throw new Error(`Column ${column.name} is specified more than once`);
      columnNames.add(column.name);
    }
    const handle: TableHandle = { schema: schemaKey, name: tableKey, columns: normalizedColumns };
    const pending = initialRows === undefined
      ? []
      : await normalizeRows(normalizedColumns, initialRows, signal);
    this.#tables.set(key, { handle, rows: pending });
    return { table: handle, created: true, updateCount: pending.length };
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

  async insertRows(table: TableHandle, rows: AsyncIterable<Row>, signal: AbortSignal): Promise<number> {
    this.ensureWritable();
    const key = `${normalizeName(table.schema)}.${normalizeName(table.name)}`;
    if (this.#materializedViews.has(key)) throw new Error(`Cannot insert into materialized view ${table.schema}.${table.name}`);
    const existing = this.#tables.get(key);
    if (existing === undefined) throw new Error(`Table ${table.schema}.${table.name} does not exist`);
    const pending = await normalizeRows(existing.handle.columns, rows, signal);
    const current = this.#tables.get(key);
    if (current === undefined) throw new Error(`Table ${table.schema}.${table.name} does not exist`);
    this.#tables.set(key, { handle: { ...current.handle }, rows: [...current.rows, ...pending] });
    return pending.length;
  }

  async replaceRows(table: TableHandle, rows: AsyncIterable<Row>, signal: AbortSignal): Promise<void> {
    this.ensureWritable();
    const key = `${normalizeName(table.schema)}.${normalizeName(table.name)}`;
    if (this.#materializedViews.has(key)) throw new Error(`Cannot modify materialized view ${table.schema}.${table.name}`);
    const existing = this.#tables.get(key);
    if (existing === undefined) throw new Error(`Table ${table.schema}.${table.name} does not exist`);
    if (existing.handle !== table) throw new Error(`Table ${table.schema}.${table.name} changed while the statement was running`);

    const pending = await normalizeRows(existing.handle.columns, rows, signal);
    const current = this.#tables.get(key);
    if (current?.handle !== table) throw new Error(`Table ${table.schema}.${table.name} changed while the statement was running`);
    this.#tables.set(key, { handle: { ...current.handle }, rows: pending });
  }

  async listSchemas(): Promise<readonly string[]> {
    return [...this.#schemas].sort();
  }

  async listTables(schema: string): Promise<readonly string[]> {
    const prefix = `${normalizeName(schema)}.`;
    return [...this.#tables.keys()]
      .filter((key) => key.startsWith(prefix))
      .filter((key) => !this.#materializedViews.has(key))
      .map((key) => key.slice(prefix.length))
      .sort();
  }

  async getTable(schema: string, table: string): Promise<TableHandle | undefined> {
    return this.#tables.get(`${normalizeName(schema)}.${normalizeName(table)}`)?.handle;
  }

  commentOn(target: ConnectorCommentTarget, comment: string | null): void {
    this.ensureWritable();
    if (target.kind === 'table') {
      const key = `${normalizeName(target.schema)}.${normalizeName(target.name)}`;
      if (this.#materializedViews.has(key)) {
        throw new Error(`Table ${target.schema}.${target.name} does not exist; use COMMENT ON MATERIALIZED VIEW`);
      }
      const existing = this.#tables.get(key);
      if (existing === undefined) throw new Error(`Table ${target.schema}.${target.name} does not exist`);
      this.#tables.set(key, { ...existing, handle: { ...existing.handle, comment } });
      return;
    }
    if (target.kind === 'column') {
      const key = `${normalizeName(target.schema)}.${normalizeName(target.relation)}`;
      const existingTable = this.#tables.get(key);
      if (existingTable !== undefined) {
        const columnIndex = existingTable.handle.columns.findIndex((column) =>
          normalizeName(column.name) === normalizeName(target.column));
        if (columnIndex < 0) throw new Error(`Column ${target.column} does not exist in ${target.schema}.${target.relation}`);
        const columns = existingTable.handle.columns.map((column, index) =>
          index === columnIndex ? { ...column, comment } : column);
        this.#tables.set(key, { ...existingTable, handle: { ...existingTable.handle, columns } });
        const materializedView = this.#materializedViews.get(key);
        if (materializedView !== undefined) this.#materializedViews.set(key, { ...materializedView, columns });
        return;
      }
      const existingView = this.#views.get(key);
      if (existingView !== undefined) {
        const columnIndex = existingView.columns.findIndex((column) =>
          normalizeName(column.name) === normalizeName(target.column));
        if (columnIndex < 0) throw new Error(`Column ${target.column} does not exist in ${target.schema}.${target.relation}`);
        const columns = existingView.columns.map((column, index) =>
          index === columnIndex ? { ...column, comment } : column);
        this.#views.set(key, { ...existingView, columns });
        return;
      }
      throw new Error(`Table or view ${target.schema}.${target.relation} does not exist`);
    }
    if (target.kind === 'view') {
      const key = `${normalizeName(target.schema)}.${normalizeName(target.name)}`;
      const existing = this.#views.get(key);
      if (existing === undefined) throw new Error(`View ${target.schema}.${target.name} does not exist`);
      this.#views.set(key, { ...existing, comment });
      return;
    }
    if (target.kind === 'materializedView') {
      const key = `${normalizeName(target.schema)}.${normalizeName(target.name)}`;
      const existing = this.#materializedViews.get(key);
      if (existing === undefined) throw new Error(`Materialized view ${target.schema}.${target.name} does not exist`);
      this.#materializedViews.set(key, { ...existing, comment });
      const table = this.#tables.get(key);
      if (table !== undefined) this.#tables.set(key, { ...table, handle: { ...table.handle, comment } });
      return;
    }
    throw new Error('Memory connector does not support comments on materialized views');
  }

  async getTableStatistics(table: TableHandle): Promise<TableStatistics | undefined> {
    const existing = this.#tables.get(`${normalizeName(table.schema)}.${normalizeName(table.name)}`);
    if (existing === undefined) return undefined;
    const rowCount = existing.rows.length;
    // Planning needs the row count. Defer column scans to statistics consumers.
    let columns: TableStatistics['columnStatistics'];
    return {
      rowCount,
      get columnStatistics() {
        return columns ??= memoryColumnStatistics(table, existing.rows);
      },
    };
  }

  async analyzeTable(table: TableHandle, properties: Readonly<Record<string, TrinoValue>>): Promise<void> {
    if (Object.keys(properties).length > 0) {
      throw new Error('The memory connector does not support ANALYZE properties');
    }
    const existing = this.#tables.get(`${normalizeName(table.schema)}.${normalizeName(table.name)}`);
    if (existing === undefined || existing.handle !== table) {
      throw new Error(`Table ${table.schema}.${table.name} changed while ANALYZE was running`);
    }
    // ANALYZE explicitly requests a full scan.
    const statistics = await this.getTableStatistics(table);
    void statistics?.columnStatistics;
  }

  async listViews(schema: string): Promise<readonly string[]> {
    const prefix = `${normalizeName(schema)}.`;
    return [...this.#views.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .sort();
  }

  async getView(schema: string, view: string): Promise<ViewDefinition | undefined> {
    return this.#views.get(`${normalizeName(schema)}.${normalizeName(view)}`);
  }

  createView(
    schema: string,
    view: string,
    definition: ViewDefinition,
    ifNotExists: boolean,
    replace: boolean,
  ): boolean {
    this.ensureWritable();
    const schemaKey = normalizeName(schema);
    const viewKey = normalizeName(view);
    if (!this.#schemas.has(schemaKey)) throw new Error(`Schema ${schema} does not exist`);
    const key = `${schemaKey}.${viewKey}`;
    if (this.#tables.has(key)) throw new Error(`Table ${schema}.${view} already exists`);
    if (this.#materializedViews.has(key)) throw new Error(`Materialized view ${schema}.${view} already exists`);
    if (this.#views.has(key)) {
      if (ifNotExists) return false;
      if (!replace) throw new Error(`View ${schema}.${view} already exists`);
    }
    this.#views.set(key, { ...definition, columns: definition.columns.map((column) => ({ ...column })) });
    return true;
  }

  async listMaterializedViews(schema: string): Promise<readonly string[]> {
    const prefix = `${normalizeName(schema)}.`;
    return [...this.#materializedViews.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .sort();
  }

  async getMaterializedView(schema: string, view: string): Promise<MaterializedViewDefinition | undefined> {
    return this.#materializedViews.get(`${normalizeName(schema)}.${normalizeName(view)}`);
  }

  isMaterializedViewStale(schema: string, view: string): boolean {
    const key = `${normalizeName(schema)}.${normalizeName(view)}`;
    const definition = this.#materializedViews.get(key);
    if (definition === undefined) throw new Error(`Materialized view ${schema}.${view} does not exist`);
    if (definition.gracePeriod === undefined) return false;
    const refreshedAt = this.#materializedViewRefreshTimes.get(key);
    if (refreshedAt === undefined) return true;
    const agePicoseconds = BigInt(Math.max(0, Date.now() - refreshedAt)) * 1_000_000_000n;
    return agePicoseconds > definition.gracePeriod.value;
  }

  createMaterializedView(
    schema: string,
    view: string,
    definition: MaterializedViewDefinition,
    ifNotExists: boolean,
    replace: boolean,
  ): boolean {
    this.ensureWritable();
    const schemaKey = normalizeName(schema);
    const viewKey = normalizeName(view);
    if (!this.#schemas.has(schemaKey)) throw new Error(`Schema ${schema} does not exist`);
    const key = `${schemaKey}.${viewKey}`;
    const existing = this.#materializedViews.get(key);
    if (existing !== undefined) {
      if (ifNotExists) return false;
      if (!replace) throw new Error(`Materialized view ${schema}.${view} already exists`);
    }
    if (this.#tables.has(key) && existing === undefined) throw new Error(`Table ${schema}.${view} already exists`);
    if (this.#views.has(key)) throw new Error(`View ${schema}.${view} already exists`);

    const columns = definition.columns.map((column) => ({ ...column, name: normalizeName(column.name) }));
    const handle: TableHandle = {
      schema: schemaKey,
      name: viewKey,
      columns,
      ...(definition.comment === undefined ? {} : { comment: definition.comment }),
    };
    const properties = Object.fromEntries(Object.entries(definition.properties ?? {}).map(([name, value]) => [normalizeName(name), value]));
    this.#materializedViews.set(key, {
      ...definition,
      schema: schemaKey,
      columns,
      properties,
      ...(definition.owner === undefined ? {} : { owner: { ...definition.owner, name: normalizeName(definition.owner.name) } }),
    });
    this.#materializedViewRefreshTimes.delete(key);
    this.#tables.set(key, { handle, rows: [] });
    return true;
  }

  renameMaterializedView(schema: string, view: string, newSchema: string, newView: string): void {
    this.ensureWritable();
    const schemaKey = normalizeName(schema);
    const viewKey = normalizeName(view);
    const newSchemaKey = normalizeName(newSchema);
    const newViewKey = normalizeName(newView);
    const key = `${schemaKey}.${viewKey}`;
    const newKey = `${newSchemaKey}.${newViewKey}`;
    const definition = this.#materializedViews.get(key);
    if (definition === undefined) throw new Error(`Materialized view ${schema}.${view} does not exist`);
    if (!this.#schemas.has(newSchemaKey)) throw new Error(`Schema ${newSchema} does not exist`);
    if (key === newKey) return;
    if (this.#tables.has(newKey)) throw new Error(`Table ${newSchema}.${newView} already exists`);
    if (this.#views.has(newKey)) throw new Error(`View ${newSchema}.${newView} already exists`);
    if (this.#materializedViews.has(newKey)) throw new Error(`Materialized view ${newSchema}.${newView} already exists`);
    const storage = this.#tables.get(key);
    if (storage === undefined) throw new Error(`Materialized view ${schema}.${view} has no storage table`);
    this.#materializedViews.delete(key);
    this.#tables.delete(key);
    const refreshedAt = this.#materializedViewRefreshTimes.get(key);
    this.#materializedViewRefreshTimes.delete(key);
    if (refreshedAt !== undefined) this.#materializedViewRefreshTimes.set(newKey, refreshedAt);
    this.#materializedViews.set(newKey, { ...definition, schema: newSchemaKey });
    this.#tables.set(newKey, {
      handle: { ...storage.handle, schema: newSchemaKey, name: newViewKey },
      rows: storage.rows,
    });
    this.#roles.renamePrivilegeObject(
      { kind: 'TABLE', schema, table: view },
      { kind: 'TABLE', schema: newSchemaKey, table: newViewKey },
    );
  }

  setMaterializedViewProperties(
    schema: string,
    view: string,
    changes: Readonly<Record<string, MaterializedViewPropertyChange>>,
  ): void {
    this.ensureWritable();
    const key = `${normalizeName(schema)}.${normalizeName(view)}`;
    const definition = this.#materializedViews.get(key);
    if (definition === undefined) throw new Error(`Materialized view ${schema}.${view} does not exist`);
    const properties: Record<string, TrinoValue> = { ...(definition.properties ?? {}) };
    for (const [property, change] of Object.entries(changes)) {
      const name = normalizeName(property);
      if (change.kind === 'default') delete properties[name];
      else properties[name] = change.value;
    }
    this.#materializedViews.set(key, { ...definition, properties });
  }

  setMaterializedViewAuthorization(schema: string, view: string, owner: SecurityPrincipal): void {
    this.ensureWritable();
    const key = `${normalizeName(schema)}.${normalizeName(view)}`;
    const definition = this.#materializedViews.get(key);
    if (definition === undefined) throw new Error(`Materialized view ${schema}.${view} does not exist`);
    const normalizedOwner = { ...owner, name: normalizeName(owner.name) };
    if (normalizedOwner.kind === 'ROLE' && normalizedOwner.name !== 'public'
      && !this.#roles.listRoles().some((role) => normalizeName(role) === normalizedOwner.name)) {
      throw new Error(`Role ${owner.name} does not exist`);
    }
    this.#materializedViews.set(key, { ...definition, owner: normalizedOwner });
  }

  async refreshMaterializedView(
    schema: string,
    view: string,
    rows: AsyncIterable<Row>,
    signal: AbortSignal,
  ): Promise<number> {
    this.ensureWritable();
    const key = `${normalizeName(schema)}.${normalizeName(view)}`;
    const definition = this.#materializedViews.get(key);
    if (definition === undefined) throw new Error(`Materialized view ${schema}.${view} does not exist`);
    const existing = this.#tables.get(key);
    if (existing === undefined) throw new Error(`Materialized view ${schema}.${view} has no storage table`);
    const pending = await normalizeRows(existing.handle.columns, rows, signal);
    const current = this.#tables.get(key);
    if (current?.handle !== existing.handle) throw new Error(`Materialized view ${schema}.${view} changed while REFRESH was running`);
    this.#tables.set(key, { handle: { ...existing.handle }, rows: pending });
    this.#materializedViewRefreshTimes.set(key, Date.now());
    return pending.length;
  }

  dropMaterializedView(schema: string, view: string, ifExists: boolean): boolean {
    this.ensureWritable();
    const key = `${normalizeName(schema)}.${normalizeName(view)}`;
    if (!this.#materializedViews.has(key)) {
      if (ifExists) return false;
      throw new Error(`Materialized view ${schema}.${view} does not exist`);
    }
    this.#materializedViews.delete(key);
    this.#tables.delete(key);
    this.#materializedViewRefreshTimes.delete(key);
    this.#roles.dropPrivilegeObject({ kind: 'TABLE', schema, table: view });
    return true;
  }

  renameView(schema: string, view: string, newSchema: string, newView: string): void {
    this.ensureWritable();
    const schemaKey = normalizeName(schema);
    const viewKey = normalizeName(view);
    const newSchemaKey = normalizeName(newSchema);
    const newViewKey = normalizeName(newView);
    const key = `${schemaKey}.${viewKey}`;
    const newKey = `${newSchemaKey}.${newViewKey}`;
    const existing = this.#views.get(key);
    if (existing === undefined) throw new Error(`View ${schema}.${view} does not exist`);
    if (!this.#schemas.has(newSchemaKey)) throw new Error(`Schema ${newSchema} does not exist`);
    if (key === newKey) return;
    if (this.#tables.has(newKey)) throw new Error(`Table ${newSchema}.${newView} already exists`);
    if (this.#views.has(newKey)) throw new Error(`View ${newSchema}.${newView} already exists`);
    if (this.#materializedViews.has(newKey)) throw new Error(`Materialized view ${newSchema}.${newView} already exists`);
    this.#views.delete(key);
    this.#views.set(newKey, { ...existing, schema: newSchemaKey });
    this.#roles.renamePrivilegeObject(
      { kind: 'TABLE', schema, table: view },
      { kind: 'TABLE', schema: newSchemaKey, table: newViewKey },
    );
  }

  dropView(schema: string, view: string, ifExists: boolean): boolean {
    this.ensureWritable();
    const key = `${normalizeName(schema)}.${normalizeName(view)}`;
    if (!this.#views.has(key)) {
      if (ifExists) return false;
      throw new Error(`View ${schema}.${view} does not exist`);
    }
    this.#views.delete(key);
    this.#roles.dropPrivilegeObject({ kind: 'TABLE', schema, table: view });
    return true;
  }

  async listFunctions(schema: string, name?: string): Promise<readonly StoredCatalogFunction[]> {
    const prefix = `${normalizeName(schema)}.`;
    return [...this.#functions.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .filter(([key]) => name === undefined || normalizeName(key.slice(prefix.length)) === normalizeName(name))
      .flatMap(([, functions]) => functions);
  }

  createFunction(schema: string, function_: StoredCatalogFunction, replace: boolean): boolean {
    this.ensureWritable();
    const schemaKey = normalizeName(schema);
    if (!this.#schemas.has(schemaKey)) throw new Error(`Schema ${schema} does not exist`);
    const name = normalizeName(function_.definition.name);
    const key = `${schemaKey}.${name}`;
    const existing = this.#functions.get(key) ?? [];
    const signature = functionSignature(function_.definition.parameters.map((parameter) => parameter.type));
    const existingIndex = existing.findIndex((candidate) =>
      functionSignature(candidate.definition.parameters.map((parameter) => parameter.type)) === signature);
    if (existingIndex >= 0 && !replace) throw new Error(`Function ${schema}.${name} already exists`);
    const next = [...existing];
    if (existingIndex >= 0) next[existingIndex] = function_;
    else next.push(function_);
    this.#functions.set(key, next);
    return existingIndex < 0;
  }

  dropFunction(
    schema: string,
    name: string,
    parameterTypes: readonly TrinoType[],
    ifExists: boolean,
  ): boolean {
    this.ensureWritable();
    const key = `${normalizeName(schema)}.${normalizeName(name)}`;
    const existing = this.#functions.get(key) ?? [];
    const signature = functionSignature(parameterTypes);
    const functionIndex = existing.findIndex((candidate) =>
      functionSignature(candidate.definition.parameters.map((parameter) => parameter.type)) === signature);
    if (functionIndex < 0) {
      if (ifExists) return false;
      throw new Error(`Function ${schema}.${name}(${parameterTypes.join(', ')}) does not exist`);
    }
    const remaining = existing.filter((_candidate, index) => index !== functionIndex);
    if (remaining.length === 0) this.#functions.delete(key);
    else this.#functions.set(key, remaining);
    return true;
  }

  alterTable(table: TableHandle, alteration: TableAlteration, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    this.ensureWritable();
    const key = `${normalizeName(table.schema)}.${normalizeName(table.name)}`;
    if (this.#materializedViews.has(key)) throw new Error(`Cannot alter materialized view ${table.schema}.${table.name}`);
    const existing = this.#tables.get(key);
    if (existing === undefined) throw new Error(`Table ${table.schema}.${table.name} does not exist`);
    if (existing.handle !== table) throw new Error(`Table ${table.schema}.${table.name} changed while the statement was running`);

    if (alteration.kind === 'renameTable') {
      const schema = normalizeName(alteration.schema);
      const name = normalizeName(alteration.name);
      if (!this.#schemas.has(schema)) throw new Error(`Schema ${alteration.schema} does not exist`);
      const newKey = `${schema}.${name}`;
      if (newKey !== key && this.#tables.has(newKey)) throw new Error(`Table ${schema}.${name} already exists`);
      if (newKey !== key && this.#views.has(newKey)) throw new Error(`View ${schema}.${name} already exists`);
      if (newKey === key) return;
      this.#tables.delete(key);
      this.#tables.set(newKey, {
        handle: { ...existing.handle, schema, name },
        rows: existing.rows,
      });
      this.#roles.renamePrivilegeObject(
        { kind: 'TABLE', schema: existing.handle.schema, table: existing.handle.name },
        { kind: 'TABLE', schema, table: name },
      );
      return;
    }

    if (alteration.kind === 'addColumn') {
      const column: Column = { ...alteration.column, name: normalizeName(alteration.column.name) };
      if (existing.handle.columns.some((candidate) => normalizeName(candidate.name) === column.name)) {
        throw new Error(`Column ${alteration.column.name} already exists`);
      }
      const columns = [...existing.handle.columns];
      const position = alteration.position;
      let index = columns.length;
      if (position?.kind === 'FIRST') index = 0;
      else if (position?.kind === 'AFTER') {
        const afterIndex = columns.findIndex((candidate) => normalizeName(candidate.name) === normalizeName(position.column));
        if (afterIndex < 0) throw new Error(`Column ${position.column} does not exist`);
        index = afterIndex + 1;
      }
      const defaultValue = alteration.defaultValue ?? null;
      if (defaultValue === null && !column.nullable && existing.rows.length > 0) {
        throw new Error(`Column ${column.name} cannot be null`);
      }
      const normalizedDefault = coerceMemoryValue(defaultValue, column.type);
      columns.splice(index, 0, column);
      const rows = remapRows(existing.rows, columns, new Map(), new Map([[column.name, normalizedDefault]]));
      this.#tables.set(key, { handle: { ...existing.handle, columns }, rows });
      return;
    }

    if (alteration.kind === 'dropColumn') {
      const column = existing.handle.columns.find((candidate) => normalizeName(candidate.name) === normalizeName(alteration.column));
      if (column === undefined) throw new Error(`Column ${alteration.column} does not exist`);
      if (existing.handle.columns.length === 1) throw new Error('Cannot drop the only column in a table');
      const columns = existing.handle.columns.filter((candidate) => candidate !== column);
      const rows = remapRows(existing.rows, columns);
      this.#tables.set(key, { handle: { ...existing.handle, columns }, rows });
      return;
    }

    const oldColumn = existing.handle.columns.find((candidate) => normalizeName(candidate.name) === normalizeName(alteration.column));
    if (oldColumn === undefined) throw new Error(`Column ${alteration.column} does not exist`);
    const newName = normalizeName(alteration.newName);
    if (newName === normalizeName(oldColumn.name)) return;
    if (existing.handle.columns.some((candidate) => normalizeName(candidate.name) === newName)) {
      throw new Error(`Column ${alteration.newName} already exists`);
    }
    const columns = existing.handle.columns.map((column) => column === oldColumn ? { ...column, name: newName } : column);
    const rows = remapRows(existing.rows, columns, new Map([[newName, oldColumn.name]]));
    this.#tables.set(key, { handle: { ...existing.handle, columns }, rows });
  }

  dropTable(schema: string, table: string, ifExists: boolean, signal?: AbortSignal): boolean {
    signal?.throwIfAborted();
    this.ensureWritable();
    const key = `${normalizeName(schema)}.${normalizeName(table)}`;
    if (this.#materializedViews.has(key)) {
      if (ifExists) return false;
      throw new Error(`Table ${schema}.${table} does not exist`);
    }
    if (!this.#tables.has(key)) {
      if (ifExists) return false;
      throw new Error(`Table ${schema}.${table} does not exist`);
    }
    this.#tables.delete(key);
    this.#roles.dropPrivilegeObject({ kind: 'TABLE', schema, table });
    return true;
  }

  dropSchema(schema: string, ifExists: boolean, cascade: boolean): boolean {
    this.ensureWritable();
    const schemaKey = normalizeName(schema);
    if (!this.#schemas.has(schemaKey)) {
      if (ifExists) return false;
      throw new Error(`Schema ${schema} does not exist`);
    }
    const prefix = `${schemaKey}.`;
    const tables = [...this.#tables.keys()].filter((key) => key.startsWith(prefix));
    const views = [...this.#views.keys()].filter((key) => key.startsWith(prefix));
    const materializedViews = [...this.#materializedViews.keys()].filter((key) => key.startsWith(prefix));
    const functions = [...this.#functions.keys()].filter((key) => key.startsWith(prefix));
    if ((tables.length > 0 || views.length > 0 || materializedViews.length > 0 || functions.length > 0) && !cascade) {
      throw new Error(`Schema ${schema} is not empty`);
    }
    for (const key of tables) this.#tables.delete(key);
    for (const key of views) this.#views.delete(key);
    for (const key of materializedViews) this.#materializedViews.delete(key);
    for (const key of [...this.#materializedViewRefreshTimes.keys()]) {
      if (key.startsWith(prefix)) this.#materializedViewRefreshTimes.delete(key);
    }
    for (const key of functions) this.#functions.delete(key);
    this.#roles.dropPrivilegeObject({ kind: 'SCHEMA', schema: schemaKey });
    this.#schemaDefinitions.delete(schemaKey);
    this.#schemas.delete(schemaKey);
    return true;
  }

  async getSplits(table: TableHandle): Promise<readonly ConnectorSplit[]> {
    const entry = this.#tables.get(`${normalizeName(table.schema)}.${normalizeName(table.name)}`);
    if (entry === undefined) throw new Error(`Table ${table.schema}.${table.name} does not exist`);
    const splitCount = Math.ceil(entry.rows.length / this.splitSize);
    return Array.from({ length: splitCount }, (_, index) => ({ id: String(index), connectorData: index }));
  }

  async *readSplit(
    table: TableHandle,
    split: ConnectorSplit,
    columns: readonly Column[],
    signal: AbortSignal,
  ): AsyncIterable<Row> {
    const entry = this.#tables.get(`${normalizeName(table.schema)}.${normalizeName(table.name)}`);
    if (entry === undefined) throw new Error(`Table ${table.schema}.${table.name} does not exist`);
    const splitIndex = Number(split.connectorData);
    if (!Number.isSafeInteger(splitIndex) || splitIndex < 0) throw new Error(`Invalid split ${split.id}`);
    const start = splitIndex * this.splitSize;
    const end = Math.min(entry.rows.length, start + this.splitSize);
    for (let index = start; index < end; index++) {
      if (signal.aborted) return;
      const source = entry.rows[index];
      if (source === undefined) continue;
      const row: Record<string, TrinoValue> = {};
      for (const { name } of columns) {
        const value = source[name] ?? null;
        if (name === '__proto__') {
          Object.defineProperty(row, name, { value, enumerable: true, writable: true, configurable: true });
        } else {
          row[name] = value;
        }
      }
      yield row;
    }
  }

  private isPrivilegeAdmin(user: string): boolean {
    return this.#privilegeAdmins.has(normalizeName(user));
  }

  private hasPrivilege(
    object: PrivilegeObject,
    privilege: ObjectPrivilege,
    session: ConnectorSession,
    grantOption = false,
  ): boolean {
    const principals = this.activePrincipals(session);
    return this.#roles.listPrivilegeGrants().some((grant) =>
      this.grantMatchesObject(grant, object)
      && grant.privilege === privilege
      && (!grantOption || grant.grantOption)
      && principals.some((principal) => samePrincipal(principal, grant.grantee)));
  }

  private hasDeniedPrivilege(
    object: PrivilegeObject,
    privilege: ObjectPrivilege,
    session: ConnectorSession,
  ): boolean {
    const principals = this.activePrincipals(session);
    return this.#roles.listPrivilegeDenials().some((denial) =>
      this.grantMatchesObject(denial, object)
      && denial.privilege === privilege
      && principals.some((principal) => samePrincipal(principal, denial.grantee)));
  }

  private grantMatchesObject(grant: Pick<StoredPrivilegeGrant, 'object'>, object: PrivilegeObject): boolean {
    if (normalizeName(grant.object.schema) !== normalizeName(object.schema)) return false;
    if (object.kind === 'SCHEMA') return grant.object.kind === 'SCHEMA';
    return grant.object.kind === 'SCHEMA'
      || (grant.object.kind === 'TABLE' && normalizeName(grant.object.table) === normalizeName(object.table));
  }

  private activePrincipals(session: ConnectorSession): readonly SecurityPrincipal[] {
    const principals: SecurityPrincipal[] = [
      { kind: 'USER', name: session.user },
      { kind: 'ROLE', name: 'public' },
    ];
    const scope = normalizeName(session.catalog);
    const selection = session.selectedRoles?.[scope];
    if (selection === undefined) return principals;
    const selected = /^ROLE\{(.*)\}$/i.exec(selection)?.[1] ?? selection;
    const pending: string[] = [];
    const availableRoles = this.grantedRolesToUser(session.user);
    if (normalizeName(selected) === 'all') {
      pending.push(...availableRoles);
    } else if (normalizeName(selected) !== 'none' && availableRoles.has(normalizeName(selected))) {
      pending.push(selected);
    }
    const visited = new Set<string>();
    const grants = this.#roles.listRoleGrants();
    while (pending.length > 0) {
      const role = normalizeName(pending.pop()!);
      if (visited.has(role)) continue;
      visited.add(role);
      principals.push({ kind: 'ROLE', name: role });
      for (const grant of grants) {
        if (grant.grantee.kind === 'ROLE' && normalizeName(grant.grantee.name) === role) pending.push(grant.role);
      }
    }
    return principals;
  }

  private grantedRolesToUser(user: string): ReadonlySet<string> {
    const grants = this.#roles.listRoleGrants();
    const pending: SecurityPrincipal[] = [{ kind: 'USER', name: user }];
    const roles = new Set<string>();
    const visited = new Set<string>();
    while (pending.length > 0) {
      const principal = pending.pop()!;
      const principalKey = `${principal.kind}:${normalizeName(principal.name)}`;
      if (visited.has(principalKey)) continue;
      visited.add(principalKey);
      for (const grant of grants) {
        if (!samePrincipal(grant.grantee, principal)) continue;
        const role = normalizeName(grant.role);
        if (roles.has(role)) continue;
        roles.add(role);
        pending.push({ kind: 'ROLE', name: role });
      }
    }
    return roles;
  }

  private ensureWritable(): void {
    if (this.#readOnly) throw new Error('Cannot write in a read-only transaction');
  }

  private normalizeSchemaOwner(owner: SecurityPrincipal): SecurityPrincipal {
    const normalized = { ...owner, name: normalizeName(owner.name) };
    if (normalized.kind === 'ROLE' && normalized.name !== 'public'
      && !this.#roles.listRoles().some((role) => normalizeName(role) === normalized.name)) {
      throw new Error(`Role ${owner.name} does not exist`);
    }
    return normalized;
  }

  private assertUnchanged(transaction: MemoryTransaction, transactionId: string): void {
    const sameSchemas = this.#schemas.size === transaction.schemas.size
      && [...this.#schemas].every((schema) => transaction.schemas.has(schema));
    const sameSchemaDefinitions = this.#schemaDefinitions.size === transaction.schemaDefinitions.size
      && [...this.#schemaDefinitions].every(([schema, definition]) => transaction.schemaDefinitions.get(schema) === definition);
    const sameTables = this.#tables.size === transaction.tables.size
      && [...this.#tables].every(([key, table]) => transaction.tables.get(key) === table);
    const sameViews = this.#views.size === transaction.views.size
      && [...this.#views].every(([key, view]) => transaction.views.get(key) === view);
    const sameMaterializedViews = this.#materializedViews.size === transaction.materializedViews.size
      && [...this.#materializedViews].every(([key, view]) => transaction.materializedViews.get(key) === view);
    const sameMaterializedViewRefreshTimes = this.#materializedViewRefreshTimes.size === transaction.materializedViewRefreshTimes.size
      && [...this.#materializedViewRefreshTimes].every(([key, refreshedAt]) =>
        transaction.materializedViewRefreshTimes.get(key) === refreshedAt);
    const sameRoles = this.#roles.hasSameSnapshot(transaction.roles);
    const sameFunctions = this.#functions.size === transaction.functions.size
      && [...this.#functions].every(([key, functions]) => transaction.functions.get(key) === functions);
    if (!sameSchemas || !sameSchemaDefinitions || !sameTables || !sameViews || !sameMaterializedViews
      || !sameMaterializedViewRefreshTimes || !sameRoles || !sameFunctions) {
      throw new Error(`Transaction ${transactionId} conflicts with changes committed by another query`);
    }
  }
}

function functionSignature(types: readonly TrinoType[]): string {
  return types.map(normalizeName).join(',');
}

function renameFunctionSchema(sql: string, oldSchema: string, newSchema: string): string {
  const tokens = tokenize(sql);
  const functionIndex = tokens.findIndex((token, index) => token.kind === 'identifier'
    && normalizeName(token.value) === 'function'
    && ['create', 'replace'].includes(normalizeName(tokens[index - 1]?.value ?? '')));
  if (functionIndex < 0) return sql;

  const nameTokenIndexes: number[] = [];
  let index = functionIndex + 1;
  while (tokens[index]?.kind === 'identifier' || tokens[index]?.kind === 'quotedIdentifier') {
    nameTokenIndexes.push(index);
    if (tokens[index + 1]?.kind !== 'symbol' || tokens[index + 1]?.value !== '.') break;
    index += 2;
  }
  if (nameTokenIndexes.length < 2) return sql;

  const schemaToken = tokens[nameTokenIndexes.at(-2)!]!;
  if (normalizeName(schemaToken.value) !== normalizeName(oldSchema)) return sql;
  const quotedSchema = `"${newSchema.replaceAll('"', '""')}"`;
  const rawEnd = rawIdentifierEnd(sql, schemaToken.position);
  return sql.slice(0, schemaToken.position) + quotedSchema + sql.slice(rawEnd);
}

function rawIdentifierEnd(sql: string, start: number): number {
  if (sql[start] !== '"') {
    let end = start;
    while (end < sql.length && /[\p{L}\p{N}_$]/u.test(sql[end] ?? '')) end++;
    return end;
  }
  let end = start + 1;
  while (end < sql.length) {
    if (sql[end] === '"') {
      if (sql[end + 1] === '"') {
        end += 2;
        continue;
      }
      return end + 1;
    }
    end++;
  }
  return end;
}

function memoryColumnStatistics(table: TableHandle, rows: readonly Row[]): NonNullable<TableStatistics['columnStatistics']> {
  const rowCount = rows.length;
  return Object.fromEntries(table.columns.map((column) => {
    const values = rows.map((row) => row[column.name] ?? null);
    const nonNullValues = values.filter((value): value is TrinoValue => value !== null);
    const distinctValuesCount = new Set(nonNullValues.map(memoryStatisticKey)).size;
    const textValues = column.type.startsWith('varchar')
      ? nonNullValues.map(memoryStatisticText).filter((value): value is string => value !== undefined)
      : undefined;
    const bounds = memoryColumnBounds(nonNullValues, column.type);
    return [column.name, {
      distinctValuesCount,
      ...(rowCount === 0 ? {} : { nullsFraction: (rowCount - nonNullValues.length) / rowCount }),
      ...(textValues === undefined ? {} : {
        dataSizeBytes: textValues.reduce((total, value) => total + memoryTextEncoder.encode(value).length, 0),
      }),
      ...(bounds === undefined ? {} : bounds),
    }];
  }));
}

function memoryStatisticKey(value: TrinoValue): string {
  if (isDecimalValue(value)) return `decimal:${decimalCanonicalString(value)}`;
  if (isNumberValue(value)) return `number:${numberCanonicalString(value)}`;
  if (isTemporalValue(value)) return `temporal:${value.type}:${value.timeZone ?? ''}:${value.value}`;
  if (isCharValue(value)) return `char:${value.value}`;
  return `${typeof value}:${JSON.stringify(value, (_key, nested) =>
    typeof nested === 'bigint' ? nested.toString() : nested) ?? String(value)}`;
}

function memoryStatisticText(value: TrinoValue): string | undefined {
  if (typeof value === 'string') return value;
  if (isCharValue(value)) return value.value;
  return undefined;
}

function memoryColumnBounds(
  values: readonly TrinoValue[],
  type: TrinoType,
): { readonly lowValue: string; readonly highValue: string } | undefined {
  if (values.length === 0) return undefined;
  if (isIntegerType(type)) {
    const integers = values.map((value) => typeof value === 'bigint'
      ? value
      : typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : undefined);
    if (integers.some((value) => value === undefined)) return undefined;
    let low = integers[0]!;
    let high = low;
    for (const value of integers.slice(1)) {
      if (value! < low) low = value!;
      if (value! > high) high = value!;
    }
    return { lowValue: low.toString(), highValue: high.toString() };
  }
  if (type === 'real' || type === 'double') {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) return undefined;
    const numbers = values as readonly number[];
    let low = numbers[0]!;
    let high = low;
    for (const value of numbers.slice(1)) {
      if (value < low) low = value;
      if (value > high) high = value;
    }
    return { lowValue: String(low), highValue: String(high) };
  }
  if (decimalTypeParameters(type) !== undefined) {
    if (values.some((value) => !isDecimalValue(value))) return undefined;
    const decimals = values as readonly Extract<TrinoValue, { readonly kind: 'decimal' }>[];
    let low = decimals[0]!;
    let high = low;
    for (const value of decimals.slice(1)) {
      if (decimalCompare(value, low) < 0) low = value;
      if (decimalCompare(value, high) > 0) high = value;
    }
    return { lowValue: decimalToString(low), highValue: decimalToString(high) };
  }
  if (type === 'number') {
    if (values.some((value) => !isNumberValue(value) || 'special' in value)) return undefined;
    const numbers = values as readonly Extract<TrinoValue, { readonly kind: 'number'; readonly unscaled: bigint }>[];
    let low = numbers[0]!;
    let high = low;
    for (const value of numbers.slice(1)) {
      if (numberCompare(value, low) < 0) low = value;
      if (numberCompare(value, high) > 0) high = value;
    }
    return { lowValue: numberCanonicalString(low), highValue: numberCanonicalString(high) };
  }
  if (type === 'date') {
    if (values.some((value) => !isTemporalValue(value) || value.type !== 'date')) return undefined;
    const dates = values as readonly Extract<TrinoValue, { readonly kind: 'temporal' }>[];
    let low = dates[0]!.value;
    let high = low;
    for (const value of dates.slice(1)) {
      if (value.value < low) low = value.value;
      if (value.value > high) high = value.value;
    }
    return { lowValue: low, highValue: high };
  }
  return undefined;
}

function remapRows(
  rows: readonly Row[],
  columns: readonly Column[],
  sourceNames: ReadonlyMap<string, string> = new Map(),
  insertedValues: ReadonlyMap<string, TrinoValue> = new Map(),
): Row[] {
  return rows.map((source) => {
    const row: Record<string, TrinoValue> = {};
    for (const column of columns) {
      const key = normalizeName(column.name);
      if (insertedValues.has(key)) row[column.name] = insertedValues.get(key) ?? null;
      else row[column.name] = source[sourceNames.get(key) ?? column.name] ?? null;
    }
    return row;
  });
}

function inferColumns(rows: readonly Row[]): readonly Column[] {
  const names = new Set<string>();
  for (const row of rows) {
    for (const name of Object.keys(row)) names.add(normalizeName(name));
  }
  return [...names].sort().map((name) => {
    const values = rows.map((row) => {
      const key = Object.keys(row).find((candidate) => normalizeName(candidate) === name);
      return key === undefined ? null : row[key] ?? null;
    });
    const nonNull = values.filter((value): value is TrinoValue => value !== null);
    const types = [...new Set(nonNull.map(inferType))];
    const type: TrinoType = types.length === 0
      ? 'unknown'
      : inferCommonType(types);
    return { name, type, nullable: values.some((value) => value === null) };
  });
}

function inferCommonType(types: readonly TrinoType[]): TrinoType {
  if (types.every((type) => type === types[0])) return types[0] ?? 'unknown';
  const temporal = commonTemporalType(types);
  if (temporal !== undefined) return temporal;
  const interval = commonIntervalType(types);
  if (interval !== undefined) return interval;
  if (types.every((type) => isIntegerType(type) || type === 'real' || type === 'double')) {
    if (types.includes('double')) return 'double';
    if (types.includes('real')) return 'real';
    return commonIntegerType(types)!;
  }
  if (types.includes('number')
    && types.every((type) => type === 'number' || isIntegerType(type) || decimalTypeParameters(type) !== undefined)) return 'number';
  if (types.every((type) => isIntegerType(type) || type === 'real' || type === 'double'
    || decimalTypeParameters(type) !== undefined)) {
    if (types.some((type) => type === 'double')) return 'double';
    if (types.some((type) => type === 'real')) return 'real';
    const decimalTypes = types.map((type) => decimalTypeParameters(type)
      ?? { precision: integerDecimalPrecision(type)!, scale: 0 });
    let common = decimalTypes[0]!;
    for (const next of decimalTypes.slice(1)) {
      const merged = decimalTypeParameters(decimalCommonType(common, next));
      if (merged !== undefined) common = merged;
    }
    if (types.every(isIntegerType)) {
      return commonIntegerType(types)!;
    }
    return `decimal(${common.precision},${common.scale})`;
  }
  return 'unknown';
}

function coerceMemoryValue(value: TrinoValue, type: TrinoType): TrinoValue {
  if (value === null || type === 'unknown') return value;
  if (isCharacterType(type) || parseComplexType(type) !== undefined) return coerceNestedValue(value, type, true);
  if (isIntervalType(type)) {
    if (typeof value === 'string' || isIntervalValue(value)) return castInterval(value, type);
    throw new Error(`Memory table value cannot be coerced to ${type}`);
  }
  if (isTemporalType(type)) {
    if (typeof value === 'string' || isTemporalValue(value)) return temporalValue(value, type);
    throw new Error(`Memory table value cannot be coerced to ${type}`);
  }
  if (type === 'number') {
    if (isNumberValue(value)) return value;
    if (isDecimalValue(value)) return numberFromString(decimalToString(value));
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return numberFromString(String(value));
    throw new Error(`Memory table value cannot be coerced to ${type}`);
  }
  if (isIntegerType(type)) {
    let integer: bigint;
    if (typeof value === 'bigint') integer = value;
    else if (typeof value === 'number' && Number.isSafeInteger(value)) integer = BigInt(value);
    else throw new Error(`Memory table value cannot be coerced to ${type}`);
    return checkedInteger(integer, type);
  }
  if (type === 'real' || type === 'double') {
    let numeric: number;
    if (typeof value === 'number') numeric = value;
    else if (typeof value === 'bigint') numeric = Number(value);
    else if (isDecimalValue(value)) numeric = Number(decimalToString(value));
    else if (isNumberValue(value)) numeric = numberToDouble(value);
    else throw new Error(`Memory table value cannot be coerced to ${type}`);
    return type === 'real' ? Math.fround(numeric) : numeric;
  }
  if (type === 'boolean' && typeof value !== 'boolean') throw new Error(`Memory table value cannot be coerced to ${type}`);
  if (type === 'uuid') {
    if (typeof value !== 'string') throw new Error('Memory table value cannot be coerced to uuid');
    return normalizeUuid(value);
  }
  if (type === 'varbinary') {
    if (!(value instanceof Uint8Array)) throw new Error('Memory table value cannot be coerced to varbinary');
    return new Uint8Array(value);
  }
  const decimal = decimalTypeParameters(type);
  if (decimal === undefined) return value;
  if (isDecimalValue(value)) return decimalRescale(value, decimal.precision, decimal.scale, 'exact');
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return decimalFromString(String(value), decimal.precision, decimal.scale, true);
  }
  throw new Error(`Memory table value cannot be coerced to ${type}`);
}

async function normalizeRows(
  columns: readonly Column[],
  rows: AsyncIterable<Row>,
  signal?: AbortSignal,
): Promise<Row[]> {
  const pending: Row[] = [];
  for await (const source of rows) {
    if (signal?.aborted) throw new Error('Query was canceled');
    const normalized: Record<string, TrinoValue> = {};
    for (const column of columns) {
      const sourceName = Object.keys(source).find((candidate) => normalizeName(candidate) === normalizeName(column.name));
      const value = sourceName === undefined ? null : source[sourceName] ?? null;
      if (value === null && !column.nullable) throw new Error(`Column ${column.name} cannot be null`);
      normalized[column.name] = coerceMemoryValue(value, column.type);
    }
    pending.push(normalized);
  }
  if (signal?.aborted) throw new Error('Query was canceled');
  return pending;
}
