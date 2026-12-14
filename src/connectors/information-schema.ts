import type { Column, ConnectorSession, ConnectorSplit, Row, TableHandle, TrinoValue } from '../types.js';
import type { SecurityPrincipal, StoredPrivilegeGrant } from './connector.js';
import type { Connector, MaterializedViewDefinition, ViewDefinition } from './connector.js';

export const INFORMATION_SCHEMA_SCHEMA = 'information_schema';

const VIRTUAL_TABLES = {
  columns: [
    column('table_catalog', 'varchar', false),
    column('table_schema', 'varchar', false),
    column('table_name', 'varchar', false),
    column('column_name', 'varchar', false),
    column('ordinal_position', 'bigint', false),
    column('column_default', 'varchar'),
    column('is_nullable', 'varchar'),
    column('data_type', 'varchar'),
    column('comment', 'varchar', true, true),
    column('extra_info', 'varchar', true, true),
    column('column_comment', 'varchar', true, true),
  ],
  tables: [
    column('table_catalog', 'varchar', false),
    column('table_schema', 'varchar', false),
    column('table_name', 'varchar', false),
    column('table_type', 'varchar', false),
    column('table_comment', 'varchar', true, true),
  ],
  views: [
    column('table_catalog', 'varchar', false),
    column('table_schema', 'varchar', false),
    column('table_name', 'varchar', false),
    column('view_definition', 'varchar'),
  ],
  schemata: [
    column('catalog_name', 'varchar', false),
    column('schema_name', 'varchar', false),
  ],
  table_privileges: [
    column('grantor', 'varchar'),
    column('grantor_type', 'varchar'),
    column('grantee', 'varchar'),
    column('grantee_type', 'varchar'),
    column('table_catalog', 'varchar'),
    column('table_schema', 'varchar'),
    column('table_name', 'varchar'),
    column('privilege_type', 'varchar'),
    column('is_grantable', 'varchar'),
    column('with_hierarchy', 'varchar'),
  ],
  roles: [column('role_name', 'varchar')],
  applicable_roles: [
    column('grantee', 'varchar'),
    column('grantee_type', 'varchar'),
    column('role_name', 'varchar'),
    column('is_grantable', 'varchar'),
  ],
  enabled_roles: [column('role_name', 'varchar')],
} satisfies Record<string, readonly Column[]>;

type VirtualTableName = keyof typeof VIRTUAL_TABLES;

interface BaseTable {
  readonly schema: string;
  readonly name: string;
  readonly handle: TableHandle | undefined;
}

interface BaseView {
  readonly schema: string;
  readonly name: string;
  readonly definition: ViewDefinition;
}

interface BaseMaterializedView {
  readonly schema: string;
  readonly name: string;
  readonly definition: MaterializedViewDefinition;
}

/** Read-only virtual metadata tables exposed in every catalog. */
export class InformationSchemaConnector implements Connector {
  constructor(
    private readonly catalogName: string,
    private readonly base: Connector,
    private readonly systemRoles: () => readonly string[] = () => [],
  ) {}

  async listSchemas(): Promise<readonly string[]> {
    const schemas = (await this.base.listSchemas())
      .filter((schema) => normalize(schema) !== INFORMATION_SCHEMA_SCHEMA);
    schemas.push(INFORMATION_SCHEMA_SCHEMA);
    return [...new Set(schemas)].sort((left, right) => left.localeCompare(right));
  }

  async listTables(schema: string): Promise<readonly string[]> {
    if (normalize(schema) !== INFORMATION_SCHEMA_SCHEMA) return [];
    return Object.keys(VIRTUAL_TABLES).sort();
  }

  async getTable(schema: string, table: string): Promise<TableHandle | undefined> {
    if (normalize(schema) !== INFORMATION_SCHEMA_SCHEMA) return undefined;
    const name = normalize(table) as VirtualTableName;
    const columns = VIRTUAL_TABLES[name];
    if (columns === undefined) return undefined;
    return { schema: INFORMATION_SCHEMA_SCHEMA, name, columns };
  }

  async getSplits(table: TableHandle): Promise<readonly ConnectorSplit[]> {
    if (!isVirtualTable(table)) throw new Error(`Table ${table.schema}.${table.name} is not an information schema table`);
    return [{ id: 'information-schema' }];
  }

  async *readSplit(
    table: TableHandle,
    split: ConnectorSplit,
    columns: readonly Column[],
    signal: AbortSignal,
    session?: ConnectorSession,
  ): AsyncIterable<Row> {
    if (!isVirtualTable(table)) throw new Error(`Table ${table.schema}.${table.name} is not an information schema table`);
    if (split.id !== 'information-schema') throw new Error(`Invalid information schema split ${split.id}`);

    for (const source of await this.rowsFor(table.name, session)) {
      if (signal.aborted) return;
      const row: Record<string, TrinoValue> = {};
      for (const column of columns) row[column.name] = valueForColumn(source, column.name);
      yield row;
    }
  }

  private async rowsFor(table: VirtualTableName, session?: ConnectorSession): Promise<readonly Row[]> {
    switch (table) {
      case 'schemata':
        return (await this.listSchemas()).map((schema) => ({
          catalog_name: this.catalogName,
          schema_name: schema,
        }));
      case 'tables':
        return this.tableRows();
      case 'columns':
        return this.columnRows();
      case 'views':
        return this.viewRows();
      case 'roles':
        return [...new Set([...this.systemRoles(), ...(await this.base.listRoles?.() ?? [])])]
          .map((role) => ({ role_name: role }));
      case 'table_privileges':
        return this.tablePrivilegeRows(session);
      case 'applicable_roles':
      case 'enabled_roles':
        return [];
    }
  }

  private async tablePrivilegeRows(session?: ConnectorSession): Promise<readonly Row[]> {
    const grants = await this.base.listPrivilegeGrants?.() ?? [];
    const principals = session === undefined ? undefined : await this.privilegePrincipals(session);
    const relations = new Map<string, readonly string[]>();
    for (const schema of await this.base.listSchemas()) {
      if (normalize(schema) === INFORMATION_SCHEMA_SCHEMA) continue;
      const names = new Set<string>(await this.base.listTables(schema));
      for (const view of await this.base.listViews?.(schema) ?? []) names.add(view);
      for (const view of await this.base.listMaterializedViews?.(schema) ?? []) names.add(view);
      relations.set(normalize(schema), [...names]);
    }
    const rows: Row[] = [];
    for (const grant of grants) {
      if (principals !== undefined && !principals.some((principal) => samePrincipal(principal, grant.grantee))) continue;
      const tableNames = grant.object.kind === 'TABLE'
        ? [grant.object.table]
        : relations.get(normalize(grant.object.schema)) ?? [];
      for (const table of tableNames) {
        rows.push({
          grantor: grant.grantor.name,
          grantor_type: grant.grantor.kind,
          grantee: grant.grantee.name,
          grantee_type: grant.grantee.kind,
          table_catalog: this.catalogName,
          table_schema: grant.object.schema,
          table_name: table,
          privilege_type: grant.privilege,
          is_grantable: grant.grantOption ? 'YES' : 'NO',
          with_hierarchy: 'NO',
        });
      }
    }
    return rows;
  }

  private async privilegePrincipals(session: ConnectorSession): Promise<readonly SecurityPrincipal[]> {
    const principals: SecurityPrincipal[] = [
      { kind: 'USER', name: session.user },
      { kind: 'ROLE', name: 'public' },
    ];
    const selected = session.selectedRoles?.[normalize(session.catalog)];
    if (selected === undefined) return principals;
    const roleSelection = /^ROLE\{(.*)\}$/i.exec(selected)?.[1] ?? selected;
    if (normalize(roleSelection) === 'none') return principals;
    const grants = await this.base.listRoleGrants?.() ?? [];
    const availableRoles = new Set<string>();
    const userPending: SecurityPrincipal[] = [{ kind: 'USER', name: session.user }];
    const visitedPrincipals = new Set<string>();
    while (userPending.length > 0) {
      const principal = userPending.pop()!;
      const key = `${principal.kind}:${normalize(principal.name)}`;
      if (visitedPrincipals.has(key)) continue;
      visitedPrincipals.add(key);
      for (const grant of grants) {
        if (!samePrincipal(grant.grantee, principal)) continue;
        availableRoles.add(normalize(grant.role));
        userPending.push({ kind: 'ROLE', name: grant.role });
      }
    }
    const roots = normalize(roleSelection) === 'all'
      ? [...availableRoles]
      : availableRoles.has(normalize(roleSelection)) ? [normalize(roleSelection)] : [];
    const enabled = new Set<string>();
    const rolePending = [...roots];
    while (rolePending.length > 0) {
      const role = normalize(rolePending.pop()!);
      if (enabled.has(role)) continue;
      enabled.add(role);
      principals.push({ kind: 'ROLE', name: role });
      for (const grant of grants) {
        if (grant.grantee.kind === 'ROLE' && normalize(grant.grantee.name) === role) rolePending.push(grant.role);
      }
    }
    return principals;
  }

  private async tableRows(): Promise<readonly Row[]> {
    const rows: Row[] = [];
    for await (const table of this.baseTables()) {
      rows.push({
        table_catalog: this.catalogName,
        table_schema: table.schema,
        table_name: table.name,
        table_type: 'BASE TABLE',
        table_comment: table.handle?.comment ?? null,
      });
    }
    for await (const view of this.baseViews()) {
      rows.push({
        table_catalog: this.catalogName,
        table_schema: view.schema,
        table_name: view.name,
        table_type: 'VIEW',
        table_comment: view.definition.comment ?? null,
      });
    }
    for await (const view of this.baseMaterializedViews()) {
      rows.push({
        table_catalog: this.catalogName,
        table_schema: view.schema,
        table_name: view.name,
        table_type: 'MATERIALIZED VIEW',
        table_comment: view.definition.comment ?? null,
      });
    }
    for (const table of Object.keys(VIRTUAL_TABLES)) {
      rows.push({
        table_catalog: this.catalogName,
        table_schema: INFORMATION_SCHEMA_SCHEMA,
        table_name: table,
        table_type: 'BASE TABLE',
        table_comment: null,
      });
    }
    return rows;
  }

  private async columnRows(): Promise<readonly Row[]> {
    const rows: Row[] = [];
    for await (const table of this.baseTables()) {
      if (table.handle === undefined) continue;
      rows.push(...columnRows(this.catalogName, table.schema, table.name, table.handle.columns));
    }
    for await (const view of this.baseViews()) {
      rows.push(...columnRows(this.catalogName, view.schema, view.name, view.definition.columns));
    }
    for await (const view of this.baseMaterializedViews()) {
      rows.push(...columnRows(this.catalogName, view.schema, view.name, view.definition.columns));
    }
    for (const [name, columns] of Object.entries(VIRTUAL_TABLES)) {
      rows.push(...columnRows(this.catalogName, INFORMATION_SCHEMA_SCHEMA, name, columns));
    }
    return rows;
  }

  private async viewRows(): Promise<readonly Row[]> {
    const rows: Row[] = [];
    for await (const view of this.baseViews()) {
      rows.push({
        table_catalog: this.catalogName,
        table_schema: view.schema,
        table_name: view.name,
        view_definition: view.definition.queryText,
      });
    }
    return rows;
  }

  private async *baseTables(): AsyncIterable<BaseTable> {
    const schemas = (await this.base.listSchemas())
      .filter((schema) => normalize(schema) !== INFORMATION_SCHEMA_SCHEMA);
    for (const schema of schemas) {
      for (const name of await this.base.listTables(schema)) {
        yield { schema, name, handle: await this.base.getTable(schema, name) };
      }
    }
  }

  private async *baseViews(): AsyncIterable<BaseView> {
    if (this.base.listViews === undefined || this.base.getView === undefined) return;
    const schemas = (await this.base.listSchemas())
      .filter((schema) => normalize(schema) !== INFORMATION_SCHEMA_SCHEMA);
    for (const schema of schemas) {
      for (const name of await this.base.listViews(schema)) {
        const definition = await this.base.getView(schema, name);
        if (definition !== undefined) yield { schema, name, definition };
      }
    }
  }

  private async *baseMaterializedViews(): AsyncIterable<BaseMaterializedView> {
    if (this.base.listMaterializedViews === undefined || this.base.getMaterializedView === undefined) return;
    const schemas = (await this.base.listSchemas())
      .filter((schema) => normalize(schema) !== INFORMATION_SCHEMA_SCHEMA);
    for (const schema of schemas) {
      for (const name of await this.base.listMaterializedViews(schema)) {
        const definition = await this.base.getMaterializedView(schema, name);
        if (definition !== undefined) yield { schema, name, definition };
      }
    }
  }
}

function column(name: string, type: Column['type'], nullable = true, hidden = false): Column {
  return { name, type, nullable, ...(hidden ? { hidden: true } : {}) };
}

function columnRows(catalog: string, schema: string, table: string, columns: readonly Column[]): Row[] {
  return columns.map((metadata, index) => ({
    table_catalog: catalog,
    table_schema: schema,
    table_name: table,
    column_name: metadata.name,
    ordinal_position: BigInt(index + 1),
    column_default: null,
    is_nullable: metadata.nullable ? 'YES' : 'NO',
    data_type: metadata.type,
    comment: metadata.comment ?? null,
    extra_info: metadata.hidden ? 'HIDDEN' : null,
    column_comment: metadata.comment ?? null,
  }));
}

function valueForColumn(row: Row, name: string): TrinoValue {
  const key = Object.keys(row).find((candidate) => normalize(candidate) === normalize(name));
  return key === undefined ? null : row[key] ?? null;
}

function isVirtualTable(table: TableHandle): table is TableHandle & { readonly name: VirtualTableName } {
  return normalize(table.schema) === INFORMATION_SCHEMA_SCHEMA
    && normalize(table.name) in VIRTUAL_TABLES;
}

function samePrincipal(left: SecurityPrincipal, right: SecurityPrincipal): boolean {
  return left.kind === right.kind && normalize(left.name) === normalize(right.name);
}

function normalize(name: string): string {
  return name.toLocaleLowerCase('en-US');
}
