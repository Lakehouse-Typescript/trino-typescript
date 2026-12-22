import { normalizeName, type CatalogManager } from '../connectors/connector.js';
import { builtinSchemaFunctions, globalFunctions, type FunctionCatalogRow } from '../sql/builtin-function-catalog.js';
import { parseSqlPath } from '../sql/parser.js';
import type { QueryColumn, SessionContext, TrinoType } from '../types.js';

const columnNames = ['Function', 'Return Type', 'Argument Types', 'Function Type', 'Deterministic', 'Description'];

export async function listFunctionCatalog(
  catalogs: CatalogManager,
  session: SessionContext,
  schema?: readonly string[],
): Promise<readonly FunctionCatalogRow[]> {
  const listSchema = async (catalog: string, schemaName: string): Promise<readonly FunctionCatalogRow[]> => {
    if (normalizeName(catalog) === 'system') {
      return normalizeName(schemaName) === 'builtin' ? builtinSchemaFunctions : [];
    }
    const catalogName = catalogs.listCatalogs().find((name) => normalizeName(name) === normalizeName(catalog));
    if (catalogName === undefined) return [];
    const connector = catalogs.get(catalogName, session.transactionId);
    const functions = await connector.listFunctions?.(schemaName) ?? [];
    return functions.map(({ definition }): FunctionCatalogRow => [
      definition.name,
      definition.returnType,
      definition.parameters.map((parameter) => parameter.type).join(', '),
      'scalar',
      definition.deterministic ?? true,
      definition.comment ?? '',
    ]);
  };

  if (schema !== undefined) return listSchema(schema[0]!, schema[1]!);
  const rows: FunctionCatalogRow[] = [...globalFunctions];
  if (session.path !== undefined && session.path.trim().length > 0) {
    for (const element of parseSqlPath(session.path)) {
      const catalog = element.catalog ?? session.catalog;
      if (catalog !== undefined) rows.push(...await listSchema(catalog, element.schema));
    }
  }
  return rows;
}

export function functionCatalogColumns(rows: readonly FunctionCatalogRow[]): readonly QueryColumn[] {
  return columnNames.map((name, index) => {
    if (index === 4) return { name, type: 'boolean' };
    if (rows.length === 0) return { name, type: 'varchar' };
    const length = rows.reduce((max, row) => Math.max(max, [...String(row[index])].length), 0);
    return { name, type: `varchar(${length})` as TrinoType };
  });
}

export function compareFunctionCatalogRows(left: FunctionCatalogRow, right: FunctionCatalogRow): number {
  const keys = [0, 1, 2, 3] as const;
  for (const key of keys) {
    const a = key === 0 ? left[key].toLowerCase() : left[key];
    const b = key === 0 ? right[key].toLowerCase() : right[key];
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}
