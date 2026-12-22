const ddlReservedWords = new Set([
  'alter', 'and', 'as', 'auto', 'between', 'by', 'case', 'cast', 'constraint', 'create', 'cross', 'cube',
  'current_catalog', 'current_date', 'current_path', 'current_role', 'current_schema', 'current_time',
  'current_timestamp', 'current_user', 'deallocate', 'delete', 'describe', 'distinct', 'drop', 'else', 'end',
  'escape', 'except', 'exists', 'extract', 'false', 'for', 'from', 'full', 'group', 'grouping', 'having', 'in',
  'inner', 'insert', 'intersect', 'into', 'is', 'join', 'json_array', 'json_exists', 'json_object', 'json_query',
  'json_serialize', 'json_table', 'json_value', 'left', 'like', 'listagg', 'localtime', 'localtimestamp',
  'natural', 'normalize', 'not', 'null', 'on', 'or', 'order', 'outer', 'overlaps', 'prepare', 'recursive',
  'right', 'rollup', 'select', 'skip', 'table', 'then', 'trim', 'true', 'uescape', 'union', 'unnest', 'using',
  'values', 'when', 'where', 'with',
]);

export function formatSqlIdentifier(identifier: string): string {
  const normalized = identifier.toLocaleLowerCase('en-US');
  if (identifier === normalized
    && /^[a-z][a-z0-9_]*$/.test(identifier)
    && !ddlReservedWords.has(normalized)) return identifier;
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function formatTypeFieldName(identifier: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier) && !ddlReservedWords.has(identifier.toLowerCase())) return identifier;
  return '"' + identifier.replace(/"/g, '""') + '"';
}
