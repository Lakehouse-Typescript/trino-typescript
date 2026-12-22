import type { ArrayValue, BingTileValue, KdbTreeValue, ColorValue, VariantValue, CharValue, DecimalValue, GeometryValue, IntegerTrinoType, IntervalValue, JsonValue, MapValue, NumberValue, RowValue, TemporalValue, TrinoType } from '../types.js';

export type SqlLiteral = string | number | bigint | boolean | Uint8Array | DecimalValue | NumberValue
  | TemporalValue | CharValue | IntervalValue | GeometryValue | BingTileValue | KdbTreeValue | ColorValue | VariantValue | ArrayValue | MapValue | RowValue | JsonValue | null;

export interface ListaggOptions {
  readonly separator: string;
  readonly overflowError: boolean;
  readonly filler: string;
  readonly withCount: boolean;
}

export type JsonFunctionAction =
  | 'ERROR'
  | 'NULL'
  | 'TRUE'
  | 'FALSE'
  | 'UNKNOWN'
  | 'EMPTY ARRAY'
  | 'EMPTY OBJECT'
  | 'DEFAULT';

export interface JsonFunctionBehavior {
  readonly action: JsonFunctionAction;
  readonly argumentIndex?: number;
}

export interface JsonFunctionPassingArgument {
  readonly name: string;
  readonly argumentIndex: number;
  readonly formatJson: boolean;
  readonly encoding?: 'UTF8' | 'UTF16' | 'UTF32';
}

export interface JsonFunctionSpecification {
  readonly kind: 'exists' | 'query' | 'value';
  readonly formatInput: boolean;
  readonly inputEncoding?: 'UTF8' | 'UTF16' | 'UTF32';
  readonly outputEncoding?: 'UTF8' | 'UTF16' | 'UTF32';
  readonly passing: readonly JsonFunctionPassingArgument[];
  readonly returningType?: TrinoType;
  readonly onEmpty?: JsonFunctionBehavior;
  readonly onError?: JsonFunctionBehavior;
  readonly wrapper?: 'WITHOUT' | 'CONDITIONAL' | 'UNCONDITIONAL';
  readonly quotes?: 'KEEP' | 'OMIT';
}

export type Expression =
  | { readonly kind: 'literal'; readonly value: SqlLiteral; readonly type?: TrinoType; readonly parameterIndex?: number }
  | { readonly kind: 'column'; readonly parts: readonly string[]; readonly quoted?: boolean; readonly outerDepth?: number; readonly outerType?: TrinoType }
  | { readonly kind: 'star'; readonly qualifier?: string }
  | { readonly kind: 'unary'; readonly operator: 'NOT' | '+' | '-'; readonly expression: Expression; resolvedIntegerType?: IntegerTrinoType }
  | { readonly kind: 'isNull'; readonly expression: Expression; readonly negated: boolean }
  | {
      readonly kind: 'isDistinctFrom';
      readonly left: Expression;
      readonly right: Expression;
      readonly negated: boolean;
      resolvedOperandTypes?: readonly [TrinoType, TrinoType];
    }
  | { readonly kind: 'between'; readonly value: Expression; readonly lower: Expression; readonly upper: Expression; readonly negated: boolean; readonly symmetric: boolean; resolvedComparisonType?: TrinoType }
  | { readonly kind: 'in'; readonly value: Expression; readonly values: readonly Expression[]; readonly negated: boolean; resolvedComparisonType?: TrinoType }
  | { readonly kind: 'inSubquery'; readonly value: Expression; readonly query: QueryStatement; readonly negated: boolean; resolvedComparisonType?: TrinoType }
  | { readonly kind: 'like'; readonly value: Expression; readonly pattern: Expression; readonly escape?: Expression; readonly negated: boolean }
  | { readonly kind: 'existsSubquery'; readonly query: QueryStatement }
  | { readonly kind: 'scalarSubquery'; readonly query: QueryStatement }
  | QuantifiedComparisonExpression
  | {
      readonly kind: 'case';
      readonly operand?: Expression;
      readonly branches: readonly CaseBranch[];
      readonly elseExpression?: Expression;
      resolvedResultType?: TrinoType;
      resolvedComparisonType?: TrinoType;
    }
  | {
      readonly kind: 'binary';
      readonly operator: string;
      readonly left: Expression;
      readonly right: Expression;
      resolvedIntegerType?: IntegerTrinoType;
      resolvedOperandTypes?: readonly [TrinoType, TrinoType];
    }
  | {
      readonly kind: 'call';
      readonly name: string;
      readonly arguments: readonly Expression[];
      readonly distinct?: boolean;
      readonly aggregateFilter?: Expression;
      readonly aggregateOrderBy?: readonly SortItem[];
      readonly listaggOptions?: ListaggOptions;
      readonly castType?: TrinoType;
      resolvedCastSourceType?: TrinoType;
      readonly inlineFunctions?: readonly InlineFunctionDefinition[];
      readonly resolvedInlineFunction?: InlineFunctionDefinition;
      resolvedTypeOf?: TrinoType;
      resolvedInputType?: TrinoType;
      resolvedArgumentTypes?: readonly TrinoType[];
      resolvedOperandTypes?: readonly [TrinoType, TrinoType];
      resolvedResultType?: TrinoType;
      resolvedIntegerType?: IntegerTrinoType;
      readonly jsonFunction?: JsonFunctionSpecification;
      readonly tryCast?: boolean;
      readonly intervalQualifierCast?: boolean;
      readonly ambiguousIntervalAlias?: string;
      readonly lambdaParameters?: readonly string[];
      lambdaParameterTypes?: readonly TrinoType[];
      lambdaReturnType?: TrinoType;
      readonly nullTreatment?: 'RESPECT' | 'IGNORE';
      readonly over?: WindowReference;
    };

export type SqlComparisonOperator = '=' | '<>' | '!=' | '<' | '>' | '<=' | '>=';

export type QuantifiedComparisonSource =
  | { readonly kind: 'query'; readonly query: QueryStatement }
  | { readonly kind: 'values'; readonly values: readonly Expression[] };

export interface QuantifiedComparisonExpression {
  readonly kind: 'quantifiedComparison';
  readonly value: Expression;
  readonly operator: SqlComparisonOperator;
  readonly quantifier: 'ALL' | 'ANY';
  readonly source: QuantifiedComparisonSource;
  resolvedComparisonType?: TrinoType;
}

export function aggregateCallChildren(
  expression: Extract<Expression, { readonly kind: 'call' }>,
): readonly Expression[] {
  return [
    ...expression.arguments,
    ...(expression.aggregateFilter === undefined ? [] : [expression.aggregateFilter]),
    ...(expression.aggregateOrderBy?.map((item) => item.expression) ?? []),
  ];
}

export function mapAggregateCallChildren(
  expression: Extract<Expression, { readonly kind: 'call' }>,
  map: (expression: Expression) => Expression,
): Extract<Expression, { readonly kind: 'call' }> {
  return {
    ...expression,
    arguments: expression.arguments.map(map),
    ...(expression.aggregateFilter === undefined ? {} : { aggregateFilter: map(expression.aggregateFilter) }),
    ...(expression.aggregateOrderBy === undefined ? {} : {
      aggregateOrderBy: expression.aggregateOrderBy.map((item) => ({ ...item, expression: map(item.expression) })),
    }),
  };
}

export type WindowFunctionExpression = Extract<Expression, { readonly kind: 'call' }> & {
  readonly over: WindowReference;
};

export type WindowReference =
  | { readonly kind: 'named'; readonly name: string }
  | { readonly kind: 'specification'; readonly specification: WindowSpecification };

export interface WindowSpecification {
  readonly baseName?: string;
  readonly partitionBy: readonly Expression[];
  readonly orderBy: readonly SortItem[];
  readonly frame?: WindowFrame;
}

export interface WindowFrame {
  readonly unit: 'ROWS' | 'RANGE' | 'GROUPS';
  readonly start: WindowFrameBound;
  readonly end: WindowFrameBound;
  readonly exclude?: 'CURRENT ROW' | 'GROUP' | 'TIES' | 'NO OTHERS';
}

export type WindowFrameBound =
  | { readonly kind: 'UNBOUNDED PRECEDING' }
  | { readonly kind: 'PRECEDING'; readonly offset: Expression; resolvedRangeOperandTypes?: readonly [TrinoType, TrinoType] }
  | { readonly kind: 'CURRENT ROW' }
  | { readonly kind: 'FOLLOWING'; readonly offset: Expression; resolvedRangeOperandTypes?: readonly [TrinoType, TrinoType] }
  | { readonly kind: 'UNBOUNDED FOLLOWING' };

export interface CaseBranch {
  readonly condition: Expression;
  readonly result: Expression;
}

export interface SelectItem {
  readonly expression: Expression;
  readonly alias?: string;
  readonly anonymous?: true;
}

export interface TableReference {
  readonly kind: 'table';
  readonly parts: readonly string[];
  readonly version?: Expression;
  readonly timestamp?: Expression;
  // Mutation scans pin a snapshot while reading the current table schema.
  readonly useCurrentSchema?: boolean;
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

export interface SubqueryReference {
  readonly kind: 'subquery';
  readonly query: QueryStatement;
  readonly alias?: string;
  readonly lateral?: boolean;
  readonly columnAliases?: readonly string[];
}

export interface UnnestReference {
  readonly kind: 'unnest';
  readonly expressions: readonly Expression[];
  readonly withOrdinality: boolean;
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

export interface NearestReference {
  readonly kind: 'nearest';
  readonly input: FromRelation;
  readonly where?: Expression;
  readonly match: Expression;
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

export interface SampledReference {
  readonly kind: 'sample';
  readonly input: FromRelation;
  readonly method: 'BERNOULLI' | 'SYSTEM';
  readonly percentage: Expression;
}

export interface JsonTablePassingArgument {
  readonly expression: Expression;
  readonly name: string;
  readonly formatJson: boolean;
  readonly encoding?: 'UTF8' | 'UTF16' | 'UTF32';
}

export type JsonTableOnEmpty =
  | { readonly action: 'ERROR' | 'NULL' | 'EMPTY ARRAY' | 'EMPTY OBJECT' }
  | { readonly action: 'DEFAULT'; readonly expression: Expression };

export type JsonTableOnError =
  | { readonly action: 'ERROR' | 'NULL' }
  | { readonly action: 'DEFAULT'; readonly expression: Expression };

export interface JsonTableOrdinalityColumn {
  readonly kind: 'ordinality';
  readonly name: string;
}

export interface JsonTableValueColumn {
  readonly kind: 'value';
  readonly name: string;
  readonly type: TrinoType;
  readonly path?: string;
  readonly formatJson: boolean;
  readonly encoding?: 'UTF8' | 'UTF16' | 'UTF32';
  readonly wrapper?: 'WITHOUT' | 'CONDITIONAL' | 'UNCONDITIONAL';
  readonly quotes?: 'KEEP' | 'OMIT';
  readonly onEmpty?: JsonTableOnEmpty;
  readonly onError?: JsonTableOnError;
}

export interface JsonTableNestedColumns {
  readonly kind: 'nested';
  readonly path: string;
  readonly pathName?: string;
  readonly columns: readonly JsonTableColumn[];
}

export type JsonTableColumn = JsonTableOrdinalityColumn | JsonTableValueColumn | JsonTableNestedColumns;

export type JsonTablePlanNode =
  | { readonly kind: 'leaf'; readonly pathName: string }
  | { readonly kind: 'parentChild'; readonly join: 'OUTER' | 'INNER'; readonly parent: JsonTablePlanNode & { readonly kind: 'leaf' }; readonly child: JsonTablePlanNode }
  | { readonly kind: 'siblings'; readonly join: 'CROSS' | 'UNION'; readonly siblings: readonly JsonTablePlanNode[] };

export interface JsonTableReference {
  readonly kind: 'jsonTable';
  readonly input: Expression;
  readonly path: string;
  readonly pathName?: string;
  readonly passing: readonly JsonTablePassingArgument[];
  readonly columns: readonly JsonTableColumn[];
  readonly plan?: {
    readonly kind: 'default';
    readonly parentChild: 'OUTER' | 'INNER';
    readonly siblings: 'CROSS' | 'UNION';
  } | { readonly kind: 'specific'; readonly node: JsonTablePlanNode };
  readonly onError: 'ERROR' | 'EMPTY';
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

export interface PivotAggregation {
  readonly expression: Expression;
  readonly alias?: string;
}

export interface PivotValueGroup {
  readonly values: readonly Expression[];
  readonly sqlText: string;
  readonly alias?: string;
}

export interface GroupingElement {
  readonly kind: 'simple' | 'sets' | 'rollup' | 'cube' | 'auto';
  readonly sets: readonly (readonly Expression[])[];
}

export interface PivotReference {
  readonly kind: 'pivot';
  readonly input: FromRelation;
  readonly pivotColumns: readonly Expression[];
  readonly aggregations: readonly PivotAggregation[];
  readonly valueGroups: readonly PivotValueGroup[];
  readonly groupBy?: readonly Expression[];
  readonly groupingSets?: readonly (readonly Expression[])[];
  readonly groupingElements?: readonly GroupingElement[];
  readonly groupingSetsDistinct?: boolean;
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

export type RowPattern =
  | { readonly kind: 'empty' }
  | { readonly kind: 'variable'; readonly name: string }
  | { readonly kind: 'anchor'; readonly anchor: 'START' | 'END' }
  | { readonly kind: 'concat'; readonly patterns: readonly RowPattern[] }
  | { readonly kind: 'alternation'; readonly alternatives: readonly RowPattern[] }
  | { readonly kind: 'permute'; readonly patterns: readonly RowPattern[] }
  | { readonly kind: 'repeat'; readonly pattern: RowPattern; readonly min: number; readonly max?: number; readonly greedy: boolean }
  | { readonly kind: 'exclude'; readonly pattern: RowPattern };

export interface MatchRecognizeMeasure {
  readonly expression: Expression;
  readonly name: string;
  readonly semantics: 'RUNNING' | 'FINAL';
}

export interface MatchRecognizeSubset {
  readonly name: string;
  readonly variables: readonly string[];
}

export interface MatchRecognizeDefinition {
  readonly variable: string;
  readonly condition: Expression;
}

export type MatchRecognizeSkip =
  | { readonly kind: 'PAST_LAST' }
  | { readonly kind: 'NEXT_ROW' }
  | { readonly kind: 'VARIABLE'; readonly variable: string; readonly position: 'FIRST' | 'LAST' };

export interface MatchRecognizeReference {
  readonly kind: 'matchRecognize';
  readonly input: FromRelation;
  readonly partitionBy: readonly Expression[];
  readonly orderBy: readonly SortItem[];
  readonly measures: readonly MatchRecognizeMeasure[];
  readonly rowsPerMatch: 'ONE' | 'ALL';
  readonly emptyRows: 'SHOW' | 'OMIT' | 'WITH_UNMATCHED';
  readonly skip: MatchRecognizeSkip;
  readonly pattern: RowPattern;
  readonly subsets: readonly MatchRecognizeSubset[];
  readonly definitions: readonly MatchRecognizeDefinition[];
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

export interface TableFunctionDescriptorField {
  readonly name: string;
  readonly type?: TrinoType;
}

export interface TableFunctionScalarArgument {
  readonly kind: 'scalar';
  readonly name?: string;
  readonly expression: Expression;
}

export interface TableFunctionDescriptorArgument {
  readonly kind: 'descriptor';
  readonly name?: string;
  readonly fields: readonly TableFunctionDescriptorField[] | null;
}

export interface TableFunctionTableArgument {
  readonly kind: 'table';
  readonly name?: string;
  readonly relation?: FromRelation;
  readonly query?: QueryStatement;
  readonly partitionBy?: readonly Expression[];
  readonly orderBy?: readonly SortItem[];
  readonly emptyBehavior?: 'KEEP' | 'PRUNE';
}

export type TableFunctionArgument =
  | TableFunctionScalarArgument
  | TableFunctionDescriptorArgument
  | TableFunctionTableArgument;

export interface TableFunctionReference {
  readonly kind: 'tableFunction';
  readonly name: readonly string[];
  readonly arguments: readonly TableFunctionArgument[];
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

export type JoinType = 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS';

export interface JoinRelation {
  readonly kind: 'join';
  readonly type: JoinType;
  readonly left: FromRelation;
  readonly right: FromRelation;
  readonly condition?: Expression;
  readonly using?: readonly string[];
  readonly natural?: boolean;
}

export type FromRelation = TableReference | SubqueryReference | UnnestReference | NearestReference | SampledReference | JsonTableReference
  | PivotReference | MatchRecognizeReference | TableFunctionReference | JoinRelation;

export interface WithQuery {
  readonly name: string;
  readonly columnAliases?: readonly string[];
  readonly query: QueryStatement;
}

export interface InlineFunctionParameter {
  readonly name?: string;
  readonly type: TrinoType;
}

export interface InlineFunctionVariableDeclaration {
  readonly names: readonly string[];
  readonly type: TrinoType;
  readonly defaultValue?: Expression;
}

export type InlineFunctionStatement =
  | { readonly kind: 'return'; readonly value: Expression }
  | { readonly kind: 'set'; readonly name: string; readonly value: Expression }
  | { readonly kind: 'block'; readonly declarations: readonly InlineFunctionVariableDeclaration[]; readonly statements: readonly InlineFunctionStatement[] }
  | { readonly kind: 'if'; readonly branches: readonly { readonly condition: Expression; readonly statements: readonly InlineFunctionStatement[] }[]; readonly elseStatements?: readonly InlineFunctionStatement[] }
  | { readonly kind: 'case'; readonly operand?: Expression; readonly branches: readonly { readonly condition: Expression; readonly statements: readonly InlineFunctionStatement[] }[]; readonly elseStatements?: readonly InlineFunctionStatement[] }
  | { readonly kind: 'loop'; readonly label?: string; readonly statements: readonly InlineFunctionStatement[] }
  | { readonly kind: 'while'; readonly label?: string; readonly condition: Expression; readonly statements: readonly InlineFunctionStatement[] }
  | { readonly kind: 'repeat'; readonly label?: string; readonly statements: readonly InlineFunctionStatement[]; readonly until: Expression }
  | { readonly kind: 'iterate'; readonly label: string }
  | { readonly kind: 'leave'; readonly label: string };

export interface InlineFunctionDefinition {
  readonly name: string;
  readonly parameters: readonly InlineFunctionParameter[];
  readonly returnType: TrinoType;
  readonly returnsNullOnNullInput: boolean;
  readonly deterministic?: boolean;
  readonly comment?: string;
  readonly security?: 'DEFINER' | 'INVOKER';
  readonly body: InlineFunctionStatement;
}

export interface SetOperationStatement {
  readonly kind: 'setOperation';
  readonly operator: 'UNION' | 'INTERSECT' | 'EXCEPT';
  readonly all: boolean;
  readonly corresponding?: true;
  readonly correspondingColumns?: readonly string[];
  readonly left: QueryExpression;
  readonly right: QueryExpression;
}

export interface NestedQueryExpression {
  readonly kind: 'nestedQuery';
  readonly query: QueryStatement;
}

export interface ValuesQueryExpression {
  readonly kind: 'values';
  readonly rows: readonly (readonly Expression[])[];
}

export type QueryExpression = SelectStatement | SetOperationStatement | NestedQueryExpression | ValuesQueryExpression;

export interface QueryStatement {
  readonly kind: 'query';
  readonly sessionProperties?: readonly SessionPropertyOverride[];
  readonly withFunctions?: readonly InlineFunctionDefinition[];
  readonly withQueries?: readonly WithQuery[];
  readonly withRecursive?: boolean;
  readonly query: QueryExpression;
  readonly orderBy?: readonly SortItem[];
  readonly offset?: number;
  readonly limit?: number;
  readonly fetch?: FetchClause;
}

export interface SessionPropertyOverride {
  readonly name: string;
  readonly value: Expression;
}

export interface FetchClause {
  readonly count: number;
  readonly withTies: boolean;
}

export interface TableColumnDefinition {
  readonly name: string;
  readonly type: TrinoType;
  readonly nullable: boolean;
}

export interface CreateTableStatement {
  readonly kind: 'createTable';
  readonly name: readonly string[];
  readonly ifNotExists: boolean;
  readonly replace: boolean;
  readonly columns?: readonly TableColumnDefinition[];
  readonly properties?: readonly { readonly name: string; readonly value: Expression }[];
  readonly query?: QueryStatement;
}

export interface CreateViewStatement {
  readonly kind: 'createView';
  readonly name: readonly string[];
  readonly ifNotExists: boolean;
  readonly replace: boolean;
  readonly query: QueryStatement;
  readonly queryText: string;
}

export interface CreateMaterializedViewStatement {
  readonly kind: 'createMaterializedView';
  readonly name: readonly string[];
  readonly replace: boolean;
  readonly ifNotExists: boolean;
  readonly gracePeriod?: Expression;
  readonly staleBehavior?: 'INLINE' | 'FAIL';
  readonly comment?: string;
  readonly properties: readonly { readonly name: string; readonly value: Expression }[];
  readonly query: QueryStatement;
  readonly queryText: string;
  readonly createSql: string;
}

export interface DropViewStatement {
  readonly kind: 'dropView';
  readonly name: readonly string[];
  readonly ifExists: boolean;
}

export interface DropMaterializedViewStatement {
  readonly kind: 'dropMaterializedView';
  readonly name: readonly string[];
  readonly ifExists: boolean;
}

export interface RefreshMaterializedViewStatement {
  readonly kind: 'refreshMaterializedView';
  readonly name: readonly string[];
}

export interface InsertStatement {
  readonly kind: 'insert';
  readonly name: readonly string[];
  readonly branch?: string;
  readonly columns?: readonly string[];
  readonly source: QueryStatement;
}

export interface UpdateAssignment {
  readonly column: string;
  readonly expression: Expression;
}

export interface UpdateStatement {
  readonly kind: 'update';
  readonly name: readonly string[];
  readonly branch?: string;
  readonly assignments: readonly UpdateAssignment[];
  readonly where?: Expression;
}

export interface DeleteStatement {
  readonly kind: 'delete';
  readonly name: readonly string[];
  readonly branch?: string;
  readonly where?: Expression;
}

export interface TruncateStatement {
  readonly kind: 'truncate';
  readonly name: readonly string[];
}

export type MergeAction =
  | { readonly kind: 'delete' }
  | { readonly kind: 'update'; readonly assignments: readonly UpdateAssignment[] }
  | { readonly kind: 'insert'; readonly columns?: readonly string[]; readonly values: readonly Expression[] };

export interface MergeWhenClause {
  readonly match: 'MATCHED' | 'NOT MATCHED';
  readonly condition?: Expression;
  readonly action: MergeAction;
}

export interface MergeStatement {
  readonly kind: 'merge';
  readonly name: readonly string[];
  readonly branch?: string;
  readonly targetAlias?: string;
  readonly source: QueryStatement;
  readonly sourceAlias?: string;
  readonly condition: Expression;
  readonly clauses: readonly MergeWhenClause[];
}

export type ExplainType = 'LOGICAL' | 'DISTRIBUTED' | 'VALIDATE' | 'IO';
export type ExplainFormat = 'TEXT' | 'GRAPHVIZ' | 'JSON';

export interface ExplainStatement {
  readonly kind: 'explain';
  readonly query: QueryStatement;
  readonly type: ExplainType;
  readonly format: ExplainFormat;
}

export interface ExplainAnalyzeStatement {
  readonly kind: 'explainAnalyze';
  readonly statement: SqlStatement;
  readonly statementSql: string;
  readonly verbose: boolean;
}

export interface CreateSchemaStatement {
  readonly kind: 'createSchema';
  readonly name: readonly string[];
  readonly ifNotExists: boolean;
  readonly authorization?: Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }>;
  readonly properties: readonly { readonly name: string; readonly value: Expression }[];
}

export interface DropSchemaStatement {
  readonly kind: 'dropSchema';
  readonly name: readonly string[];
  readonly ifExists: boolean;
  readonly behavior: 'CASCADE' | 'RESTRICT';
}

export interface AlterSchemaStatement {
  readonly kind: 'alterSchema';
  readonly name: readonly string[];
  readonly operation:
    | { readonly kind: 'rename'; readonly newName: string }
    | {
        readonly kind: 'setAuthorization';
        readonly principal: Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }>;
      };
}

export interface CreateBranchStatement {
  readonly kind: 'createBranch';
  readonly name: string;
  readonly table: readonly string[];
  readonly replace: boolean;
  readonly ifNotExists: boolean;
  readonly properties: readonly { readonly name: string; readonly value: Expression }[];
  readonly sourceBranch?: string;
}

export interface AlterBranchStatement {
  readonly kind: 'alterBranch';
  readonly name: string;
  readonly table: readonly string[];
  readonly targetBranch: string;
}

export interface DropBranchStatement {
  readonly kind: 'dropBranch';
  readonly name: string;
  readonly table: readonly string[];
  readonly ifExists: boolean;
}

export interface AlterViewStatement {
  readonly kind: 'alterView';
  readonly name: readonly string[];
  readonly newName: readonly string[];
}

export type MaterializedViewPropertyAssignment =
  | { readonly name: string; readonly value: Expression }
  | { readonly name: string; readonly isDefault: true };

export type AlterMaterializedViewOperation =
  | { readonly kind: 'rename'; readonly newName: readonly string[]; readonly ifExists: boolean }
  | { readonly kind: 'setProperties'; readonly properties: readonly MaterializedViewPropertyAssignment[] }
  | { readonly kind: 'setAuthorization'; readonly principal: Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }> }
  | {
      readonly kind: 'execute';
      readonly procedure: string;
      readonly arguments: readonly { readonly name?: string; readonly expression: Expression }[];
      readonly where?: Expression;
    };

export interface AlterMaterializedViewStatement {
  readonly kind: 'alterMaterializedView';
  readonly name: readonly string[];
  readonly operation: AlterMaterializedViewOperation;
}

export interface DropTableStatement {
  readonly kind: 'dropTable';
  readonly name: readonly string[];
  readonly ifExists: boolean;
}

export type AlterTableOperation =
  | { readonly kind: 'renameTable'; readonly newName: readonly string[] }
  | {
      readonly kind: 'addColumn';
      readonly column: TableColumnDefinition;
      readonly ifNotExists: boolean;
      readonly defaultValue?: Expression;
      readonly position?: { readonly kind: 'FIRST' | 'LAST' } | { readonly kind: 'AFTER'; readonly column: string };
    }
  | { readonly kind: 'dropColumn'; readonly column: string; readonly ifExists: boolean }
  | { readonly kind: 'renameColumn'; readonly column: string; readonly newName: string; readonly ifExists: boolean };

export interface AlterTableStatement {
  readonly kind: 'alterTable';
  readonly name: readonly string[];
  readonly ifExists: boolean;
  readonly operation: AlterTableOperation;
}

export interface ShowCatalogsStatement {
  readonly kind: 'showCatalogs';
  readonly pattern?: string;
  readonly escape?: string;
}

export interface ShowSchemasStatement {
  readonly kind: 'showSchemas';
  readonly catalog?: string;
  readonly pattern?: string;
  readonly escape?: string;
}

export interface ShowTablesStatement {
  readonly kind: 'showTables';
  readonly schema?: readonly string[];
  readonly pattern?: string;
  readonly escape?: string;
}

export interface ShowBranchesStatement {
  readonly kind: 'showBranches';
  readonly table: readonly string[];
}

export interface ShowColumnsStatement {
  readonly kind: 'showColumns';
  readonly name: readonly string[];
  readonly pattern?: string;
  readonly escape?: string;
}

export interface ShowStatsStatement {
  readonly kind: 'showStats';
  readonly relation:
    | { readonly kind: 'table'; readonly name: readonly string[] }
    | { readonly kind: 'query'; readonly query: QueryStatement };
}

export interface AnalyzeStatement {
  readonly kind: 'analyze';
  readonly name: readonly string[];
  readonly properties: readonly { readonly name: string; readonly value: Expression }[];
}

export interface CallStatement {
  readonly kind: 'call';
  readonly name: readonly string[];
  readonly arguments: readonly { readonly name?: string; readonly expression: Expression }[];
}

export type CommentTarget =
  | { readonly kind: 'table'; readonly name: readonly string[] }
  | { readonly kind: 'view'; readonly name: readonly string[] }
  | { readonly kind: 'materializedView'; readonly name: readonly string[] }
  | { readonly kind: 'column'; readonly name: readonly string[] };

export interface CommentStatement {
  readonly kind: 'comment';
  readonly target: CommentTarget;
  readonly comment: string | null;
}

export type ShowCreateStatement =
  | { readonly kind: 'showCreateTable'; readonly name: readonly string[] }
  | { readonly kind: 'showCreateView'; readonly name: readonly string[] }
  | { readonly kind: 'showCreateMaterializedView'; readonly name: readonly string[] }
  | { readonly kind: 'showCreateSchema'; readonly name: readonly string[] }
  | { readonly kind: 'showCreateFunction'; readonly name: readonly string[] };

export interface ShowFunctionsStatement {
  readonly kind: 'showFunctions';
  readonly schema?: readonly string[];
  readonly pattern?: string;
  readonly escape?: string;
}

export interface ShowSessionStatement {
  readonly kind: 'showSession';
  readonly pattern?: string;
  readonly escape?: string;
}

export interface CreateCatalogStatement {
  readonly kind: 'createCatalog';
  readonly name: string;
  readonly connectorType: string;
  readonly properties: readonly { readonly name: string; readonly value: Expression }[];
}

export interface DropCatalogStatement {
  readonly kind: 'dropCatalog';
  readonly name: string;
}

export interface CreateFunctionStatement {
  readonly kind: 'createFunction';
  readonly name: readonly string[];
  readonly replace: boolean;
  readonly definition: InlineFunctionDefinition;
  readonly createSql: string;
}

export interface DropFunctionStatement {
  readonly kind: 'dropFunction';
  readonly name: readonly string[];
  readonly parameterTypes: readonly TrinoType[];
  readonly ifExists: boolean;
}

export type RolePrincipalSpecification =
  | { readonly kind: 'user'; readonly name: string }
  | { readonly kind: 'role'; readonly name: string }
  | { readonly kind: 'currentUser' }
  | { readonly kind: 'currentRole' };

export type SqlObjectPrivilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

export type PrivilegeObjectSpecification =
  | { readonly kind: 'schema'; readonly name: readonly string[] }
  | { readonly kind: 'table'; readonly name: readonly string[] };

export interface CreateRoleStatement {
  readonly kind: 'createRole';
  readonly role: string;
  readonly admin?: RolePrincipalSpecification;
  readonly catalog?: string;
}

export interface DropRoleStatement {
  readonly kind: 'dropRole';
  readonly role: string;
  readonly ifExists: boolean;
  readonly catalog?: string;
}

export interface GrantRolesStatement {
  readonly kind: 'grantRoles';
  readonly roles: readonly string[];
  readonly grantees: readonly Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }> [];
  readonly grantor?: RolePrincipalSpecification;
  readonly adminOption: boolean;
  readonly catalog?: string;
}

export interface RevokeRolesStatement {
  readonly kind: 'revokeRoles';
  readonly roles: readonly string[];
  readonly grantees: readonly Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }> [];
  readonly grantor?: RolePrincipalSpecification;
  readonly adminOptionOnly: boolean;
  readonly catalog?: string;
}

export interface GrantPrivilegesStatement {
  readonly kind: 'grantPrivileges';
  readonly privileges: readonly SqlObjectPrivilege[];
  readonly object: PrivilegeObjectSpecification;
  readonly grantees: readonly Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }>[];
  readonly grantOption: boolean;
}

export interface RevokePrivilegesStatement {
  readonly kind: 'revokePrivileges';
  readonly privileges: readonly SqlObjectPrivilege[];
  readonly object: PrivilegeObjectSpecification;
  readonly grantees: readonly Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }>[];
  readonly grantOptionOnly: boolean;
}

export interface DenyPrivilegesStatement {
  readonly kind: 'denyPrivileges';
  readonly privileges: readonly SqlObjectPrivilege[];
  readonly object: PrivilegeObjectSpecification;
  readonly grantees: readonly Exclude<RolePrincipalSpecification, { readonly kind: 'currentUser' | 'currentRole' }>[];
}

export interface SetRoleStatement {
  readonly kind: 'setRole';
  readonly role: string | 'ALL' | 'NONE';
  readonly catalog?: string;
}

export interface ShowRolesStatement {
  readonly kind: 'showRoles';
  readonly catalog?: string;
}

export interface ShowRoleGrantsStatement {
  readonly kind: 'showRoleGrants';
  readonly catalog?: string;
}

export interface ShowGrantsStatement {
  readonly kind: 'showGrants';
  readonly object?: PrivilegeObjectSpecification;
}

export interface PrepareStatement {
  readonly kind: 'prepare';
  readonly name: string;
  readonly statement: string;
}

export interface DescribeInputStatement {
  readonly kind: 'describeInput';
  readonly name: string;
}

export type DescribeOutputStatement =
  | { readonly kind: 'describeOutput'; readonly source: { readonly kind: 'prepared'; readonly name: string } }
  | { readonly kind: 'describeOutput'; readonly source: { readonly kind: 'query'; readonly sql: string } };

export interface ExecuteStatement {
  readonly kind: 'execute';
  readonly name: string;
  readonly parameters: readonly string[];
}

export interface ExecuteImmediateStatement {
  readonly kind: 'executeImmediate';
  readonly statement: string;
  readonly parameters: readonly string[];
}

export interface DeallocatePrepareStatement {
  readonly kind: 'deallocatePrepare';
  readonly name: string;
}

export interface UseStatement {
  readonly kind: 'use';
  readonly catalog?: string;
  readonly schema: string;
}

export interface SetSessionStatement {
  readonly kind: 'setSession';
  readonly name: string;
  readonly expression: Expression;
}

export interface ResetSessionStatement {
  readonly kind: 'resetSession';
  readonly name: string;
}

export interface SetSessionAuthorizationStatement {
  readonly kind: 'setSessionAuthorization';
  readonly user: string;
}

export interface ResetSessionAuthorizationStatement {
  readonly kind: 'resetSessionAuthorization';
}

export interface SqlPathElement {
  readonly catalog?: string;
  readonly schema: string;
}

export interface SetPathStatement {
  readonly kind: 'setPath';
  readonly path: readonly SqlPathElement[];
  readonly rawPath: string;
}

export interface SetTimeZoneStatement {
  readonly kind: 'setTimeZone';
  readonly expression?: Expression;
}

export type TransactionIsolationLevel =
  | 'READ UNCOMMITTED'
  | 'READ COMMITTED'
  | 'REPEATABLE READ'
  | 'SERIALIZABLE';

export interface StartTransactionStatement {
  readonly kind: 'startTransaction';
  readonly readOnly: boolean;
  readonly isolationLevel?: TransactionIsolationLevel;
}

export interface CommitStatement {
  readonly kind: 'commit';
}

export interface RollbackStatement {
  readonly kind: 'rollback';
}

export type SqlStatement =
  | QueryStatement
  | ExplainStatement
  | ExplainAnalyzeStatement
  | CreateTableStatement
  | CreateViewStatement
  | CreateMaterializedViewStatement
  | DropViewStatement
  | DropMaterializedViewStatement
  | RefreshMaterializedViewStatement
  | InsertStatement
  | UpdateStatement
  | DeleteStatement
  | TruncateStatement
  | MergeStatement
  | CreateSchemaStatement
  | DropSchemaStatement
  | AlterSchemaStatement
  | CreateBranchStatement
  | AlterBranchStatement
  | DropBranchStatement
  | AlterViewStatement
  | AlterMaterializedViewStatement
  | DropTableStatement
  | AlterTableStatement
  | ShowCatalogsStatement
  | ShowSchemasStatement
  | ShowTablesStatement
  | ShowBranchesStatement
  | ShowColumnsStatement
  | ShowStatsStatement
  | AnalyzeStatement
  | CallStatement
  | CommentStatement
  | ShowCreateStatement
  | ShowFunctionsStatement
  | CreateFunctionStatement
  | DropFunctionStatement
  | CreateRoleStatement
  | DropRoleStatement
  | GrantRolesStatement
  | RevokeRolesStatement
  | GrantPrivilegesStatement
  | RevokePrivilegesStatement
  | DenyPrivilegesStatement
  | SetRoleStatement
  | ShowRolesStatement
  | ShowRoleGrantsStatement
  | ShowGrantsStatement
  | PrepareStatement
  | DescribeInputStatement
  | DescribeOutputStatement
  | ExecuteStatement
  | ExecuteImmediateStatement
  | DeallocatePrepareStatement
  | UseStatement
  | SetSessionStatement
  | ResetSessionStatement
  | SetSessionAuthorizationStatement
  | ResetSessionAuthorizationStatement
  | SetPathStatement
  | SetTimeZoneStatement
  | ShowSessionStatement
  | CreateCatalogStatement
  | DropCatalogStatement
  | StartTransactionStatement
  | CommitStatement
  | RollbackStatement;

export interface SortItem {
  readonly expression: Expression;
  readonly direction: 'ASC' | 'DESC';
  readonly nulls: 'FIRST' | 'LAST';
}

export interface SelectStatement {
  readonly kind: 'select';
  readonly distinct: boolean;
  readonly items: readonly SelectItem[];
  readonly from?: FromRelation;
  readonly where?: Expression;
  readonly groupBy?: readonly Expression[];
  readonly groupingSets?: readonly (readonly Expression[])[];
  readonly groupingElements?: readonly GroupingElement[];
  readonly groupingSetsDistinct?: boolean;
  readonly having?: Expression;
  readonly windowDefinitions?: readonly NamedWindowDefinition[];
  readonly orderBy?: readonly SortItem[];
  readonly offset?: number;
  readonly limit?: number;
  readonly fetch?: FetchClause;
}

export interface NamedWindowDefinition {
  readonly name: string;
  readonly specification: WindowSpecification;
}
