import {
  CatalogManager,
  normalizeName,
  type Connector,
  type ConnectorTableFunction,
  type TableFunctionAnalysis,
  type TableFunctionArgumentMetadata,
} from '../connectors/connector.js';
import { getBuiltinTableFunction } from '../connectors/builtin-table-functions.js';
import type {
  Column,
  ConnectorSession,
  ConnectorSplit,
  QueryColumn,
  QueryEvaluationContext,
  SessionContext,
  TableStatistics,
  TrinoValue,
  TrinoType,
} from '../types.js';
import { isTemporalValue } from '../types.js';
import type {
  Expression,
  FromRelation,
  GroupingElement,
  JsonTableColumn,
  JsonTableReference,
  NamedWindowDefinition,
  MatchRecognizeReference,
  MatchRecognizeSubset,
  NearestReference,
  PivotReference,
  RowPattern,
  TableFunctionArgument,
  TableFunctionReference,
  QueryExpression,
  QueryStatement,
  SelectItem,
  SelectStatement,
  SetOperationStatement,
  SortItem,
  WindowFunctionExpression,
  WindowFrameBound,
  WindowSpecification,
  ValuesQueryExpression,
  WithQuery,
} from '../sql/ast.js';
import { aggregateCallChildren, mapAggregateCallChildren } from '../sql/ast.js';
import { isAggregateFunction as isAggregateCallName, validAggregateArity } from '../sql/aggregates.js';
import { TrinoSqlError } from '../sql/errors.js';
import { containsAggregate, evaluate, expressionKey, expressionName, expressionType, isComparableType, isOrderableType, queryKey, resolveInlineFunctionDefinition } from '../sql/evaluator.js';
import type { AggregateSpec, Projection } from './task.js';
import { commonCharacterType, commonIntegerType, decimalType, decimalTypeParameters, integerDecimalPrecision, isCharacterType, isIntegerType } from '../types.js';
import { decimalCommonType } from '../sql/decimal.js';
import { commonTemporalType, temporalTypeParameters } from '../sql/temporal.js';
import { commonComplexType, parseComplexType } from '../sql/complex.js';
import { commonIntervalType, intervalTypeParameters } from '../sql/interval.js';
import {
  applyQuerySessionProperties,
  parseDataSizeBytes,
  parseJoinDistributionType,
  parseJoinReorderingStrategy,
  parseMaxReorderedJoins,
  type JoinDistributionType,
  type JoinReorderingStrategy,
} from '../sql/session-properties.js';
import { parseSqlPath } from '../sql/parser.js';
import { optimizeJoinOrder } from './join-reordering.js';

export interface PlannedSortItem {
  readonly expression: Expression;
  readonly direction: 'ASC' | 'DESC';
  readonly nulls: 'FIRST' | 'LAST';
  readonly rowIndex: number;
}

export interface ScanSource {
  readonly kind: 'scan';
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
  readonly alias: string;
  readonly relationIndex: number;
  readonly keys: readonly string[];
  readonly splits: readonly ConnectorSplit[];
  readonly statistics?: TableStatistics;
  readonly columns: readonly Column[];
  readonly connectorSession: ConnectorSession;
  readonly requiresBinding: boolean;
}

export interface JoinSource {
  readonly kind: 'join';
  readonly joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS';
  readonly left: RelationSource;
  readonly right: RelationSource;
  readonly rightNeedsOuterContext?: boolean;
  readonly condition?: Expression;
  readonly usingColumns?: readonly JoinUsingColumn[];
}

export interface JoinUsingColumn {
  readonly key: string;
  readonly leftKey: string;
  readonly rightKey: string;
  readonly type: TrinoType;
}

export interface SubquerySource {
  readonly kind: 'subquery';
  readonly plan: QueryPlan;
  readonly relationIndex: number;
  readonly keys: readonly string[];
  readonly columns: readonly Column[];
  readonly lateral?: boolean;
}

export interface UnnestSource {
  readonly kind: 'unnest';
  readonly relationIndex: number;
  readonly expressions: readonly Expression[];
  readonly argumentTypes: readonly TrinoType[];
  readonly argumentWidths: readonly number[];
  readonly withOrdinality: boolean;
  readonly keys: readonly string[];
}

export interface SampleSource {
  readonly kind: 'sample';
  readonly input: RelationSource;
  readonly method: 'BERNOULLI' | 'SYSTEM';
  readonly ratio: number;
}

export interface JsonTableSource {
  readonly kind: 'jsonTable';
  readonly relationIndex: number;
  readonly specification: JsonTableReference;
  readonly keys: readonly string[];
  readonly outputNames: readonly string[];
}

export type PlannedTableFunctionArgument =
  | { readonly kind: 'scalar'; readonly name: string; readonly expression: Expression; readonly type: TrinoType }
  | { readonly kind: 'descriptor'; readonly name: string; readonly fields: readonly { readonly name: string; readonly type?: TrinoType }[] | null }
  | {
      readonly kind: 'table';
      readonly name: string;
      readonly source: PlanSource;
      readonly columns: readonly Column[];
      readonly keys: readonly string[];
      readonly partitionBy?: readonly Expression[];
      readonly orderBy?: readonly SortItem[];
      readonly emptyBehavior?: 'KEEP' | 'PRUNE';
    };

export interface TableFunctionSource {
  readonly kind: 'tableFunction';
  readonly catalog: string;
  readonly schema: string;
  readonly name: string;
  readonly relationIndex: number;
  readonly function: ConnectorTableFunction;
  readonly analysis: TableFunctionAnalysis;
  readonly arguments: readonly PlannedTableFunctionArgument[];
  readonly keys: readonly string[];
  readonly columns: readonly Column[];
  readonly connectorSession: ConnectorSession;
}

export interface MatchRecognizeMeasureSource {
  readonly expression: Expression;
  readonly name: string;
  readonly semantics: 'RUNNING' | 'FINAL';
  readonly type: TrinoType;
}

export type MatchRecognizeOutputColumn =
  | { readonly kind: 'expression'; readonly expression: Expression; readonly name: string; readonly type: TrinoType }
  | { readonly kind: 'input'; readonly inputKey: string; readonly name: string; readonly type: TrinoType }
  | { readonly kind: 'measure'; readonly measureIndex: number; readonly name: string; readonly type: TrinoType };

export interface MatchRecognizeSource {
  readonly kind: 'matchRecognize';
  readonly relationIndex: number;
  readonly input: PlanSource;
  readonly inputColumns: readonly Column[];
  readonly inputKeys: readonly string[];
  readonly partitionBy: readonly Expression[];
  readonly orderBy: readonly PlannedSortItem[];
  readonly measures: readonly MatchRecognizeMeasureSource[];
  readonly rowsPerMatch: MatchRecognizeReference['rowsPerMatch'];
  readonly emptyRows: MatchRecognizeReference['emptyRows'];
  readonly skip: MatchRecognizeReference['skip'];
  readonly pattern: RowPattern;
  readonly subsets: readonly MatchRecognizeSubset[];
  readonly definitions: readonly { readonly variable: string; readonly condition: Expression }[];
  readonly output: readonly MatchRecognizeOutputColumn[];
  readonly keys: readonly string[];
  readonly columns: readonly Column[];
}

export type RelationSource = ScanSource | SubquerySource | UnnestSource | SampleSource | JsonTableSource | TableFunctionSource | MatchRecognizeSource | JoinSource;
export type PlanSource = { readonly kind: 'single' } | RelationSource;

export interface SelectPlan {
  readonly kind: 'select';
  readonly transactionId?: string;
  readonly joinDistributionType?: JoinDistributionType;
  readonly joinMaxBroadcastTableSizeBytes?: number;
  readonly joinReorderingStrategy?: JoinReorderingStrategy;
  readonly maxReorderedJoins?: number;
  readonly source: PlanSource;
  readonly requiresCoordinator: boolean;
  readonly projections: readonly Projection[];
  readonly workerProjections: readonly Projection[];
  readonly inputColumns: readonly Column[];
  readonly outputColumns: readonly QueryColumn[];
  readonly anonymousColumns?: readonly number[];
  readonly aggregate: boolean;
  readonly aggregateSpecs: readonly AggregateSpec[];
  readonly groupBy: readonly Expression[];
  readonly groupingSets?: readonly (readonly Expression[])[];
  readonly sortItems: readonly PlannedSortItem[];
  readonly windowExpressions: readonly WindowFunctionExpression[];
  readonly expressionSubqueries: readonly PlannedExpressionSubquery[];
  readonly outerReferences: readonly OuterColumnReference[];
  readonly filter?: Expression;
  readonly having?: Expression;
  readonly offset?: number;
  readonly limit?: number;
  readonly fetch?: QueryStatement['fetch'];
  readonly distinct: boolean;
}

export interface PlannedExpressionSubquery {
  readonly queryKey: string;
  readonly plan: QueryPlan;
  readonly mode: 'all' | 'exists' | 'scalar';
  readonly correlated: boolean;
}

export interface OuterColumnReference {
  readonly depth: number;
  readonly key: string;
  readonly type: TrinoType;
}

export interface SetOperationPlan {
  readonly kind: 'setOperation';
  readonly operator: SetOperationStatement['operator'];
  readonly all: boolean;
  readonly left: QueryPlan;
  readonly right: QueryPlan;
  readonly outputColumns: readonly QueryColumn[];
  readonly leftIndexes?: readonly number[];
  readonly rightIndexes?: readonly number[];
}

export interface RecursiveInputPlan {
  readonly kind: 'recursiveInput';
  readonly recursionId: number;
  readonly outputColumns: readonly QueryColumn[];
}

export interface RecursiveQueryPlan {
  readonly kind: 'recursive';
  readonly recursionId: number;
  readonly seed: QueryPlan;
  readonly step: QueryPlan;
  readonly all: boolean;
  readonly maxRecursionDepth: number;
  readonly outputColumns: readonly QueryColumn[];
}

export interface OutputSortItem {
  readonly rowIndex: number;
  readonly direction: 'ASC' | 'DESC';
  readonly nulls: 'FIRST' | 'LAST';
}

export interface QueryPostProcessPlan {
  readonly kind: 'postProcess';
  readonly input: QueryPlan;
  readonly outputColumns: readonly QueryColumn[];
  readonly sortItems: readonly OutputSortItem[];
  readonly offset?: number;
  readonly limit?: number;
  readonly fetch?: QueryStatement['fetch'];
}

export interface ValuesPlan {
  readonly kind: 'values';
  readonly rows: readonly (readonly Expression[])[];
  readonly outputColumns: readonly QueryColumn[];
  readonly expressionSubqueries: readonly PlannedExpressionSubquery[];
  readonly outerReferences: readonly OuterColumnReference[];
}

export type QueryPlan = SelectPlan | SetOperationPlan | QueryPostProcessPlan | ValuesPlan | RecursiveInputPlan | RecursiveQueryPlan;

interface CteDefinition {
  readonly query?: QueryStatement;
  readonly plan?: QueryPlan;
  readonly columnAliases?: readonly string[];
  readonly visible?: CteScope;
  readonly invalidReason?: string;
  readonly recursive?: boolean;
  readonly recursiveReferenceCount?: { value: number };
}

type CteScope = ReadonlyMap<string, CteDefinition>;
type OuterBindingScopes = readonly (readonly RelationBinding[])[];

interface PlanningContext {
  readonly nextRelation: { value: number };
  readonly nextRecursion: { value: number };
  readonly activeViews: Set<string>;
  readonly evaluationContext?: QueryEvaluationContext;
}

function createPlanningContext(evaluationContext?: QueryEvaluationContext): PlanningContext {
  return {
    nextRelation: { value: 0 },
    nextRecursion: { value: 0 },
    activeViews: new Set(),
    ...(evaluationContext === undefined ? {} : { evaluationContext }),
  };
}

export async function planQuery(
  statement: QueryStatement,
  catalogs: CatalogManager,
  session: SessionContext,
  parentCtes: CteScope = new Map(),
  context: PlanningContext = createPlanningContext(),
  outerScopes: OuterBindingScopes = [],
  evaluationContext?: QueryEvaluationContext,
): Promise<QueryPlan> {
  const activeContext = context.evaluationContext === undefined
    ? {
      ...context,
      evaluationContext: evaluationContext ?? { queryStartTime: Date.now(), timeZone: session.timeZone ?? 'UTC' },
    }
    : context;
  const querySession = applyQuerySessionProperties(statement, session, activeContext.evaluationContext!);
  const ctes = extendCteScope(statement.withQueries, parentCtes, statement.withRecursive === true);
  const hasOrderBy = statement.orderBy !== undefined
    || (statement.query.kind === 'select' && statement.query.orderBy !== undefined);
  const fetchWithTies = statement.fetch?.withTies === true
    || (statement.query.kind === 'select' && statement.query.fetch?.withTies === true);
  if (fetchWithTies && !hasOrderBy) {
    throw new Error('FETCH WITH TIES requires ORDER BY');
  }
  const plan = statement.query.kind === 'select'
    ? await planSelect({
      ...statement.query,
      ...(statement.orderBy === undefined ? {} : { orderBy: statement.orderBy }),
      ...(statement.offset === undefined ? {} : { offset: statement.offset }),
      ...(statement.limit === undefined ? {} : { limit: statement.limit }),
      ...(statement.fetch === undefined ? {} : { fetch: statement.fetch }),
      }, catalogs, querySession, ctes, activeContext, outerScopes)
    : await planQueryExpression(statement.query, catalogs, querySession, ctes, activeContext, outerScopes);
  if (statement.orderBy === undefined && statement.offset === undefined
    && statement.limit === undefined && statement.fetch === undefined) return plan;
  if (plan.kind === 'select') return plan;
  return {
    kind: 'postProcess',
    input: plan,
    outputColumns: plan.outputColumns,
    sortItems: planOutputSort(statement.orderBy ?? [], plan.outputColumns),
    ...(statement.offset === undefined ? {} : { offset: statement.offset }),
    ...(statement.limit === undefined ? {} : { limit: statement.limit }),
    ...(statement.fetch === undefined ? {} : { fetch: statement.fetch }),
  };
}

function planNamedWindows(
  definitions: readonly NamedWindowDefinition[],
  bindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
  bindLocal: boolean,
): ReadonlyMap<string, WindowSpecification> {
  const planned = new Map<string, WindowSpecification>();
  for (const definition of definitions) {
    const name = normalizeName(definition.name);
    if (planned.has(name)) throw new Error(`Window ${definition.name} is specified more than once`);
    const bound = bindWindowSpecification(definition.specification, bindings, outerScopes, bindLocal);
    planned.set(name, resolveWindowSpecification(bound, planned));
  }
  return planned;
}

function resolveWindowSpecification(
  specification: WindowSpecification,
  namedWindows: ReadonlyMap<string, WindowSpecification>,
): WindowSpecification {
  const base = specification.baseName === undefined
    ? undefined
    : namedWindows.get(normalizeName(specification.baseName));
  if (specification.baseName !== undefined && base === undefined) {
    throw new Error(`Window ${specification.baseName} cannot be resolved`);
  }
  if (base !== undefined && specification.partitionBy.length > 0 && base.partitionBy.length > 0) {
    throw new Error('A window cannot replace the PARTITION BY clause of an existing window');
  }
  if (base !== undefined && specification.orderBy.length > 0 && base.orderBy.length > 0) {
    throw new Error('A window cannot replace the ORDER BY clause of an existing window');
  }
  if (base?.frame !== undefined && specification.frame !== undefined) {
    throw new Error('A window cannot replace the frame of an existing window');
  }
  const frame = specification.frame ?? base?.frame;
  return {
    partitionBy: specification.partitionBy.length > 0 ? specification.partitionBy : (base?.partitionBy ?? []),
    orderBy: specification.orderBy.length > 0 ? specification.orderBy : (base?.orderBy ?? []),
    ...(frame === undefined ? {} : { frame }),
  };
}

function bindWindowSpecification(
  specification: WindowSpecification,
  bindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
  bindLocal: boolean,
): WindowSpecification {
  return {
    ...specification,
    partitionBy: specification.partitionBy.map((expression) => bindExpression(expression, bindings, outerScopes, bindLocal)),
    orderBy: specification.orderBy.map((item) => ({
      ...item,
      expression: bindExpression(item.expression, bindings, outerScopes, bindLocal),
    })),
    ...(specification.frame === undefined ? {} : {
      frame: {
        ...specification.frame,
        start: bindWindowFrameBound(specification.frame.start, bindings, outerScopes, bindLocal),
        end: bindWindowFrameBound(specification.frame.end, bindings, outerScopes, bindLocal),
      },
    }),
  };
}

function bindWindowFrameBound(
  bound: WindowFrameBound,
  bindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
  bindLocal: boolean,
): WindowFrameBound {
  return bound.kind === 'PRECEDING' || bound.kind === 'FOLLOWING'
    ? { ...bound, offset: bindExpression(bound.offset, bindings, outerScopes, bindLocal) }
    : bound;
}

function resolveWindowReferences(
  expression: Expression,
  namedWindows: ReadonlyMap<string, WindowSpecification>,
): Expression {
  if (expression.kind === 'call') {
    const over = expression.over === undefined
      ? undefined
      : expression.over.kind === 'named'
        ? namedWindows.get(normalizeName(expression.over.name))
        : resolveWindowSpecification(expression.over.specification, namedWindows);
    if (expression.over?.kind === 'named' && over === undefined) {
      throw new Error(`Window ${expression.over.name} cannot be resolved`);
    }
    return {
      ...mapAggregateCallChildren(expression, (argument) => resolveWindowReferences(argument, namedWindows)),
      ...(expression.over === undefined ? {} : {
        over: { kind: 'specification', specification: over! },
      }),
    };
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return {
        ...expression,
        left: resolveWindowReferences(expression.left, namedWindows),
        right: resolveWindowReferences(expression.right, namedWindows),
      };
    case 'between':
      return {
        ...expression,
        value: resolveWindowReferences(expression.value, namedWindows),
        lower: resolveWindowReferences(expression.lower, namedWindows),
        upper: resolveWindowReferences(expression.upper, namedWindows),
      };
    case 'in':
      return {
        ...expression,
        value: resolveWindowReferences(expression.value, namedWindows),
        values: expression.values.map((value) => resolveWindowReferences(value, namedWindows)),
      };
    case 'inSubquery':
      return { ...expression, value: resolveWindowReferences(expression.value, namedWindows) };
    case 'quantifiedComparison':
      return {
        ...expression,
        value: resolveWindowReferences(expression.value, namedWindows),
        ...(expression.source.kind === 'values' ? {
          source: { kind: 'values', values: expression.source.values.map((value) => resolveWindowReferences(value, namedWindows)) },
        } : {}),
      };
    case 'like':
      return {
        ...expression,
        value: resolveWindowReferences(expression.value, namedWindows),
        pattern: resolveWindowReferences(expression.pattern, namedWindows),
        ...(expression.escape === undefined ? {} : { escape: resolveWindowReferences(expression.escape, namedWindows) }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : { operand: resolveWindowReferences(expression.operand, namedWindows) }),
        branches: expression.branches.map((branch) => ({
          condition: resolveWindowReferences(branch.condition, namedWindows),
          result: resolveWindowReferences(branch.result, namedWindows),
        })),
        ...(expression.elseExpression === undefined ? {} : { elseExpression: resolveWindowReferences(expression.elseExpression, namedWindows) }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: resolveWindowReferences(expression.expression, namedWindows) };
    default:
      return expression;
  }
}

function windowSpecificationExpressions(specification: WindowSpecification): readonly Expression[] {
  return [
    ...specification.partitionBy,
    ...specification.orderBy.map((item) => item.expression),
    ...(specification.frame === undefined ? [] : [
      ...(specification.frame.start.kind === 'PRECEDING' || specification.frame.start.kind === 'FOLLOWING'
        ? [specification.frame.start.offset]
        : []),
      ...(specification.frame.end.kind === 'PRECEDING' || specification.frame.end.kind === 'FOLLOWING'
        ? [specification.frame.end.offset]
        : []),
    ]),
  ];
}

function collectWindowExpressions(expressions: readonly Expression[]): readonly WindowFunctionExpression[] {
  const result = new Map<string, WindowFunctionExpression>();
  const visit = (expression: Expression): void => {
    if (expression.kind === 'call' && expression.over !== undefined) {
      result.set(expressionKey(expression), expression as WindowFunctionExpression);
    }
    for (const child of expressionChildren(expression)) visit(child);
  };
  for (const expression of expressions) visit(expression);
  return [...result.values()];
}

function containsWindowFunction(expression: Expression): boolean {
  if (expression.kind === 'call' && expression.over !== undefined) return true;
  return expressionChildren(expression).some(containsWindowFunction);
}

function expressionChildren(expression: Expression): readonly Expression[] {
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return [expression.left, expression.right];
    case 'between':
      return [expression.value, expression.lower, expression.upper];
    case 'in':
      return [expression.value, ...expression.values];
    case 'inSubquery':
      return [expression.value];
    case 'quantifiedComparison':
      return [expression.value, ...(expression.source.kind === 'values' ? expression.source.values : [])];
    case 'like':
      return [expression.value, expression.pattern, ...(expression.escape === undefined ? [] : [expression.escape])];
    case 'case':
      return [
        ...(expression.operand === undefined ? [] : [expression.operand]),
        ...expression.branches.flatMap((branch) => [branch.condition, branch.result]),
        ...(expression.elseExpression === undefined ? [] : [expression.elseExpression]),
      ];
    case 'unary':
    case 'isNull':
      return [expression.expression];
    case 'call':
      return [
        ...aggregateCallChildren(expression),
        ...(expression.over?.kind === 'specification' ? windowSpecificationExpressions(expression.over.specification) : []),
      ];
    default:
      return [];
  }
}

function validateWindowFunction(
  expression: WindowFunctionExpression,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  const name = expression.name.toLowerCase();
  if (name === 'grouping') throw new TrinoSqlError('SYNTAX_ERROR', 'GROUPING cannot be used as a window function');
  const ranking = new Set(['row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist', 'ntile']);
  const value = new Set(['lead', 'lag', 'first_value', 'last_value', 'nth_value']);
  const aggregate = isAggregateCallName(name);
  if (!ranking.has(name) && !value.has(name) && !aggregate) {
    throw new Error(`Window function ${expression.name} is not supported`);
  }
  if ((expression.aggregateFilter !== undefined || expression.aggregateOrderBy !== undefined) && !aggregate) {
    throw new Error(`${expression.name} does not support aggregate FILTER or ORDER BY clauses`);
  }
  if (expression.distinct === true && !aggregate) {
    throw new Error(`${expression.name} does not support DISTINCT`);
  }
  if (expression.aggregateFilter !== undefined) throw new TrinoSqlError('NOT_SUPPORTED', 'FILTER is not supported for window functions');
  if (collectWindowExpressions(aggregateCallChildren(expression)).length > 0
    || (expression.over.kind === 'specification'
      && collectWindowExpressions(windowSpecificationExpressions(expression.over.specification)).length > 0)) {
    throw new Error('Window functions cannot be nested');
  }
  const arityValid = name === 'row_number' || name === 'rank' || name === 'dense_rank'
    || name === 'percent_rank' || name === 'cume_dist'
    ? expression.arguments.length === 0
    : name === 'ntile'
      ? expression.arguments.length === 1
      : name === 'lead' || name === 'lag'
        ? expression.arguments.length >= 1 && expression.arguments.length <= 3
        : name === 'nth_value'
          ? expression.arguments.length === 2
          : name === 'count'
            ? expression.arguments.length <= 1
            : aggregate ? validAggregateArity(name, expression.arguments.length) : expression.arguments.length === 1;
  if (!arityValid) throw new Error(`${name} has an invalid number of arguments`);
  if (name === 'lead' || name === 'lag' || name === 'nth_value' || name === 'ntile') {
    const offset = expression.arguments[name === 'ntile' ? 0 : 1];
    if (offset !== undefined) {
      const type = expressionType(offset, columns, subqueryTypes);
      if (type !== 'unknown' && !isIntegerType(type)) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires a bigint argument, got ${type}`);
      }
    }
    // An ORDER BY window may not appear in the projection list.
    if (expression.arguments.length === 3 && expression.resolvedArgumentTypes === undefined) {
      expressionType(expression, columns, subqueryTypes);
    }
  }
  if (expression.nullTreatment !== undefined && !value.has(name)) {
    throw new Error(`${expression.name} does not support IGNORE NULLS or RESPECT NULLS`);
  }
  const specification = expression.over.kind === 'specification' ? expression.over.specification : undefined;
  if (specification === undefined) throw new Error('Window specification was not resolved');
  for (const partition of specification.partitionBy) {
    const type = expressionType(partition, columns, subqueryTypes);
    if (!isComparableType(type)) {
      throw new TrinoSqlError('TYPE_MISMATCH', `${type} is not comparable, and therefore cannot be used in window function PARTITION BY`);
    }
    if (!isOrderableType(type)) {
      throw new TrinoSqlError('TYPE_MISMATCH', `${type} is not orderable, and therefore cannot be used in window function PARTITION BY`);
    }
  }
  for (const item of specification.orderBy) {
    const type = expressionType(item.expression, columns, subqueryTypes);
    if (!isOrderableType(type)) {
      throw new TrinoSqlError('TYPE_MISMATCH', `${type} is not orderable, and therefore cannot be used in window function ORDER BY`);
    }
  }
  if ((ranking.has(name) || name === 'lead' || name === 'lag') && specification.frame !== undefined) {
    throw new Error(`${name} does not allow a window frame`);
  }
  if ((name === 'lead' || name === 'lag') && specification.orderBy.length === 0) {
    throw new Error(`${name} requires an ORDER BY clause in the window`);
  }
  if (specification.frame?.unit === 'GROUPS' && specification.orderBy.length === 0) {
    throw new Error('GROUPS window frames require an ORDER BY clause');
  }
  if (specification.frame?.unit === 'RANGE') {
    const hasOffset = [specification.frame.start, specification.frame.end]
      .some((bound) => bound.kind === 'PRECEDING' || bound.kind === 'FOLLOWING');
    if (hasOffset && specification.orderBy.length !== 1) {
      throw new Error('RANGE window frame offsets require exactly one ORDER BY expression');
    }
  }
  if (specification.frame !== undefined) validateWindowFrame(specification, columns, subqueryTypes);
}

function validateWindowNesting(expression: Expression, insideAggregate = false): void {
  if (expression.kind === 'call') {
    if (insideAggregate && expression.over !== undefined) {
      throw new Error('Window functions cannot be nested inside aggregate functions');
    }
    const aggregate = expression.over === undefined
      && expression.inlineFunctions === undefined && isAggregateCallName(expression.name);
    for (const argument of aggregateCallChildren(expression)) validateWindowNesting(argument, insideAggregate || aggregate);
    if (expression.over?.kind === 'specification') {
      for (const child of windowSpecificationExpressions(expression.over.specification)) {
        validateWindowNesting(child, insideAggregate);
      }
    }
    return;
  }
  for (const child of expressionChildren(expression)) validateWindowNesting(child, insideAggregate);
}

function validateWindowFrame(
  specification: WindowSpecification,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  const frame = specification.frame!;
  if (frame.start.kind === 'UNBOUNDED FOLLOWING') {
    throw new TrinoSqlError('INVALID_WINDOW_FRAME', 'A window frame cannot start with UNBOUNDED FOLLOWING');
  }
  if (frame.end.kind === 'UNBOUNDED PRECEDING') {
    throw new TrinoSqlError('INVALID_WINDOW_FRAME', 'A window frame cannot end with UNBOUNDED PRECEDING');
  }
  for (const bound of [frame.start, frame.end]) {
    if (bound.kind !== 'PRECEDING' && bound.kind !== 'FOLLOWING') continue;
    const offsetType = expressionType(bound.offset, columns, subqueryTypes);
    if (frame.unit !== 'RANGE') {
      if (!isIntegerType(offsetType)) {
        throw new TrinoSqlError('TYPE_MISMATCH', `Window frame ${frame.unit} offset must be an integer, got ${offsetType}`);
      }
      continue;
    }
    const orderType = expressionType(specification.orderBy[0]!.expression, columns, subqueryTypes);
    const numeric = (type: TrinoType): boolean => isIntegerType(type)
      || type === 'real' || type === 'double' || decimalTypeParameters(type) !== undefined;
    const temporal = temporalTypeParameters(orderType);
    const interval = intervalTypeParameters(offsetType);
    const orderInterval = intervalTypeParameters(orderType);
    const compatible = numeric(orderType) && numeric(offsetType)
      || temporal !== undefined && interval !== undefined
        && (temporal.kind !== 'time' || interval.family === 'dayTime')
      || orderInterval !== undefined && interval !== undefined && orderInterval.family === interval.family;
    if (!compatible) {
      throw new TrinoSqlError('TYPE_MISMATCH', `Window frame RANGE value type (${offsetType}) not compatible with sort item type (${orderType})`);
    }
    bound.resolvedRangeOperandTypes = [orderType, offsetType];
  }
  const rank = (bound: WindowFrameBound): number => {
    switch (bound.kind) {
      case 'UNBOUNDED PRECEDING': return 0;
      case 'PRECEDING': return 1;
      case 'CURRENT ROW': return 2;
      case 'FOLLOWING': return 3;
      case 'UNBOUNDED FOLLOWING': return 4;
    }
  };
  if (rank(frame.start) > rank(frame.end)) {
    throw new TrinoSqlError('INVALID_WINDOW_FRAME', 'A window frame start cannot follow its end');
  }
}

async function planQueryExpression(
  expression: QueryExpression,
  catalogs: CatalogManager,
  session: SessionContext,
  ctes: CteScope,
  context: PlanningContext,
  outerScopes: OuterBindingScopes,
): Promise<QueryPlan> {
  if (expression.kind === 'select') return planSelect(expression, catalogs, session, ctes, context, outerScopes);
  if (expression.kind === 'nestedQuery') return planQuery(expression.query, catalogs, session, ctes, context, outerScopes);
  if (expression.kind === 'values') return planValues(expression, catalogs, session, ctes, context, outerScopes);
  if (expression.correspondingColumns !== undefined) {
    throw new TrinoSqlError('NOT_SUPPORTED', 'CORRESPONDING with columns is unsupported');
  }
  const left = await planQueryExpression(expression.left, catalogs, session, ctes, context, outerScopes);
  const right = await planQueryExpression(expression.right, catalogs, session, ctes, context, outerScopes);
  const alignment = expression.corresponding === true ? correspondingColumns(left, right) : undefined;
  const leftColumns = alignment === undefined ? left.outputColumns : alignment.left.map((index) => left.outputColumns[index]!);
  const rightColumns = alignment === undefined ? right.outputColumns : alignment.right.map((index) => right.outputColumns[index]!);
  const outputColumns = reconcileSetColumns(expression.operator, leftColumns, rightColumns);
  if (expression.operator !== 'UNION' || !expression.all) {
    for (const column of outputColumns) {
      if (!isComparableType(column.type)) {
        throw new TrinoSqlError('TYPE_MISMATCH', `Type ${column.type} is not comparable and therefore cannot be used in ${expression.operator}`);
      }
    }
  }
  return {
    kind: 'setOperation',
    operator: expression.operator,
    all: expression.all,
    left,
    right,
    outputColumns,
    ...(alignment === undefined ? {} : { leftIndexes: alignment.left, rightIndexes: alignment.right }),
  };
}

function isAnonymousColumn(plan: QueryPlan, index: number): boolean {
  if (plan.kind === 'select') return plan.anonymousColumns?.includes(index) === true;
  if (plan.kind === 'values') return true;
  if (plan.kind === 'postProcess') return isAnonymousColumn(plan.input, index);
  if (plan.kind === 'recursive') return isAnonymousColumn(plan.seed, index);
  if (plan.kind === 'setOperation') return isAnonymousColumn(plan.left, plan.leftIndexes?.[index] ?? index);
  return false;
}

function correspondingColumns(left: QueryPlan, right: QueryPlan): { readonly left: readonly number[]; readonly right: readonly number[] } {
  const indexNames = (plan: QueryPlan): Map<string, number> => {
    const indexes = new Map<string, number>();
    for (const [index, column] of plan.outputColumns.entries()) {
      if (isAnonymousColumn(plan, index)) {
        throw new TrinoSqlError('MISSING_COLUMN_NAME', 'Anonymous columns are not allowed in set operations with CORRESPONDING');
      }
      const name = normalizeName(column.name);
      if (indexes.has(name)) {
        throw new TrinoSqlError('AMBIGUOUS_NAME', `Duplicate columns found when using CORRESPONDING in set operations: ${name}`);
      }
      indexes.set(name, index);
    }
    return indexes;
  };
  const leftNames = indexNames(left);
  const rightNames = indexNames(right);
  const common = [...leftNames.keys()].filter((name) => rightNames.has(name));
  if (common.length === 0) throw new TrinoSqlError('MISMATCHED_COLUMN_ALIASES', 'No corresponding columns');
  return { left: common.map((name) => leftNames.get(name)!), right: common.map((name) => rightNames.get(name)!) };
}

async function planValues(
  statement: ValuesQueryExpression,
  catalogs: CatalogManager,
  session: SessionContext,
  ctes: CteScope,
  context: PlanningContext,
  outerScopes: OuterBindingScopes,
): Promise<ValuesPlan> {
  if (statement.rows.length === 0) throw new Error('VALUES requires at least one row');
  const width = statement.rows[0]?.length ?? 0;
  if (width === 0) throw new Error('VALUES rows must return at least one column');
  for (const row of statement.rows) {
    if (row.length !== width) throw new Error('VALUES rows must all return the same number of columns');
  }
  const rows = statement.rows.map((row) => row.map((expression) =>
    bindExpression(expression, [], outerScopes, true)));
  const expressions = rows.flat();
  if (expressions.some(containsWindowFunction)) {
    throw new Error('Window functions are only allowed in SELECT and ORDER BY');
  }
  if (expressions.some(containsAggregate)) {
    throw new Error('Aggregate functions are not allowed in VALUES');
  }
  const expressionSubqueries = await planExpressionSubqueries(
    expressions,
    catalogs,
    session,
    ctes,
    context,
    outerScopes,
  );
  const subqueryTypes = new Map(expressionSubqueries.map((subquery) => [
    subquery.queryKey,
    subquery.plan.outputColumns[0]?.type ?? 'unknown',
  ] as const));
  const expressionColumns = outerScopes.flatMap((scope) => scope.flatMap((binding) =>
    binding.columns.map((column) => ({ name: column.key, type: column.type, nullable: true }))));
  const outputColumns = Array.from({ length: width }, (_, columnIndex) => {
    let type: TrinoType = 'unknown';
    for (const row of rows) {
      type = commonSetType(
        type,
        expressionType(row[columnIndex]!, expressionColumns, subqueryTypes),
        'VALUES',
      );
    }
    return { name: `_col${columnIndex}`, type };
  });
  return {
    kind: 'values',
    rows,
    outputColumns,
    expressionSubqueries,
    outerReferences: collectOuterReferences(expressions),
  };
}

export async function planSelect(
  statement: SelectStatement,
  catalogs: CatalogManager,
  session: SessionContext,
  ctes: CteScope = new Map(),
  context: PlanningContext = createPlanningContext(),
  outerScopes: OuterBindingScopes = [],
  lateralScopes: OuterBindingScopes = [],
): Promise<SelectPlan> {
  if (statement.groupingElements !== undefined) {
    validateGroupingElements(statement.groupingElements, session);
  }
  const joinDistributionType = parseJoinDistributionType(sessionProperty(session, 'join_distribution_type', 'AUTOMATIC'));
  const joinMaxBroadcastTableSizeBytes = parseDataSizeBytes(
    sessionProperty(session, 'join_max_broadcast_table_size', '100MB'),
  );
  const joinReorderingStrategy = parseJoinReorderingStrategy(
    sessionProperty(session, 'join_reordering_strategy', 'AUTOMATIC'),
  );
  const maxReorderedJoins = parseMaxReorderedJoins(sessionProperty(session, 'max_reordered_joins', '8'));
  let source: PlanSource = { kind: 'single' };
  let sourceColumns: readonly Column[] = [];
  let relationBindings: readonly RelationBinding[] = [];
  let relationStarColumns: readonly RelationColumnBinding[] = [];

  if (statement.from !== undefined) {
    const resolved = await resolveRelation(statement.from, catalogs, session, context, ctes, outerScopes, lateralScopes);
    source = optimizeJoinOrder(resolved.source, joinReorderingStrategy, maxReorderedJoins);
    sourceColumns = resolved.columns;
    relationBindings = resolved.bindings;
    relationStarColumns = resolved.starColumns;
  }

  const queryHasWindowFunctions = [
    ...statement.items.map((item) => item.expression),
    ...(statement.orderBy ?? []).map((item) => item.expression),
  ].some(containsWindowFunction);
  const plannedSubqueries = new Map<string, { readonly query: QueryStatement; mode: PlannedExpressionSubquery['mode'] }>();
  for (const expression of [
    ...statement.items.map((item) => item.expression),
    ...(statement.where === undefined ? [] : [statement.where]),
    ...(statement.groupBy ?? []),
    ...(statement.groupingSets?.flat() ?? []),
    ...(statement.having === undefined ? [] : [statement.having]),
    ...(statement.orderBy ?? []).map((item) => item.expression),
    ...relationExpressions(source),
  ]) {
    collectExpressionSubqueries(expression, plannedSubqueries);
  }
  const needsBinding = queryHasWindowFunctions
    || plannedSubqueries.size > 0
    || statement.groupingSets !== undefined
    || statement.groupingElements !== undefined
    || source.kind === 'join'
    || source.kind === 'subquery'
    || source.kind === 'unnest'
    || source.kind === 'sample'
    || source.kind === 'jsonTable'
    || source.kind === 'tableFunction'
    || source.kind === 'matchRecognize'
    || (source.kind === 'scan' && source.requiresBinding);
  const selectItems = expandStars(
    statement.items,
    sourceColumns,
    statement.from,
    relationBindings,
    relationStarColumns,
    needsBinding,
  );
  const namedWindows = planNamedWindows(
    statement.windowDefinitions ?? [],
    relationBindings,
    outerScopes,
    needsBinding,
  );
  const boundItems = selectItems.map((item) => ({
    ...item,
    expression: resolveWindowReferences(
      bindExpression(item.expression, relationBindings, outerScopes, needsBinding),
      namedWindows,
    ),
  }));
  const boundOrderWindowExpressions = (statement.orderBy ?? [])
    .filter((item) => containsWindowFunction(item.expression))
    .map((item) => resolveWindowReferences(
      bindExpression(item.expression, relationBindings, outerScopes, needsBinding),
      namedWindows,
    ));
  const expressionSubqueries = await planExpressionSubqueries(
    [
      ...boundItems.map((item) => item.expression),
      ...boundOrderWindowExpressions,
      ...(statement.where === undefined ? [] : [statement.where]),
      ...(statement.groupBy ?? []),
      ...(statement.groupingSets?.flat() ?? []),
      ...(statement.having === undefined ? [] : [statement.having]),
      ...(statement.orderBy ?? []).map((item) => item.expression),
      ...relationExpressions(source),
    ],
    catalogs,
    session,
    ctes,
    context,
    [relationBindings, ...outerScopes],
  );
  const subqueryTypes = new Map(expressionSubqueries.map((subquery) => [
    subquery.queryKey,
    subquery.plan.outputColumns[0]?.type ?? 'unknown',
  ] as const));
  const expressionColumns = [
    ...(needsBinding
      ? relationBindings.flatMap((binding) => binding.columns.map((column) => ({
        name: column.key,
        type: column.type,
        nullable: true,
      })))
      : sourceColumns),
    ...outerScopes.flatMap((scope) => scope.flatMap((binding) => binding.columns.map((column) => ({
      name: column.key,
      type: column.type,
      nullable: true,
    })))),
  ];
  typeJoinConditions(source, expressionColumns, subqueryTypes);
  const projections: Projection[] = boundItems.map((item, index) => ({
    name: item.alias ?? expressionName(selectItems[index]!.expression, index),
    type: expressionType(item.expression, expressionColumns, subqueryTypes),
    expression: item.expression,
  }));
  if (statement.distinct) {
    for (const projection of projections) {
      if (!isComparableType(projection.type)) {
        throw new TrinoSqlError('TYPE_MISMATCH', `DISTINCT can only be applied to comparable types (actual: ${projection.type})`);
      }
    }
  }
  const simpleGroupBy = statement.groupingSets === undefined && statement.groupingElements === undefined
    ? (statement.groupBy ?? []).map((expression) => bindExpression(
      resolveOrdinal(expression, projections, 'GROUP BY'),
      relationBindings,
      outerScopes,
      needsBinding,
    ))
    : [];
  const resolvedGroupingElements = statement.groupingElements?.map((element): GroupingElement => {
    if (element.kind === 'auto') {
      const expressions = projections.map((projection) => projection.expression).filter((expression) => {
        if (containsAggregationForAutoGrouping(expression)) return false;
        if (containsWindowFunction(expression) || containsGroupingOperation(expression)) {
          throw new TrinoSqlError('EXPRESSION_NOT_SCALAR', 'GROUP BY AUTO expressions must be scalar');
        }
        return true;
      });
      return { kind: 'simple', sets: [expressions] };
    }
    const sets = element.sets.map((set) => {
      const expressions = set.map((expression) => {
        const resolved = element.kind === 'simple' ? resolveOrdinal(expression, projections, 'GROUP BY') : expression;
        const bound = bindExpression(resolved, relationBindings, outerScopes, needsBinding);
        if (element.kind !== 'simple' && bound.kind !== 'column') {
          throw new TrinoSqlError('INVALID_COLUMN_REFERENCE', 'GROUP BY expression must be a column reference');
        }
        return [expressionKey(bound), bound] as const;
      });
      return [...new Map(expressions).values()];
    });
    if (element.kind !== 'cube') return { ...element, sets };
    return {
      ...element,
      sets: [...new Map(sets.map((set) => [JSON.stringify(set.map(expressionKey).sort()), set] as const)).values()],
    };
  });
  if (resolvedGroupingElements !== undefined) validateGroupingElements(resolvedGroupingElements, session);
  const expandedGroupingSets = resolvedGroupingElements === undefined
    ? statement.groupingSets?.map((set) => set.map((expression) => bindExpression(expression, relationBindings, outerScopes, needsBinding)))
    : expandGroupingElements(resolvedGroupingElements);
  const groupingSets = expandedGroupingSets?.map((set) => [...new Map(
    set.map((expression) => [expressionKey(expression), expression] as const),
  ).values()]);
  const groupExpressions = [...simpleGroupBy, ...(groupingSets?.flat() ?? [])];
  const groupBy = [...new Map(groupExpressions.map((expression) => [expressionKey(expression), expression])).values()];
  for (const expression of groupBy) {
    const type = expressionType(expression, expressionColumns, subqueryTypes);
    if (!isComparableType(type)) {
      throw new TrinoSqlError('TYPE_MISMATCH', `${type} is not comparable, and therefore cannot be used in GROUP BY`);
    }
  }
  const distinctGroupingSets = statement.groupingSetsDistinct === true && groupingSets !== undefined
    ? [...new Map(groupingSets.map((set) => [
      JSON.stringify(set.map(expressionKey).sort()),
      set,
    ])).values()]
    : groupingSets;
  if (distinctGroupingSets !== undefined && distinctGroupingSets.length > maxGroupingSets(session)) {
    throw new Error(`GROUP BY has ${distinctGroupingSets.length} grouping sets, exceeding max_grouping_sets`);
  }
  const orderBy = (statement.orderBy ?? []).map((item) => ({
    ...item,
    expression: resolveWindowReferences(
      bindForJoin(
        resolveOutputReference(resolveOrdinal(item.expression, projections, 'ORDER BY'), projections),
        relationBindings,
        needsBinding,
        outerScopes,
      ),
      namedWindows,
    ),
  }));
  const having = statement.having === undefined
    ? undefined
    : bindExpression(statement.having, relationBindings, outerScopes, needsBinding);
  const filter = statement.where === undefined
    ? undefined
    : bindExpression(statement.where, relationBindings, outerScopes, needsBinding);
  if (filter !== undefined) expressionType(filter, expressionColumns, subqueryTypes);
  if (having !== undefined) expressionType(having, expressionColumns, subqueryTypes);
  const windowExpressions = collectWindowExpressions([
    ...projections.map((projection) => projection.expression),
    ...orderBy.map((item) => item.expression),
  ]);
  for (const expression of [
    ...groupBy,
    ...(filter === undefined ? [] : [filter]),
    ...(having === undefined ? [] : [having]),
    ...relationExpressions(source),
  ]) {
    if (containsWindowFunction(expression)) {
      throw new Error('Window functions are only allowed in SELECT and ORDER BY');
    }
  }
  for (const expression of [
    ...projections.map((projection) => projection.expression),
    ...orderBy.map((item) => item.expression),
  ]) {
    validateWindowNesting(expression);
  }
  for (const expression of windowExpressions) validateWindowFunction(expression, expressionColumns, subqueryTypes);
  for (const expression of [
    ...projections.map((projection) => projection.expression),
    ...groupBy,
    ...orderBy.map((item) => item.expression),
    ...(filter === undefined ? [] : [filter]),
    ...(having === undefined ? [] : [having]),
  ]) {
    bindExpression(expression, relationBindings, outerScopes);
  }
  const aggregateSpecs = collectAggregateSpecs([
    ...projections.map((projection) => projection.expression),
    ...(having === undefined ? [] : [having]),
    ...orderBy.map((item) => item.expression),
  ], expressionColumns, subqueryTypes);
  const aggregate = groupBy.length > 0
    || distinctGroupingSets !== undefined
    || having !== undefined
    || aggregateSpecs.length > 0;

  if (aggregate) {
    for (const expression of groupBy) {
      if (containsAggregate(expression)) throw new Error('GROUP BY expressions cannot contain aggregates');
    }
    for (const projection of projections) validateGrouping(projection.expression, groupBy);
    if (having !== undefined) validateGrouping(having, groupBy);
    for (const item of orderBy) validateGrouping(item.expression, groupBy);
    validateCorrelatedSubqueryGrouping(
      [
        ...projections.map((projection) => projection.expression),
        ...(having === undefined ? [] : [having]),
        ...orderBy.map((item) => item.expression),
      ],
      groupBy,
      relationBindings,
      expressionSubqueries,
    );
  }

  const groupingClausePresent = statement.groupBy !== undefined || statement.groupingSets !== undefined;
  validateGroupingFunctions(
    [
      ...projections.map((projection) => projection.expression),
      ...(having === undefined ? [] : [having]),
      ...orderBy.map((item) => item.expression),
    ],
    groupBy,
    groupingClausePresent,
    true,
  );
  validateGroupingFunctions(
    [
      ...(filter === undefined ? [] : [filter]),
      ...groupBy,
      ...relationExpressions(source),
    ],
    groupBy,
    groupingClausePresent,
    false,
  );
  const usesGroupingFunction = [
    ...projections.map((projection) => projection.expression),
    ...(having === undefined ? [] : [having]),
    ...orderBy.map((item) => item.expression),
  ].some(containsGroupingFunction);
  const plannedGroupingSets = distinctGroupingSets ?? (usesGroupingFunction ? [groupBy] : undefined);

  const sortItems: PlannedSortItem[] = [];
  const workerProjections = aggregate || needsBinding || windowExpressions.length > 0
    ? []
    : [...projections];

  for (const item of orderBy) {
    if (statement.distinct && !projections.some((projection) => expressionKey(projection.expression) === expressionKey(item.expression))) {
      throw new Error('ORDER BY expressions must appear in the SELECT list when DISTINCT is used');
    }
    const rowIndex = projections.length + sortItems.length;
    if (!aggregate && !needsBinding && windowExpressions.length === 0) {
      workerProjections.push({
        name: `_sort${sortItems.length}`,
        type: expressionType(item.expression, expressionColumns, subqueryTypes),
        expression: item.expression,
      });
    }
    sortItems.push({ ...item, rowIndex });
  }

  if (source.kind === 'scan' && !needsBinding) {
    // For a direct scan, workers use physical field names. Other plans bind
    // positional relation keys on the coordinator and retain their full layout.
    const names = new Set<string>();
    const collect = (expression: Expression): void => {
      if (expression.kind === 'column' && expression.outerDepth === undefined) {
        names.add(normalizeName(expression.parts.at(-1)!));
      }
      for (const child of expressionChildren(expression)) collect(child);
    };
    if (filter !== undefined) collect(filter);
    for (const projection of workerProjections) collect(projection.expression);
    for (const expression of groupBy) collect(expression);
    for (const aggregate of aggregateSpecs) collect(aggregate.expression);
    const keep = source.columns.map((column) => names.has(normalizeName(column.name)));
    source = {
      ...source,
      columns: source.columns.filter((_, index) => keep[index]),
      keys: source.keys.filter((_, index) => keep[index]),
    };
  }

  return {
    kind: 'select',
    ...(session.transactionId === undefined ? {} : { transactionId: session.transactionId }),
    joinDistributionType,
    joinMaxBroadcastTableSizeBytes,
    joinReorderingStrategy,
    maxReorderedJoins,
    source,
    requiresCoordinator: needsBinding,
    projections,
    workerProjections,
    inputColumns: sourceColumns,
    outputColumns: projections.map(({ name, type }) => ({ name, type })),
    anonymousColumns: selectItems.flatMap((item, index) =>
      item.anonymous === true || (item.alias === undefined && item.expression.kind !== 'column') ? [index] : []),
    aggregate,
    aggregateSpecs,
    groupBy,
    ...(plannedGroupingSets === undefined ? {} : { groupingSets: plannedGroupingSets }),
    sortItems,
    windowExpressions,
    expressionSubqueries,
    outerReferences: collectOuterReferences([
      ...projections.map((projection) => projection.expression),
      ...groupBy,
      ...orderBy.map((item) => item.expression),
      ...(filter === undefined ? [] : [filter]),
      ...(having === undefined ? [] : [having]),
      ...relationExpressions(source),
    ]),
    ...(filter === undefined ? {} : { filter }),
    ...(having === undefined ? {} : { having }),
    ...(statement.offset === undefined ? {} : { offset: statement.offset }),
    ...(statement.limit === undefined ? {} : { limit: statement.limit }),
    ...(statement.fetch === undefined ? {} : { fetch: statement.fetch }),
    distinct: statement.distinct,
  };
}

function typeJoinConditions(
  source: PlanSource,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  if (source.kind === 'sample') {
    typeJoinConditions(source.input, columns, subqueryTypes);
    return;
  }
  if (source.kind !== 'join') return;
  typeJoinConditions(source.left, columns, subqueryTypes);
  typeJoinConditions(source.right, columns, subqueryTypes);
  if (source.condition !== undefined) expressionType(source.condition, columns, subqueryTypes);
}

function sessionProperty(session: SessionContext, name: string, defaultValue: string): string {
  return Object.entries(session.properties)
    .find(([property]) => normalizeName(property) === normalizeName(name))?.[1] ?? defaultValue;
}

async function planExpressionSubqueries(
  expressions: readonly Expression[],
  catalogs: CatalogManager,
  session: SessionContext,
  ctes: CteScope,
  context: PlanningContext,
  outerScopes: OuterBindingScopes,
): Promise<readonly PlannedExpressionSubquery[]> {
  const queries = new Map<string, { readonly query: QueryStatement; mode: PlannedExpressionSubquery['mode'] }>();
  for (const expression of expressions) collectExpressionSubqueries(expression, queries);
  return Promise.all([...queries].map(async ([key, entry]) => {
    const plan = await planQuery(entry.query, catalogs, session, ctes, context, outerScopes);
    if (entry.mode !== 'exists' && plan.outputColumns.length !== 1) {
      throw new Error('A subquery used by IN or as a scalar expression must return exactly one column');
    }
    return { queryKey: key, plan, mode: entry.mode, correlated: queryPlanHasOuterReferences(plan) };
  }));
}

function queryPlanHasOuterReferences(plan: QueryPlan): boolean {
  return queryPlanNeedsOuterContext(plan, 0);
}

function queryPlanNeedsOuterContext(plan: QueryPlan, nestedQueryDepth: number): boolean {
  if (plan.kind === 'recursiveInput') return false;
  if (plan.kind === 'recursive') {
    return queryPlanNeedsOuterContext(plan.seed, nestedQueryDepth)
      || queryPlanNeedsOuterContext(plan.step, nestedQueryDepth);
  }
  if (plan.kind === 'setOperation') {
    return queryPlanNeedsOuterContext(plan.left, nestedQueryDepth)
      || queryPlanNeedsOuterContext(plan.right, nestedQueryDepth);
  }
  if (plan.kind === 'postProcess') return queryPlanNeedsOuterContext(plan.input, nestedQueryDepth);
  if (plan.kind === 'values') {
    return plan.outerReferences.some((reference) => reference.depth >= nestedQueryDepth)
      || plan.expressionSubqueries.some((subquery) =>
        queryPlanNeedsOuterContext(subquery.plan, nestedQueryDepth + 1));
  }
  if (plan.outerReferences.some((reference) => reference.depth >= nestedQueryDepth)) return true;
  return sourceNeedsOuterContext(plan.source, nestedQueryDepth)
    || plan.expressionSubqueries.some((subquery) =>
      queryPlanNeedsOuterContext(subquery.plan, nestedQueryDepth + 1));
}

function sourceNeedsOuterContext(source: PlanSource, nestedQueryDepth: number): boolean {
  if (source.kind === 'single' || source.kind === 'scan' || source.kind === 'unnest') return false;
  if (source.kind === 'sample') return sourceNeedsOuterContext(source.input, nestedQueryDepth);
  if (source.kind === 'matchRecognize') {
    return sourceNeedsOuterContext(source.input, nestedQueryDepth)
      || relationExpressions(source).some((expression) => collectOuterReferences([expression])
        .some((reference) => reference.depth >= nestedQueryDepth));
  }
  if (source.kind === 'tableFunction') {
    return source.arguments.some((argument) => argument.kind === 'scalar'
      ? collectOuterReferences([argument.expression]).some((reference) => reference.depth >= nestedQueryDepth)
      : argument.kind === 'table' && sourceNeedsOuterContext(argument.source, nestedQueryDepth));
  }
  if (source.kind === 'jsonTable') {
    return relationExpressions(source).some((expression) => collectOuterReferences([expression])
      .some((reference) => reference.depth >= nestedQueryDepth));
  }
  if (source.kind === 'subquery') {
    return source.lateral === true && queryPlanNeedsOuterContext(source.plan, nestedQueryDepth);
  }
  const rightNeedsOuterContext = source.right.kind === 'subquery' && source.right.lateral === true
    ? queryPlanNeedsOuterContext(source.right.plan, nestedQueryDepth + 1)
    : sourceNeedsOuterContext(source.right, nestedQueryDepth);
  return sourceNeedsOuterContext(source.left, nestedQueryDepth) || rightNeedsOuterContext;
}

function collectOuterReferences(expressions: readonly Expression[]): readonly OuterColumnReference[] {
  const references = new Map<string, OuterColumnReference>();
  const visit = (expression: Expression): void => {
    if (expression.kind === 'column') {
      if (expression.outerDepth !== undefined) {
        const key = expression.parts.at(-1);
        if (key !== undefined) {
          const reference = { depth: expression.outerDepth, key, type: expression.outerType ?? 'unknown' };
          references.set(`${reference.depth}:${reference.key}`, reference);
        }
      }
      return;
    }
    switch (expression.kind) {
      case 'binary':
      case 'isDistinctFrom':
        visit(expression.left);
        visit(expression.right);
        return;
      case 'between':
        visit(expression.value);
        visit(expression.lower);
        visit(expression.upper);
        return;
      case 'in':
        visit(expression.value);
        for (const value of expression.values) visit(value);
        return;
      case 'inSubquery':
        visit(expression.value);
        return;
      case 'quantifiedComparison':
        visit(expression.value);
        if (expression.source.kind === 'values') expression.source.values.forEach(visit);
        return;
      case 'like':
        visit(expression.value);
        visit(expression.pattern);
        if (expression.escape !== undefined) visit(expression.escape);
        return;
      case 'case':
        if (expression.operand !== undefined) visit(expression.operand);
        for (const branch of expression.branches) {
          visit(branch.condition);
          visit(branch.result);
        }
        if (expression.elseExpression !== undefined) visit(expression.elseExpression);
        return;
      case 'unary':
      case 'isNull':
        visit(expression.expression);
        return;
      case 'call':
        for (const argument of aggregateCallChildren(expression)) visit(argument);
        if (expression.over?.kind === 'specification') {
          for (const child of windowSpecificationExpressions(expression.over.specification)) visit(child);
        }
        return;
      default:
        return;
    }
  };
  for (const expression of expressions) visit(expression);
  return [...references.values()];
}

function collectExpressionSubqueries(
  expression: Expression,
  queries: Map<string, { readonly query: QueryStatement; mode: PlannedExpressionSubquery['mode'] }>,
): void {
  const addQuery = (query: QueryStatement, mode: PlannedExpressionSubquery['mode']): void => {
    const key = queryKey(query);
    const existing = queries.get(key);
    const rank = { exists: 0, scalar: 1, all: 2 } as const;
    queries.set(key, {
      query,
      mode: existing !== undefined && rank[existing.mode] > rank[mode] ? existing.mode : mode,
    });
  };
  switch (expression.kind) {
    case 'quantifiedComparison':
      collectExpressionSubqueries(expression.value, queries);
      if (expression.source.kind === 'query') addQuery(expression.source.query, 'all');
      else expression.source.values.forEach((value) => collectExpressionSubqueries(value, queries));
      return;
    case 'inSubquery':
      collectExpressionSubqueries(expression.value, queries);
      addQuery(expression.query, 'all');
      return;
    case 'existsSubquery':
      addQuery(expression.query, 'exists');
      return;
    case 'scalarSubquery':
      addQuery(expression.query, 'scalar');
      return;
    case 'binary':
    case 'isDistinctFrom':
      collectExpressionSubqueries(expression.left, queries);
      collectExpressionSubqueries(expression.right, queries);
      return;
    case 'between':
      collectExpressionSubqueries(expression.value, queries);
      collectExpressionSubqueries(expression.lower, queries);
      collectExpressionSubqueries(expression.upper, queries);
      return;
    case 'in':
      collectExpressionSubqueries(expression.value, queries);
      for (const value of expression.values) collectExpressionSubqueries(value, queries);
      return;
    case 'like':
      collectExpressionSubqueries(expression.value, queries);
      collectExpressionSubqueries(expression.pattern, queries);
      if (expression.escape !== undefined) collectExpressionSubqueries(expression.escape, queries);
      return;
    case 'case':
      if (expression.operand !== undefined) collectExpressionSubqueries(expression.operand, queries);
      for (const branch of expression.branches) {
        collectExpressionSubqueries(branch.condition, queries);
        collectExpressionSubqueries(branch.result, queries);
      }
      if (expression.elseExpression !== undefined) collectExpressionSubqueries(expression.elseExpression, queries);
      return;
    case 'unary':
    case 'isNull':
      collectExpressionSubqueries(expression.expression, queries);
      return;
    case 'call':
      for (const argument of aggregateCallChildren(expression)) collectExpressionSubqueries(argument, queries);
      if (expression.over?.kind === 'specification') {
        for (const child of windowSpecificationExpressions(expression.over.specification)) {
          collectExpressionSubqueries(child, queries);
        }
      }
      return;
    default:
      return;
  }
}

function relationExpressions(source: PlanSource): readonly Expression[] {
  if (source.kind === 'unnest') return source.expressions;
  if (source.kind === 'sample') return relationExpressions(source.input);
  if (source.kind === 'jsonTable') return jsonTableExpressions(source.specification);
  if (source.kind === 'matchRecognize') {
    return [
      ...relationExpressions(source.input),
      ...source.partitionBy,
      ...source.orderBy.map((item) => item.expression),
      ...source.measures.map((measure) => measure.expression),
      ...source.definitions.map((definition) => definition.condition),
    ];
  }
  if (source.kind === 'tableFunction') {
    return source.arguments.flatMap((argument) => argument.kind === 'scalar'
      ? [argument.expression]
      : argument.kind === 'table'
        ? [
          ...relationExpressions(argument.source),
          ...(argument.partitionBy ?? []),
          ...(argument.orderBy?.map((item) => item.expression) ?? []),
        ]
        : []);
  }
  if (source.kind !== 'join') return [];
  return [
    ...(source.condition === undefined ? [] : [source.condition]),
    ...relationExpressions(source.left),
    ...relationExpressions(source.right),
  ];
}

interface RelationColumnBinding {
  readonly name: string;
  readonly key: string;
  readonly type: TrinoType;
  readonly hidden?: boolean;
  readonly qualifiedOnly?: boolean;
  readonly anonymous?: true;
}

interface RelationBinding {
  readonly aliases: readonly string[];
  readonly columns: readonly RelationColumnBinding[];
}

interface ResolvedRelation {
  readonly source: RelationSource;
  readonly columns: readonly Column[];
  readonly bindings: readonly RelationBinding[];
  readonly starColumns: readonly RelationColumnBinding[];
}

async function resolveNearestRelation(
  relation: NearestReference,
  leftBindings: readonly RelationBinding[],
  catalogs: CatalogManager,
  session: SessionContext,
  context: PlanningContext,
  ctes: CteScope,
  outerScopes: OuterBindingScopes,
): Promise<ResolvedRelation> {
  // The FROM relation is independent of the left input. Only WHERE and MATCH can refer to it.
  const input = await resolveRelation(relation.input, catalogs, session, context, ctes, outerScopes);
  const scopes = [leftBindings, ...outerScopes];
  const match = bindExpression(relation.match, input.bindings, scopes);
  const where = relation.where === undefined ? undefined : bindExpression(relation.where, input.bindings, scopes);
  const expressions = [match, ...(where === undefined ? [] : [where])];
  if (expressions.some((expression) => containsAggregate(expression) || containsWindowFunction(expression)
    || containsGroupingFunction(expression))) {
    throw new TrinoSqlError('EXPRESSION_NOT_SCALAR', 'NEAREST predicates cannot contain aggregate, window, or grouping functions');
  }
  if (match.kind !== 'binary' || !['<', '<=', '>', '>='].includes(match.operator)) {
    throw new TrinoSqlError('NOT_SUPPORTED', 'NEAREST MATCH requires a comparison using <, <=, >, or >=');
  }

  const inputColumns = [...new Map(input.bindings.flatMap((binding) => binding.columns)
    .map((column) => [column.key, column] as const)).values()];
  const inputKeys = new Set(inputColumns.map((column) => column.key));
  const referencesInput = (expression: Expression): boolean =>
    expression.kind === 'column' && expression.outerDepth === undefined && inputKeys.has(expression.parts.at(-1) ?? '')
    || expressionChildren(expression).some(referencesInput);
  const leftIsInput = referencesInput(match.left);
  const rightIsInput = referencesInput(match.right);
  const candidate = leftIsInput ? match.left : match.right;
  if (leftIsInput === rightIsInput || collectOuterReferences([candidate]).length > 0) {
    throw new TrinoSqlError('NOT_SUPPORTED', 'NEAREST MATCH must compare a FROM expression with a non-FROM expression');
  }

  const expressionSubqueries = await planExpressionSubqueries(expressions, catalogs, session, ctes, context, [input.bindings, ...scopes]);
  if (expressionSubqueries.some((subquery) => subquery.correlated)) {
    throw new TrinoSqlError('NOT_SUPPORTED', 'Correlated subqueries are not supported in NEAREST predicates');
  }
  const subqueryTypes = new Map(expressionSubqueries.map((subquery) =>
    [subquery.queryKey, subquery.plan.outputColumns[0]?.type ?? 'unknown'] as const));
  const columns = inputColumns.map((column) => ({ name: column.key, type: column.type, nullable: true }));
  expressionType(match, columns, subqueryTypes);
  if (where !== undefined) {
    const type = expressionType(where, columns, subqueryTypes);
    if (type !== 'boolean' && type !== 'unknown') {
      throw new TrinoSqlError('TYPE_MISMATCH', `NEAREST WHERE must evaluate to boolean, got ${type}`);
    }
  }
  const candidateType = expressionType(candidate, columns, subqueryTypes);
  if (!isOrderableType(candidateType)) {
    throw new TrinoSqlError('TYPE_MISMATCH', `NEAREST MATCH requires an orderable type, got ${candidateType}`);
  }
  typeJoinConditions(input.source, columns, subqueryTypes);
  const filter: Expression = where === undefined ? match : { kind: 'binary', operator: 'AND', left: where, right: match };
  const projections: Projection[] = inputColumns.map((column) => ({
    name: column.name, type: column.type, expression: { kind: 'column', parts: [column.key] },
  }));
  const descending = leftIsInput ? match.operator.startsWith('<') : match.operator.startsWith('>');
  const plan: SelectPlan = {
    kind: 'select',
    ...(session.transactionId === undefined ? {} : { transactionId: session.transactionId }),
    source: input.source,
    requiresCoordinator: true,
    projections,
    workerProjections: [],
    inputColumns: columns,
    outputColumns: projections.map(({ name, type }) => ({ name, type })),
    aggregate: false,
    aggregateSpecs: [],
    groupBy: [],
    sortItems: [{ expression: candidate, direction: descending ? 'DESC' : 'ASC', nulls: 'LAST', rowIndex: projections.length }],
    windowExpressions: [],
    expressionSubqueries,
    outerReferences: collectOuterReferences([filter, candidate, ...relationExpressions(input.source)]),
    filter,
    limit: 1,
    distinct: false,
  };

  const relationIndex = context.nextRelation.value++;
  const keys = inputColumns.map((_column, index) => `__r${relationIndex}_c${index}`);
  const keyMap = new Map(inputColumns.map((column, index) => [column.key, keys[index]!]));
  const remap = (column: RelationColumnBinding): RelationColumnBinding => ({ ...column, key: keyMap.get(column.key)! });
  if (relation.columnAliases !== undefined && relation.columnAliases.length !== input.starColumns.length) {
    throw new Error(`NEAREST has ${input.starColumns.length} columns but ${relation.columnAliases.length} aliases were provided`);
  }
  const starColumns = input.starColumns.map((column, index) => ({
    ...remap(column), name: relation.columnAliases?.[index] ?? column.name,
  }));
  const bindings = relation.alias === undefined
    ? input.bindings.map((binding) => ({ ...binding, columns: binding.columns.map(remap) }))
    : [{ aliases: [relation.alias], columns: starColumns }];
  const outputColumns = inputColumns.map((column) => ({ name: column.name, type: column.type, nullable: true }));
  return {
    source: { kind: 'subquery', plan, relationIndex, keys, columns: outputColumns, lateral: true },
    columns: outputColumns.map((column, index) => ({ ...column, name: keys[index]! })),
    bindings,
    starColumns,
  };
}

function markUsingColumnsQualifiedOnly(
  bindings: readonly RelationBinding[],
  usingNames: readonly string[],
): readonly RelationBinding[] {
  return bindings.map((binding) => ({
    ...binding,
    columns: binding.columns.map((column) => usingNames.includes(normalizeName(column.name))
      ? { ...column, qualifiedOnly: true }
      : column),
  }));
}

async function resolvePivotRelation(
  relation: PivotReference,
  catalogs: CatalogManager,
  session: SessionContext,
  context: PlanningContext,
  ctes: CteScope,
  outerScopes: OuterBindingScopes,
  lateralScopes: OuterBindingScopes,
): Promise<ResolvedRelation> {
  if (relation.groupingElements?.some((element) => element.kind === 'auto')) {
    throw new TrinoSqlError('NOT_SUPPORTED', 'GROUP BY AUTO is not supported in PIVOT');
  }
  if (relation.pivotColumns.length === 0) throw new Error('PIVOT requires at least one pivot column');
  if (relation.aggregations.length === 0) throw new Error('PIVOT requires at least one aggregation');
  if (relation.valueGroups.length === 0) throw new Error('PIVOT requires at least one value');
  if (relation.aggregations.length > 1 && relation.aggregations.some((aggregation) => aggregation.alias === undefined)) {
    throw new Error('Each aggregation in a multi-aggregation PIVOT requires an alias');
  }
  for (const valueGroup of relation.valueGroups) {
    if (valueGroup.values.length !== relation.pivotColumns.length) {
      throw new Error(`PIVOT value has ${valueGroup.values.length} expressions but ${relation.pivotColumns.length} pivot columns were specified`);
    }
    for (const value of valueGroup.values) {
      if (containsPivotInputReference(value) || containsPivotSubquery(value)) {
        throw new Error('PIVOT values cannot reference input columns or contain subqueries');
      }
      if (containsNonDeterministicPivotValue(value)) {
        throw new Error('PIVOT values cannot contain non-deterministic functions');
      }
    }
  }
  for (const aggregation of relation.aggregations) {
    if (!containsAggregate(aggregation.expression)) {
      throw new Error('Each PIVOT aggregation must contain an aggregate function');
    }
    if (containsWindowFunction(aggregation.expression)) {
      throw new Error('Window functions are not allowed in PIVOT aggregations');
    }
    if (containsGroupingOperation(aggregation.expression)) {
      throw new Error('Grouping operations are not allowed in PIVOT aggregations');
    }
  }

  const groupingExpressions = [...new Map(
    [...(relation.groupBy ?? []), ...(relation.groupingSets?.flat() ?? [])]
      .map((expression) => [expressionKey(expression), expression] as const),
  ).values()];
  const items: SelectItem[] = groupingExpressions.map((expression, index) => ({
    expression,
    alias: expression.kind === 'column' && expression.quoted !== true
      ? expressionName(expression, index).toUpperCase() : expressionName(expression, index),
  }));

  for (const valueGroup of relation.valueGroups) {
    const pivotPredicates = relation.pivotColumns.map((column, index): Expression => ({
      kind: 'binary',
      operator: '=',
      left: column,
      right: valueGroup.values[index]!,
    }));
    const pivotFilter = pivotPredicates.slice(1).reduce<Expression>((combined, next) => ({
      kind: 'binary',
      operator: 'AND',
      left: combined,
      right: next,
    }), pivotPredicates[0]!);
    const valueName = valueGroup.alias ?? valueGroup.sqlText;
    for (const aggregation of relation.aggregations) {
      items.push({
        expression: scopePivotAggregates(aggregation.expression, pivotFilter),
        alias: aggregation.alias === undefined ? valueName : `${valueName}_${aggregation.alias}`,
      });
    }
  }

  const plan = await planSelect({
    kind: 'select',
    distinct: false,
    items,
    from: relation.input,
    ...(relation.groupBy === undefined ? {} : { groupBy: relation.groupBy }),
    ...(relation.groupingSets === undefined ? {} : { groupingSets: relation.groupingSets }),
    ...(relation.groupingElements === undefined ? {} : { groupingElements: relation.groupingElements }),
    ...(relation.groupingSetsDistinct === undefined ? {} : { groupingSetsDistinct: relation.groupingSetsDistinct }),
  }, catalogs, session, ctes, context, outerScopes, lateralScopes);
  return resolveSubquery(plan, relation.alias ?? 'pivot', relation.columnAliases, context);
}

function scopePivotAggregates(expression: Expression, pivotFilter: Expression): Expression {
  switch (expression.kind) {
    case 'call': {
      const mapped = mapAggregateCallChildren(expression, (child) => scopePivotAggregates(child, pivotFilter));
      if (expression.inlineFunctions === undefined && expression.over === undefined && isAggregateCallName(expression.name)) {
        return {
          ...mapped,
          aggregateFilter: mapped.aggregateFilter === undefined
            ? pivotFilter
            : { kind: 'binary', operator: 'AND', left: mapped.aggregateFilter, right: pivotFilter },
        };
      }
      return mapped;
    }
    case 'binary':
    case 'isDistinctFrom':
      return {
        ...expression,
        left: scopePivotAggregates(expression.left, pivotFilter),
        right: scopePivotAggregates(expression.right, pivotFilter),
      };
    case 'between':
      return {
        ...expression,
        value: scopePivotAggregates(expression.value, pivotFilter),
        lower: scopePivotAggregates(expression.lower, pivotFilter),
        upper: scopePivotAggregates(expression.upper, pivotFilter),
      };
    case 'in':
      return {
        ...expression,
        value: scopePivotAggregates(expression.value, pivotFilter),
        values: expression.values.map((value) => scopePivotAggregates(value, pivotFilter)),
      };
    case 'inSubquery':
      return { ...expression, value: scopePivotAggregates(expression.value, pivotFilter) };
    case 'quantifiedComparison':
      return {
        ...expression,
        value: scopePivotAggregates(expression.value, pivotFilter),
        ...(expression.source.kind === 'values' ? {
          source: { kind: 'values', values: expression.source.values.map((value) => scopePivotAggregates(value, pivotFilter)) },
        } : {}),
      };
    case 'like':
      return {
        ...expression,
        value: scopePivotAggregates(expression.value, pivotFilter),
        pattern: scopePivotAggregates(expression.pattern, pivotFilter),
        ...(expression.escape === undefined ? {} : { escape: scopePivotAggregates(expression.escape, pivotFilter) }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : { operand: scopePivotAggregates(expression.operand, pivotFilter) }),
        branches: expression.branches.map((branch) => ({
          condition: scopePivotAggregates(branch.condition, pivotFilter),
          result: scopePivotAggregates(branch.result, pivotFilter),
        })),
        ...(expression.elseExpression === undefined ? {} : { elseExpression: scopePivotAggregates(expression.elseExpression, pivotFilter) }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: scopePivotAggregates(expression.expression, pivotFilter) };
    default:
      return expression;
  }
}

function containsPivotInputReference(expression: Expression): boolean {
  return expression.kind === 'column' || expressionChildren(expression).some(containsPivotInputReference);
}

function containsPivotSubquery(expression: Expression): boolean {
  if (expression.kind === 'existsSubquery' || expression.kind === 'scalarSubquery' || expression.kind === 'inSubquery'
    || expression.kind === 'quantifiedComparison' && expression.source.kind === 'query') return true;
  return expressionChildren(expression).some(containsPivotSubquery);
}

function containsNonDeterministicPivotValue(expression: Expression): boolean {
  if (expression.kind === 'call' && ['rand', 'random', 'uuid'].includes(expression.name.toLowerCase())) return true;
  return expressionChildren(expression).some(containsNonDeterministicPivotValue);
}

function containsGroupingOperation(expression: Expression): boolean {
  if (expression.kind === 'call' && expression.name.toLowerCase() === 'grouping') return true;
  return expressionChildren(expression).some(containsGroupingOperation);
}

function containsAggregationForAutoGrouping(expression: Expression): boolean {
  if (expression.kind === 'call' && expression.inlineFunctions === undefined && isAggregateCallName(expression.name)) return true;
  return expressionChildren(expression).some(containsAggregationForAutoGrouping);
}

async function resolveMatchRecognizeRelation(
  relation: MatchRecognizeReference,
  catalogs: CatalogManager,
  session: SessionContext,
  context: PlanningContext,
  ctes: CteScope,
  outerScopes: OuterBindingScopes,
  lateralScopes: OuterBindingScopes,
): Promise<ResolvedRelation> {
  const input = await resolveRelation(relation.input, catalogs, session, context, ctes, outerScopes, lateralScopes);
  const inputBindings = input.bindings;
  const inputColumns = input.columns;
  const variables = collectPatternVariables(relation.pattern);
  const normalizedVariables = new Set([...variables].map(normalizeName));
  if (relation.rowsPerMatch === 'ALL' && relation.emptyRows === 'WITH_UNMATCHED'
    && containsPatternExclusion(relation.pattern)) {
    throw new Error('Pattern exclusions cannot be combined with ALL ROWS PER MATCH WITH UNMATCHED ROWS');
  }
  const subsetNames = new Set<string>();
  for (const subset of relation.subsets) {
    const normalized = normalizeName(subset.name);
    if (normalizedVariables.has(normalized) || subsetNames.has(normalized)) {
      throw new Error(`MATCH_RECOGNIZE subset ${subset.name} conflicts with another pattern name`);
    }
    subsetNames.add(normalized);
    if (subset.variables.length === 0) throw new Error(`MATCH_RECOGNIZE subset ${subset.name} must contain at least one variable`);
    const members = new Set<string>();
    for (const variable of subset.variables) {
      const member = normalizeName(variable);
      if (!normalizedVariables.has(member)) throw new Error(`Pattern variable ${variable} in SUBSET ${subset.name} is not used in PATTERN`);
      if (members.has(member)) throw new Error(`Pattern variable ${variable} occurs more than once in SUBSET ${subset.name}`);
      members.add(member);
    }
  }
  const validPatternNames = new Set([...normalizedVariables, ...subsetNames]);
  const definitionNames = new Set<string>();
  const definitions = relation.definitions.map((definition) => {
    const name = normalizeName(definition.variable);
    if (!normalizedVariables.has(name)) throw new Error(`Pattern variable ${definition.variable} in DEFINE is not used in PATTERN`);
    if (definitionNames.has(name)) throw new Error(`Pattern variable ${definition.variable} is defined more than once`);
    definitionNames.add(name);
    if (containsWindowFunction(definition.condition)) throw new Error('Window functions are not allowed in MATCH_RECOGNIZE DEFINE');
    const boundCondition = bindMatchRecognizeExpression(definition.condition, inputBindings, outerScopes, validPatternNames, context.nextRelation.value);
    const conditionType = matchRecognizeExpressionType(boundCondition, inputColumns);
    if (conditionType !== 'boolean' && conditionType !== 'unknown') {
      throw new Error(`MATCH_RECOGNIZE DEFINE condition for ${definition.variable} must be BOOLEAN, got ${conditionType}`);
    }
    return {
      variable: definition.variable,
      condition: boundCondition,
    };
  });
  if (relation.skip.kind === 'VARIABLE' && !validPatternNames.has(normalizeName(relation.skip.variable))) {
    throw new Error(`Pattern variable ${relation.skip.variable} in AFTER MATCH SKIP is not used in PATTERN or SUBSET`);
  }

  const partitionBy = relation.partitionBy.map((expression) => bindExpression(expression, inputBindings, outerScopes, true));
  const orderBy = relation.orderBy.map((item, rowIndex) => ({
    ...item,
    expression: bindExpression(item.expression, inputBindings, outerScopes, true),
    rowIndex,
  }));
  const measures: MatchRecognizeMeasureSource[] = relation.measures.map((measure) => {
    if (containsWindowFunction(measure.expression)) throw new Error('Window functions are not allowed in MATCH_RECOGNIZE MEASURES');
    const expression = bindMatchRecognizeExpression(measure.expression, inputBindings, outerScopes, validPatternNames, context.nextRelation.value);
    return {
      expression,
      name: measure.name,
      semantics: measure.semantics,
      type: matchRecognizeExpressionType(expression, inputColumns),
    };
  });

  const inputNameByKey = new Map(inputBindings.flatMap((binding) => binding.columns.map((column) => [column.key, column.name] as const)));
  const output: MatchRecognizeOutputColumn[] = [];
  const addExpression = (expression: Expression): void => {
    output.push({
      kind: 'expression',
      expression,
      name: expression.kind === 'column'
        ? inputNameByKey.get(expression.parts.at(-1) ?? '') ?? expressionName(expression, output.length)
        : expressionName(expression, output.length),
      type: expressionType(expression, inputColumns),
    });
  };
  partitionBy.forEach(addExpression);
  const partitionExpressionKeys = new Set(partitionBy.map(expressionKey));
  const selectedInputKeys = new Set(partitionBy.flatMap((expression) => expression.kind === 'column'
    ? [expression.parts.at(-1)!]
    : []));
  if (relation.rowsPerMatch === 'ALL') {
    for (const item of orderBy) {
      if (partitionExpressionKeys.has(expressionKey(item.expression))) continue;
      addExpression(item.expression);
      if (item.expression.kind === 'column') selectedInputKeys.add(item.expression.parts.at(-1)!);
    }
  }
  measures.forEach((measure, measureIndex) => output.push({
    kind: 'measure',
    measureIndex,
    name: measure.name,
    type: measure.type,
  }));
  if (relation.rowsPerMatch === 'ALL') {
    for (const column of input.starColumns) {
      if (column.hidden === true || selectedInputKeys.has(column.key)) continue;
      output.push({ kind: 'input', inputKey: column.key, name: column.name, type: column.type });
    }
  }

  if (relation.columnAliases !== undefined && relation.columnAliases.length !== output.length) {
    throw new Error(`MATCH_RECOGNIZE has ${output.length} columns but ${relation.columnAliases.length} aliases were provided`);
  }
  const outputNames = output.map((column, index) => relation.columnAliases?.[index] ?? column.name);
  if (new Set(outputNames.map(normalizeName)).size !== outputNames.length) {
    throw new Error('MATCH_RECOGNIZE output column names must be unique');
  }
  const relationIndex = context.nextRelation.value++;
  const keys = output.map((_column, index) => `__r${relationIndex}_c${index}`);
  const columns = output.map((column, index) => ({ name: keys[index]!, type: column.type, nullable: true }));
  const alias = relation.alias ?? input.bindings[0]?.aliases[0] ?? 'match_recognize';
  const binding: RelationBinding = {
    aliases: [alias],
    columns: output.map((column, index) => ({ name: outputNames[index]!, key: keys[index]!, type: column.type })),
  };
  const source: MatchRecognizeSource = {
    kind: 'matchRecognize',
    relationIndex,
    input: input.source,
    inputColumns,
    inputKeys: inputColumns.map((column) => column.name),
    partitionBy,
    orderBy,
    measures,
    rowsPerMatch: relation.rowsPerMatch,
    emptyRows: relation.emptyRows,
    skip: relation.skip,
    pattern: relation.pattern,
    subsets: relation.subsets,
    definitions,
    output,
    keys,
    columns,
  };
  return {
    source,
    columns,
    bindings: [binding],
    starColumns: binding.columns,
  };
}

function collectPatternVariables(pattern: RowPattern, variables = new Set<string>()): Set<string> {
  switch (pattern.kind) {
    case 'variable':
      variables.add(pattern.name);
      break;
    case 'concat':
      pattern.patterns.forEach((child) => collectPatternVariables(child, variables));
      break;
    case 'alternation':
      pattern.alternatives.forEach((child) => collectPatternVariables(child, variables));
      break;
    case 'permute':
      pattern.patterns.forEach((child) => collectPatternVariables(child, variables));
      break;
    case 'repeat':
    case 'exclude':
      collectPatternVariables(pattern.pattern, variables);
      break;
    default:
      break;
  }
  return variables;
}

function containsPatternExclusion(pattern: RowPattern): boolean {
  switch (pattern.kind) {
    case 'exclude': return true;
    case 'concat':
    case 'permute': return pattern.patterns.some(containsPatternExclusion);
    case 'alternation': return pattern.alternatives.some(containsPatternExclusion);
    case 'repeat': return containsPatternExclusion(pattern.pattern);
    default: return false;
  }
}

function mapExpressionTree(expression: Expression, mapColumn: (column: Extract<Expression, { readonly kind: 'column' }>) => Expression): Expression {
  switch (expression.kind) {
    case 'column':
      return mapColumn(expression);
    case 'binary':
    case 'isDistinctFrom':
      return { ...expression, left: mapExpressionTree(expression.left, mapColumn), right: mapExpressionTree(expression.right, mapColumn) };
    case 'between':
      return { ...expression, value: mapExpressionTree(expression.value, mapColumn), lower: mapExpressionTree(expression.lower, mapColumn), upper: mapExpressionTree(expression.upper, mapColumn) };
    case 'in':
      return { ...expression, value: mapExpressionTree(expression.value, mapColumn), values: expression.values.map((value) => mapExpressionTree(value, mapColumn)) };
    case 'inSubquery':
      return { ...expression, value: mapExpressionTree(expression.value, mapColumn) };
    case 'quantifiedComparison':
      return { ...expression, value: mapExpressionTree(expression.value, mapColumn), ...(expression.source.kind === 'values' ? { source: { kind: 'values', values: expression.source.values.map((value) => mapExpressionTree(value, mapColumn)) } } : {}) };
    case 'like':
      return { ...expression, value: mapExpressionTree(expression.value, mapColumn), pattern: mapExpressionTree(expression.pattern, mapColumn), ...(expression.escape === undefined ? {} : { escape: mapExpressionTree(expression.escape, mapColumn) }) };
    case 'case':
      return { ...expression, ...(expression.operand === undefined ? {} : { operand: mapExpressionTree(expression.operand, mapColumn) }), branches: expression.branches.map((branch) => ({ condition: mapExpressionTree(branch.condition, mapColumn), result: mapExpressionTree(branch.result, mapColumn) })), ...(expression.elseExpression === undefined ? {} : { elseExpression: mapExpressionTree(expression.elseExpression, mapColumn) }) };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: mapExpressionTree(expression.expression, mapColumn) };
    case 'call': {
      const mapped = mapAggregateCallChildren(expression, (child) => mapExpressionTree(child, mapColumn));
      const classifierVariable = expression.name.toLowerCase() === 'classifier' ? expression.arguments[0] : undefined;
      if (classifierVariable?.kind === 'column' && classifierVariable.parts.length === 1) {
        return {
          ...mapped,
          arguments: [
            { kind: 'literal', value: classifierVariable.parts[0]! },
            ...mapped.arguments.slice(1),
          ],
        };
      }
      return mapped;
    }
    default:
      return expression;
  }
}

function bindMatchRecognizeExpression(
  expression: Expression,
  bindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
  patternNames: ReadonlySet<string>,
  relationIndex: number,
): Expression {
  const references = new Map<string, { readonly variable: string; readonly inputKey: string }>();
  const columns: RelationColumnBinding[] = [];
  let nextReference = 0;
  const unqualified = mapExpressionTree(expression, (column) => {
    if (column.parts.length < 2) return column;
    const variable = column.parts.at(-2)!;
    if (!patternNames.has(normalizeName(variable))) {
      throw new Error(`Column qualifier ${variable} in MATCH_RECOGNIZE must name a pattern variable or subset`);
    }
    const name = column.parts.at(-1)!;
    const matches = bindings.flatMap((binding) => binding.columns.filter((candidate) => normalizeName(candidate.name) === normalizeName(name)));
    if (matches.length !== 1) {
      throw new Error(matches.length === 0
        ? `Column ${name} cannot be resolved in MATCH_RECOGNIZE`
        : `Column ${name} is ambiguous in MATCH_RECOGNIZE`);
    }
    const token = `__mr${relationIndex}_ref${nextReference++}`;
    columns.push({ name: token, key: token, type: matches[0]!.type });
    references.set(token, { variable, inputKey: matches[0]!.key });
    return { ...column, parts: [token] };
  });
  const temporaryBindings = columns.length === 0 ? bindings : [...bindings, { aliases: [], columns }];
  const bound = bindExpression(unqualified, temporaryBindings, outerScopes, true);
  return mapExpressionTree(bound, (column) => {
    const reference = references.get(column.parts.at(-1) ?? '');
    return reference === undefined ? column : { kind: 'column', parts: [reference.variable, reference.inputKey] };
  });
}

function matchRecognizeExpressionType(expression: Expression, columns: readonly Column[]): TrinoType {
  const typeExpression = (current: Expression): Expression => {
    if (current.kind === 'call') {
      const name = current.name.toLowerCase();
      if (name === 'classifier') return { kind: 'literal', value: '' };
      if (name === 'match_number') return { kind: 'literal', value: 1n };
      if (['first', 'last', 'prev', 'next'].includes(name)) return typeExpression(current.arguments[0] ?? { kind: 'literal', value: null });
      return mapAggregateCallChildren(current, typeExpression);
    }
    switch (current.kind) {
      case 'binary':
      case 'isDistinctFrom':
        return { ...current, left: typeExpression(current.left), right: typeExpression(current.right) };
      case 'between':
        return { ...current, value: typeExpression(current.value), lower: typeExpression(current.lower), upper: typeExpression(current.upper) };
      case 'in':
        return { ...current, value: typeExpression(current.value), values: current.values.map(typeExpression) };
      case 'inSubquery':
        return { ...current, value: typeExpression(current.value) };
      case 'quantifiedComparison':
        return { ...current, value: typeExpression(current.value), ...(current.source.kind === 'values' ? { source: { kind: 'values', values: current.source.values.map(typeExpression) } } : {}) };
      case 'like':
        return { ...current, value: typeExpression(current.value), pattern: typeExpression(current.pattern), ...(current.escape === undefined ? {} : { escape: typeExpression(current.escape) }) };
      case 'case':
        return { ...current, ...(current.operand === undefined ? {} : { operand: typeExpression(current.operand) }), branches: current.branches.map((branch) => ({ condition: typeExpression(branch.condition), result: typeExpression(branch.result) })), ...(current.elseExpression === undefined ? {} : { elseExpression: typeExpression(current.elseExpression) }) };
      case 'unary':
      case 'isNull':
        return { ...current, expression: typeExpression(current.expression) };
      default:
        return current;
    }
  };
  return expressionType(typeExpression(expression), columns);
}

async function resolveRelation(
  relation: FromRelation,
  catalogs: CatalogManager,
  session: SessionContext,
  context: PlanningContext,
  ctes: CteScope,
  outerScopes: OuterBindingScopes,
  lateralScopes: OuterBindingScopes = [],
): Promise<ResolvedRelation> {
  if (relation.kind === 'sample') {
    const hasReference = (expression: Expression): boolean =>
      expression.kind === 'column' || expression.kind === 'scalarSubquery' || expression.kind === 'existsSubquery'
      || expression.kind === 'inSubquery' || expression.kind === 'quantifiedComparison' && expression.source.kind === 'query'
      || expressionChildren(expression).some(hasReference);
    if (hasReference(relation.percentage)) {
      throw new TrinoSqlError('EXPRESSION_NOT_CONSTANT', 'Sample percentage cannot contain column references');
    }
    const type = expressionType(relation.percentage, []);
    if (type === 'unknown') throw new TrinoSqlError('INVALID_ARGUMENTS', 'Sample percentage cannot be NULL');
    if (!isIntegerType(type) && type !== 'real' && type !== 'double' && type !== 'number'
      && decimalTypeParameters(type) === undefined) {
      throw new TrinoSqlError('TYPE_MISMATCH', 'Sample percentage should be a numeric expression');
    }
    const value = evaluate({
      kind: 'call', name: 'cast', arguments: [relation.percentage], castType: 'double', resolvedCastSourceType: type,
    }, {}, context.evaluationContext);
    if (value === null) throw new TrinoSqlError('INVALID_ARGUMENTS', 'Sample percentage cannot be NULL');
    if (typeof value !== 'number' || Number.isNaN(value)) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'sample ratio must be greater than or equal to 0');
    }
    if (value < 0 || value > 100) {
      throw new TrinoSqlError('NUMERIC_VALUE_OUT_OF_RANGE', value < 0
        ? 'Sample percentage must be greater than or equal to 0'
        : 'Sample percentage must be less than or equal to 100');
    }
    const input = await resolveRelation(relation.input, catalogs, session, context, ctes, outerScopes, lateralScopes);
    return { ...input, source: { kind: 'sample', input: input.source, method: relation.method, ratio: value / 100 } };
  }
  if (relation.kind === 'nearest') {
    throw new TrinoSqlError('NOT_SUPPORTED', 'NEAREST is only supported on the right side of a cross, inner, or left join');
  }
  if (relation.kind === 'matchRecognize') {
    return resolveMatchRecognizeRelation(relation, catalogs, session, context, ctes, outerScopes, lateralScopes);
  }
  if (relation.kind === 'pivot') {
    return resolvePivotRelation(relation, catalogs, session, context, ctes, outerScopes, lateralScopes);
  }
  if (relation.kind === 'tableFunction') {
    return resolveTableFunctionRelation(
      relation, catalogs, session, context, ctes, [], outerScopes, lateralScopes,
    );
  }
  if (relation.kind === 'join') {
    const left = await resolveRelation(relation.left, catalogs, session, context, ctes, outerScopes, lateralScopes);
    if (relation.right.kind === 'nearest') {
      if (relation.natural || relation.using !== undefined) {
        throw new TrinoSqlError('NOT_SUPPORTED', 'JOIN USING or NATURAL JOIN involving NEAREST is not supported');
      }
      if ((relation.type === 'INNER' || relation.type === 'LEFT')
        && (relation.condition?.kind !== 'literal' || relation.condition.value !== true)) {
        throw new TrinoSqlError('NOT_SUPPORTED', `${relation.type} JOIN involving NEAREST requires ON TRUE`);
      }
    }
    const right = relation.right.kind === 'nearest'
      ? await resolveNearestRelation(
        relation.right, left.bindings, catalogs, session, context, ctes, [...lateralScopes, ...outerScopes],
      )
      : relation.right.kind === 'unnest'
      ? resolveUnnestRelation(relation.right, left.bindings, outerScopes, context)
      : relation.right.kind === 'jsonTable'
        ? resolveJsonTableRelation(relation.right, left.bindings, outerScopes, context)
      : relation.right.kind === 'tableFunction'
        ? await resolveTableFunctionRelation(
          relation.right, catalogs, session, context, ctes, left.bindings, outerScopes, lateralScopes,
        )
      : relation.right.kind === 'subquery' && relation.right.lateral === true
        ? await resolveLateralSubquery(
          relation.right,
          left.bindings,
          catalogs,
          session,
          context,
          ctes,
          [...lateralScopes, ...outerScopes],
        )
      : await resolveRelation(
        relation.right,
        catalogs,
        session,
        context,
        ctes,
        outerScopes,
        [left.bindings, ...lateralScopes],
      );
    if (relation.right.kind === 'nearest' && (relation.type === 'RIGHT' || relation.type === 'FULL')) {
      const plan = right.source.kind === 'subquery' ? right.source.plan : undefined;
      if (plan?.kind === 'select' && plan.outerReferences.some((reference) => reference.depth === 0)) {
        throw new TrinoSqlError('INVALID_COLUMN_REFERENCE', `LATERAL reference not allowed in ${relation.type} JOIN`);
      }
      throw new TrinoSqlError('NOT_SUPPORTED', `${relation.type} JOIN involving NEAREST is not supported`);
    }
    if (relation.right.kind === 'unnest' && (relation.type === 'RIGHT' || relation.type === 'FULL')) {
      throw new Error(`${relation.type} JOIN UNNEST is not supported`);
    }
    if (relation.right.kind === 'unnest' && relation.type === 'LEFT'
      && (relation.condition?.kind !== 'literal' || relation.condition.value !== true)) {
      throw new Error('LEFT JOIN UNNEST requires ON TRUE');
    }
    if (relationContainsLateral(relation.right)) {
      if (relation.type === 'RIGHT') throw new Error('RIGHT JOIN LATERAL is not supported');
      if (relation.type === 'FULL'
        && (relation.condition?.kind !== 'literal' || relation.condition.value !== true)) {
        throw new Error('FULL JOIN LATERAL requires ON TRUE');
      }
    }
    if (relation.natural && relation.using !== undefined) {
      throw new Error('NATURAL JOIN cannot also specify USING');
    }
    if (relation.condition !== undefined && (relation.natural || relation.using !== undefined)) {
      throw new Error('JOIN cannot combine ON with NATURAL or USING');
    }
    if (relation.type === 'CROSS' && (relation.natural || relation.using !== undefined)) {
      throw new Error('CROSS JOIN cannot use NATURAL or USING');
    }
    const naturalNames = relation.natural
      ? left.starColumns
        .filter((column) => column.hidden !== true
          && right.starColumns.some((candidate) => candidate.hidden !== true
            && normalizeName(candidate.name) === normalizeName(column.name)))
        .map((column) => column.name)
      : [];
    const usingNames = relation.natural ? [...new Set(naturalNames.map(normalizeName))]
      .map((key) => naturalNames.find((name) => normalizeName(name) === key)!)
      : relation.using ?? [];
    const normalizedUsingNames = usingNames.map(normalizeName);
    if (new Set(normalizedUsingNames).size !== normalizedUsingNames.length) {
      throw new Error('JOIN USING cannot name a column more than once');
    }
    const mergedColumns: RelationColumnBinding[] = [];
    const usingColumns: JoinUsingColumn[] = [];
    const predicates: Expression[] = [];
    const joinIndex = context.nextRelation.value++;
    for (const [index, name] of usingNames.entries()) {
      const leftMatches = left.starColumns.filter((column) => column.hidden !== true
        && normalizeName(column.name) === normalizeName(name));
      const rightMatches = right.starColumns.filter((column) => column.hidden !== true
        && normalizeName(column.name) === normalizeName(name));
      if (leftMatches.length !== 1 || rightMatches.length !== 1) {
        throw new Error(`USING column ${name} must resolve to one column on each side of the join`);
      }
      const leftColumn = leftMatches[0]!;
      const rightColumn = rightMatches[0]!;
      const type = commonSetType(leftColumn.type, rightColumn.type, 'JOIN USING');
      const key = `__j${joinIndex}_c${index}`;
      mergedColumns.push({ name: leftColumn.name, key, type });
      usingColumns.push({ key, leftKey: leftColumn.key, rightKey: rightColumn.key, type });
      predicates.push({
        kind: 'binary',
        operator: '=',
        left: { kind: 'column', parts: [leftColumn.key] },
        right: { kind: 'column', parts: [rightColumn.key] },
      });
    }
    const rawBindings = [...left.bindings, ...right.bindings];
    const bindings = usingNames.length === 0
      ? rawBindings
      : [
        ...markUsingColumnsQualifiedOnly(left.bindings, normalizedUsingNames),
        ...markUsingColumnsQualifiedOnly(right.bindings, normalizedUsingNames),
        { aliases: [], columns: mergedColumns },
      ];
    const predicate = predicates.reduce<Expression | undefined>((combined, next) => combined === undefined
      ? next
      : { kind: 'binary', operator: 'AND', left: combined, right: next }, undefined);
    const condition = relation.condition === undefined
      ? (predicate === undefined ? undefined : bindExpression(predicate, bindings, outerScopes))
      : bindExpression(relation.condition, bindings, outerScopes);
    const starColumns = usingNames.length === 0
      ? [...left.starColumns, ...right.starColumns]
      : [
        ...mergedColumns,
        ...left.starColumns.filter((column) => !normalizedUsingNames.includes(normalizeName(column.name))),
        ...right.starColumns.filter((column) => !normalizedUsingNames.includes(normalizeName(column.name))),
      ];
    return {
      source: {
        kind: 'join',
        joinType: relation.type,
        left: left.source,
        right: right.source,
        ...((relation.right.kind === 'join' || relation.right.kind === 'matchRecognize' || relation.right.kind === 'sample') && sourceNeedsOuterContext(right.source, 0)
          ? { rightNeedsOuterContext: true }
          : {}),
        ...(condition === undefined ? {} : { condition }),
        ...(usingColumns.length === 0 ? {} : { usingColumns }),
      },
      columns: bindings.flatMap((binding) => binding.columns.map((column) => ({
        name: column.key,
        type: column.type,
        nullable: true,
        ...(column.hidden === true ? { hidden: true } : {}),
      }))),
      bindings,
      starColumns,
    };
  }

  if (relation.kind === 'unnest') return resolveUnnestRelation(relation, [], outerScopes, context);
  if (relation.kind === 'jsonTable') return resolveJsonTableRelation(relation, [], outerScopes, context);

  if (relation.kind === 'subquery') {
    const plan = await planQuery(
      relation.query,
      catalogs,
      session,
      ctes,
      context,
    relation.lateral === true ? [...lateralScopes, ...outerScopes] : [],
    );
    return resolveSubquery(plan, relation.alias, relation.columnAliases, context, relation.lateral === true);
  }

  if (relation.parts.length === 1) {
    const cte = ctes.get(normalizeName(relation.parts[0] ?? ''));
    if (cte !== undefined) {
      if (relation.version !== undefined || relation.timestamp !== undefined) {
        throw new Error('Time travel is only supported for connector tables');
      }
      if (cte.invalidReason !== undefined) throw new Error(cte.invalidReason);
      let plan = cte.plan;
      if (plan !== undefined) {
        if (cte.recursiveReferenceCount !== undefined) cte.recursiveReferenceCount.value++;
      } else {
        if (cte.query === undefined || cte.visible === undefined) throw new Error('WITH query definition is incomplete');
        plan = cte.recursive === true
          ? await planRecursiveCte(cte, relation.parts[0]!, catalogs, session, context)
          : await planQuery(cte.query, catalogs, session, cte.visible, context, []);
      }
      return resolveSubquery(plan, relation.alias ?? relation.parts[0]!, relation.columnAliases ?? cte.columnAliases, context);
    }
  }

  const resolved = resolveTable(relation.parts, catalogs, session);
  const connectorSession = toConnectorSession(session, resolved.catalog, resolved.schema);
  const privilegeCheckBypassed = session.bypassObjectPrivileges?.some((target) =>
    normalizeName(target.catalog) === normalizeName(resolved.catalog)
    && normalizeName(target.schema) === normalizeName(resolved.schema)
    && normalizeName(target.table) === normalizeName(resolved.table)) === true;
  if (!privilegeCheckBypassed) {
    await resolved.connector.checkCanAccess?.({ kind: 'TABLE', schema: resolved.schema, table: resolved.table }, 'SELECT', connectorSession);
  }
  const view = await resolved.connector.getView?.(resolved.schema, resolved.table, connectorSession);
  let inlineView = view;
  if (inlineView === undefined) {
    const materializedView = await resolved.connector.getMaterializedView?.(
      resolved.schema,
      resolved.table,
      connectorSession,
    );
    if (materializedView?.gracePeriod !== undefined) {
      const isMaterializedViewStale = resolved.connector.isMaterializedViewStale;
      if (isMaterializedViewStale === undefined) {
        throw new Error(`Connector ${resolved.catalog} does not support materialized view staleness checks`);
      }
      const stale = await isMaterializedViewStale.call(
        resolved.connector,
        resolved.schema,
        resolved.table,
        connectorSession,
      );
      if (stale) {
        if (materializedView.staleBehavior === 'FAIL') {
          throw new Error(`Materialized view ${resolved.catalog}.${resolved.schema}.${resolved.table} is stale`);
        }
        inlineView = materializedView;
      }
    }
  }
  if (inlineView !== undefined) {
    if (relation.version !== undefined || relation.timestamp !== undefined) {
      throw new Error('Time travel is not supported for views');
    }
    const viewKey = `${normalizeName(resolved.catalog)}.${normalizeName(resolved.schema)}.${normalizeName(resolved.table)}`;
    if (context.activeViews.has(viewKey)) throw new Error(`View ${resolved.catalog}.${resolved.schema}.${resolved.table} is recursive`);
    context.activeViews.add(viewKey);
    try {
      const { catalog: _catalog, schema: _schema, ...sessionDefaults } = session;
      const viewSession: SessionContext = {
        ...sessionDefaults,
        ...(inlineView.catalog === undefined ? {} : { catalog: inlineView.catalog }),
        ...(inlineView.schema === undefined ? {} : { schema: inlineView.schema }),
      };
      const plan = await planQuery(inlineView.query, catalogs, viewSession, new Map(), context, []);
      const aliases = relation.columnAliases ?? inlineView.columns.map((column) => column.name);
      return resolveSubquery(plan, relation.alias ?? resolved.table, aliases, context);
    } finally {
      context.activeViews.delete(viewKey);
    }
  }

  const currentTable = await resolved.connector.getTable(resolved.schema, resolved.table, connectorSession);
  if (currentTable === undefined) throw new Error(`Table ${resolved.catalog}.${resolved.schema}.${resolved.table} does not exist`);
  if (relation.version !== undefined && relation.timestamp !== undefined) {
    throw new Error('A table reference can specify only one time travel selector');
  }
  let table = currentTable;
  if (relation.version !== undefined) {
    const getTableForVersion = resolved.connector.getTableForVersion;
    if (getTableForVersion === undefined) {
      throw new Error(`Connector ${resolved.catalog} does not support FOR VERSION AS OF`);
    }
    table = await getTableForVersion.call(
      resolved.connector,
      currentTable,
      tableVersionValue(relation.version),
      connectorSession,
      relation.useCurrentSchema === true ? { useCurrentSchema: true } : undefined,
    );
  } else if (relation.timestamp !== undefined) {
    const getTableForTimestamp = resolved.connector.getTableForTimestamp;
    if (getTableForTimestamp === undefined) {
      throw new Error(`Connector ${resolved.catalog} does not support FOR TIMESTAMP AS OF`);
    }
    table = await getTableForTimestamp.call(
      resolved.connector,
      currentTable,
      tableTimestampValue(relation.timestamp),
      connectorSession,
    );
  }
  if (relation.columnAliases !== undefined && relation.columnAliases.length !== table.columns.length) {
    throw new Error(`Table ${table.name} has ${table.columns.length} columns but ${relation.columnAliases.length} aliases were provided`);
  }
  const splits = await resolved.connector.getSplits(table, connectorSession);
  const statistics = await resolved.connector.getTableStatistics?.(table, connectorSession);
  const relationIndex = context.nextRelation.value++;
  const alias = relation.alias ?? table.name;
  const keys = table.columns.map((_column, index) => `__r${relationIndex}_c${index}`);
  const aliases = relation.alias === undefined
    ? [table.name, `${resolved.schema}.${table.name}`, `${resolved.catalog}.${resolved.schema}.${table.name}`]
    : [relation.alias];
  const binding: RelationBinding = {
    aliases,
    columns: table.columns.map((column, index) => ({
      name: relation.columnAliases?.[index] ?? column.name,
      key: keys[index]!,
      type: column.type,
      ...(column.hidden === true ? { hidden: true } : {}),
    })),
  };
  return {
    source: {
      kind: 'scan',
      catalog: resolved.catalog,
      schema: table.schema,
      table: table.name,
      alias,
      relationIndex,
      keys,
      splits,
      ...(statistics === undefined ? {} : { statistics }),
      columns: table.columns,
      connectorSession,
      requiresBinding: relation.columnAliases !== undefined,
    },
    columns: relation.columnAliases === undefined
      ? table.columns
      : table.columns.map((column, index) => ({ ...column, name: keys[index]! })),
    bindings: [binding],
    starColumns: binding.columns,
  };
}

function tableVersionValue(expression: Expression): TrinoValue {
  let value: TrinoValue | undefined;
  if (expression.kind === 'literal' && expression.parameterIndex === undefined) {
    value = expression.value;
  } else if (expression.kind === 'unary'
    && (expression.operator === '+' || expression.operator === '-')
    && expression.expression.kind === 'literal'
    && (typeof expression.expression.value === 'bigint' || typeof expression.expression.value === 'number')) {
    const operand = expression.expression.value;
    value = expression.operator === '+' ? operand : -operand;
  }
  if (typeof value === 'string' || typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  throw new Error('FOR VERSION AS OF requires a constant VARCHAR reference name or BIGINT snapshot ID');
}

function tableTimestampValue(expression: Expression): TrinoValue {
  if (expression.kind === 'literal'
    && expression.parameterIndex === undefined
    && isTemporalValue(expression.value)
    && temporalTypeParameters(expression.value.type)?.kind !== 'time') {
    return expression.value;
  }
  throw new Error('FOR TIMESTAMP AS OF requires a constant DATE or TIMESTAMP value');
}

async function resolveTableFunctionRelation(
  relation: TableFunctionReference,
  catalogs: CatalogManager,
  session: SessionContext,
  context: PlanningContext,
  ctes: CteScope,
  inputBindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
  lateralScopes: OuterBindingScopes,
): Promise<ResolvedRelation> {
  if (relation.name.length < 1 || relation.name.length > 3) {
    throw new Error('A table function reference must have one, two, or three parts');
  }
  const defaultCatalog = session.catalog ?? catalogs.listCatalogs()[0] ?? 'memory';
  const defaultSchema = session.schema ?? 'default';
  const functionName = relation.name.at(-1)!;
  let catalog = relation.name.length === 3 ? relation.name[0]! : defaultCatalog;
  let schema = relation.name.length >= 2 ? relation.name.at(-2)! : defaultSchema;
  let tableFunction = relation.name.length === 1 ? getBuiltinTableFunction(functionName) : undefined;
  if (tableFunction === undefined && relation.name.length === 1) {
    const searchPath = session.path === undefined || session.path.trim().length === 0
      ? []
      : parseSqlPath(session.path);
    const candidates = searchPath.length > 0
      ? searchPath.map((element) => ({
        catalog: element.catalog ?? defaultCatalog,
        schema: element.schema,
      }))
      : [{ catalog: defaultCatalog, schema: defaultSchema }];
    const visited = new Set<string>();
    for (const candidate of candidates) {
      const key = `${normalizeName(candidate.catalog)}.${normalizeName(candidate.schema)}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const candidateConnector = catalogs.getForSchema(candidate.catalog, candidate.schema, session.transactionId);
      const candidateSession = toConnectorSession(session, candidate.catalog, candidate.schema);
      tableFunction = await candidateConnector.getTableFunction?.(candidate.schema, functionName, candidateSession);
      if (tableFunction !== undefined) {
        catalog = candidate.catalog;
        schema = candidate.schema;
        break;
      }
    }
  } else if (tableFunction === undefined) {
    const connector = catalogs.getForSchema(catalog, schema, session.transactionId);
    const connectorSession = toConnectorSession(session, catalog, schema);
    tableFunction = await connector.getTableFunction?.(schema, functionName, connectorSession);
  }
  if (tableFunction === undefined) {
    throw new Error(`Table function ${relation.name.join('.')} does not exist`);
  }
  const connectorSession = toConnectorSession(session, catalog, schema);

  const parameters = tableFunction.parameters;
  const parameterNames = parameters.map((parameter) => normalizeName(parameter.name));
  if (new Set(parameterNames).size !== parameterNames.length) {
    throw new Error(`Table function ${functionName} declares duplicate parameter names`);
  }
  const namedArguments = relation.arguments.some((argument) => argument.name !== undefined);
  if (namedArguments && relation.arguments.some((argument) => argument.name === undefined)) {
    throw new Error('Table function arguments cannot mix named and positional styles');
  }
  const supplied = new Map<string, TableFunctionArgument>();
  if (namedArguments) {
    for (const argument of relation.arguments) {
      const name = argument.name;
      if (name === undefined) throw new Error('A named table function argument requires a name');
      const key = normalizeName(name);
      if (!parameterNames.includes(key)) throw new Error(`Table function ${functionName} has no parameter named ${name}`);
      if (supplied.has(key)) throw new Error(`Table function parameter ${name} was supplied more than once`);
      supplied.set(key, argument);
    }
  } else {
    if (relation.arguments.length > parameters.length) {
      throw new Error(`Table function ${functionName} has ${parameters.length} parameters but ${relation.arguments.length} arguments were supplied`);
    }
    relation.arguments.forEach((argument, index) => {
      const parameter = parameters[index];
      if (parameter === undefined) return;
      supplied.set(normalizeName(parameter.name), argument);
    });
  }

  const inputColumns = inputBindings.flatMap((binding) => binding.columns.map((column) => ({
    name: column.key,
    type: column.type,
    nullable: true,
  })));
  const plannedArguments: PlannedTableFunctionArgument[] = [];
  const metadata: Record<string, TableFunctionArgumentMetadata> = {};
  for (const parameter of parameters) {
    const key = normalizeName(parameter.name);
    let argument = supplied.get(key);
    if (argument === undefined && parameter.required === false && parameter.defaultValue !== undefined) {
      argument = {
        kind: 'scalar',
        expression: { kind: 'literal', value: parameter.defaultValue },
      };
    }
    if (argument === undefined) {
      if (parameter.required === false) continue;
      throw new Error(`Table function ${functionName} requires parameter ${parameter.name}`);
    }
    if (argument.kind !== parameter.kind) {
      throw new Error(`Table function parameter ${parameter.name} requires a ${parameter.kind} argument`);
    }

    if (argument.kind === 'scalar') {
      let expression = bindExpression(argument.expression, inputBindings, [...lateralScopes, ...outerScopes], true);
      let type = expressionType(expression, inputColumns);
      if (parameter.type !== undefined) {
        if (type !== 'unknown' && type !== parameter.type) {
          const compatible = commonSetType(type, parameter.type, `Table function parameter ${parameter.name}`);
          if (compatible !== parameter.type) {
            throw new Error(`Table function parameter ${parameter.name} expects ${parameter.type}, got ${type}`);
          }
        }
        if (type !== parameter.type) {
          expression = { kind: 'call', name: 'cast', arguments: [expression], castType: parameter.type };
        }
        type = parameter.type;
      }
      plannedArguments.push({ kind: 'scalar', name: parameter.name, expression, type });
      metadata[parameter.name] = { kind: 'scalar', type };
      continue;
    }

    if (argument.kind === 'descriptor') {
      plannedArguments.push({ kind: 'descriptor', name: parameter.name, fields: argument.fields });
      metadata[parameter.name] = { kind: 'descriptor', fields: argument.fields };
      continue;
    }

    let table: ResolvedRelation;
    if (argument.query !== undefined) {
      const queryScopes = [
        ...(inputBindings.length === 0 ? [] : [inputBindings]),
        ...lateralScopes,
        ...outerScopes,
      ];
      const queryPlan = await planQuery(argument.query, catalogs, session, ctes, context, queryScopes);
      table = resolveSubquery(queryPlan, 'table_argument', undefined, context, queryScopes.length > 0);
    } else if (argument.relation !== undefined) {
      table = await resolveRelation(
        argument.relation,
        catalogs,
        session,
        context,
        ctes,
        outerScopes,
        lateralScopes,
      );
    } else {
      throw new Error(`Table function parameter ${parameter.name} has no table input`);
    }
    const tableColumns = table.starColumns.map((column) => ({
      name: column.name,
      type: column.type,
      nullable: true,
      ...(column.hidden === true ? { hidden: true } : {}),
    }));
    const tableKeys = table.starColumns.map((column) => column.key);
    const tableArgument = {
      kind: 'table' as const,
      name: parameter.name,
      source: table.source,
      columns: tableColumns,
      keys: tableKeys,
      ...(argument.partitionBy === undefined ? {} : { partitionBy: argument.partitionBy }),
      ...(argument.orderBy === undefined ? {} : { orderBy: argument.orderBy }),
      ...(argument.emptyBehavior === undefined ? {} : { emptyBehavior: argument.emptyBehavior }),
    };
    plannedArguments.push(tableArgument);
    metadata[parameter.name] = { kind: 'table', columns: tableColumns };
  }

  const analysis = await tableFunction.analyze(metadata, connectorSession);
  const normalizedOutputNames = analysis.columns.map((column) => normalizeName(column.name));
  if (new Set(normalizedOutputNames).size !== normalizedOutputNames.length) {
    throw new Error(`Table function ${functionName} returns duplicate column names`);
  }
  if (relation.columnAliases !== undefined && relation.columnAliases.length !== analysis.columns.length) {
    throw new Error(`Table function ${functionName} returns ${analysis.columns.length} columns but ${relation.columnAliases.length} aliases were provided`);
  }
  const relationIndex = context.nextRelation.value++;
  const outputNames = analysis.columns.map((column, index) => relation.columnAliases?.[index] ?? column.name);
  const keys = outputNames.map((_name, index) => `__r${relationIndex}_c${index}`);
  const binding: RelationBinding = {
    aliases: [relation.alias ?? functionName],
    columns: outputNames.map((name, index) => ({
      name,
      key: keys[index]!,
      type: analysis.columns[index]!.type,
      ...(analysis.columns[index]!.hidden === true ? { hidden: true } : {}),
    })),
  };
  return {
    source: {
      kind: 'tableFunction',
      catalog,
      schema,
      name: functionName,
      relationIndex,
      function: tableFunction,
      analysis,
      arguments: plannedArguments,
      keys,
      columns: analysis.columns,
      connectorSession,
    },
    columns: analysis.columns.map((column, index) => ({ ...column, name: keys[index]! })),
    bindings: [binding],
    starColumns: binding.columns,
  };
}

function toConnectorSession(session: SessionContext, catalog: string, schema: string): ConnectorSession {
  return {
    user: session.user,
    catalog,
    schema,
    properties: session.properties,
    ...(session.selectedRoles === undefined ? {} : { selectedRoles: session.selectedRoles }),
    ...(session.source === undefined ? {} : { source: session.source }),
    ...(session.timeZone === undefined ? {} : { timeZone: session.timeZone }),
    ...(session.language === undefined ? {} : { language: session.language }),
    ...(session.transactionId === undefined ? {} : { transactionId: session.transactionId }),
  };
}

function relationContainsLateral(relation: FromRelation): boolean {
  if (relation.kind === 'nearest') return true;
  if (relation.kind === 'jsonTable') return true;
  if (relation.kind === 'pivot') return relationContainsLateral(relation.input);
  if (relation.kind === 'sample') return relationContainsLateral(relation.input);
  if (relation.kind === 'matchRecognize') return relationContainsLateral(relation.input);
  if (relation.kind === 'tableFunction') return true;
  if (relation.kind === 'subquery') return relation.lateral === true;
  if (relation.kind !== 'join') return false;
  return relationContainsLateral(relation.left) || relationContainsLateral(relation.right);
}

function resolveSubquery(
  plan: QueryPlan,
  alias: string | undefined,
  columnAliases: readonly string[] | undefined,
  context: PlanningContext,
  lateral = false,
): ResolvedRelation {
  if (columnAliases !== undefined && columnAliases.length !== plan.outputColumns.length) {
    throw new Error(`Subquery ${alias ?? ''} has ${plan.outputColumns.length} columns but ${columnAliases.length} aliases were provided`);
  }
  const relationIndex = context.nextRelation.value++;
  const keys = plan.outputColumns.map((_column, index) => `__r${relationIndex}_c${index}`);
  const columns: Column[] = plan.outputColumns.map((column, index) => ({
    name: columnAliases?.[index] ?? column.name,
    type: column.type,
    nullable: true,
  }));
  const binding: RelationBinding = {
    aliases: alias === undefined ? [] : [alias],
    columns: columns.map((column, index) => ({
      name: column.name, key: keys[index]!, type: column.type,
      ...(columnAliases === undefined && isAnonymousColumn(plan, index) ? { anonymous: true } : {}),
    })),
  };
  return {
    source: { kind: 'subquery', plan, relationIndex, keys, columns, ...(lateral ? { lateral: true } : {}) },
    columns: columns.map((column, index) => ({ ...column, name: keys[index]! })),
    bindings: [binding],
    starColumns: binding.columns,
  };
}

async function resolveLateralSubquery(
  relation: Extract<FromRelation, { readonly kind: 'subquery' }>,
  leftBindings: readonly RelationBinding[],
  catalogs: CatalogManager,
  session: SessionContext,
  context: PlanningContext,
  ctes: CteScope,
  outerScopes: OuterBindingScopes,
): Promise<ResolvedRelation> {
  const plan = await planQuery(
    relation.query,
    catalogs,
    session,
    ctes,
    context,
    [leftBindings, ...outerScopes],
  );
  return resolveSubquery(plan, relation.alias, relation.columnAliases, context, true);
}

function resolveUnnestRelation(
  relation: Extract<FromRelation, { readonly kind: 'unnest' }>,
  inputBindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
  context: PlanningContext,
): ResolvedRelation {
  const inputColumns = inputBindings.flatMap((binding) => binding.columns.map((column) => ({
    name: column.key,
    type: column.type,
    nullable: true,
  })));
  const expressions = relation.expressions.map((expression) =>
    bindExpression(expression, inputBindings, outerScopes, true));
  const argumentTypes = expressions.map((expression) => expressionType(expression, inputColumns));
  const outputFields: { name: string; type: TrinoType }[] = [];
  const argumentWidths: number[] = [];
  for (const type of argumentTypes) {
    const start = outputFields.length;
    const descriptor = parseComplexType(type);
    if (descriptor?.kind === 'array') {
      const element = parseComplexType(descriptor.elementType);
      if (element?.kind === 'row') {
        for (const field of element.fields) {
          outputFields.push({ name: field.name ?? `_col${outputFields.length}`, type: field.type });
        }
      } else {
        outputFields.push({ name: `_col${outputFields.length}`, type: descriptor.elementType });
      }
    } else if (descriptor?.kind === 'map') {
      outputFields.push({ name: 'key', type: descriptor.keyType });
      outputFields.push({ name: 'value', type: descriptor.valueType });
    } else {
      throw new Error(`UNNEST requires an ARRAY or MAP argument, got ${type}`);
    }
    argumentWidths.push(outputFields.length - start);
  }
  if (relation.withOrdinality) outputFields.push({ name: 'ordinality', type: 'bigint' });
  if (relation.columnAliases !== undefined && relation.columnAliases.length !== outputFields.length) {
    throw new Error(`UNNEST has ${outputFields.length} columns but ${relation.columnAliases.length} aliases were provided`);
  }

  const relationIndex = context.nextRelation.value++;
  const keys = outputFields.map((_field, index) => `__r${relationIndex}_c${index}`);
  const binding: RelationBinding = {
    aliases: [relation.alias ?? 'unnest'],
    columns: outputFields.map((field, index) => ({
      name: relation.columnAliases?.[index] ?? field.name,
      key: keys[index]!,
      type: field.type,
    })),
  };
  return {
    source: {
      kind: 'unnest',
      relationIndex,
      expressions,
      argumentTypes,
      argumentWidths,
      withOrdinality: relation.withOrdinality,
      keys,
    },
    columns: outputFields.map((field, index) => ({ name: keys[index]!, type: field.type, nullable: true })),
    bindings: [binding],
    starColumns: binding.columns,
  };
}

function resolveJsonTableRelation(
  relation: JsonTableReference,
  inputBindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
  context: PlanningContext,
): ResolvedRelation {
  const inputColumns = inputBindings.flatMap((binding) => binding.columns.map((column) => ({
    name: column.key,
    type: column.type,
    nullable: true,
  })));
  const input = bindExpression(relation.input, inputBindings, outerScopes, true);
  const inputType = expressionType(input, inputColumns);
  if (inputType !== 'unknown' && inputType !== 'json' && inputType !== 'varbinary' && !isCharacterType(inputType)) {
    throw new Error(`JSON_TABLE requires JSON, VARCHAR, or VARBINARY input, got ${inputType}`);
  }
  const specification: JsonTableReference = {
    ...relation,
    input,
    passing: relation.passing.map((argument) => ({
      ...argument,
      expression: bindExpression(argument.expression, inputBindings, outerScopes, true),
    })),
    columns: bindJsonTableColumns(relation.columns, inputBindings, outerScopes),
  };
  const outputFields = jsonTableOutputFields(specification.columns);
  const normalizedNames = outputFields.map((column) => normalizeName(column.name));
  if (new Set(normalizedNames).size !== normalizedNames.length) {
    throw new Error('JSON_TABLE output column names must be unique');
  }
  if (relation.columnAliases !== undefined && relation.columnAliases.length !== outputFields.length) {
    throw new Error(`JSON_TABLE has ${outputFields.length} columns but ${relation.columnAliases.length} aliases were provided`);
  }
  const relationIndex = context.nextRelation.value++;
  const outputNames = outputFields.map((column, index) => relation.columnAliases?.[index] ?? column.name);
  const keys = outputNames.map((_name, index) => `__r${relationIndex}_c${index}`);
  const columns = outputFields.map((field, index) => ({
    name: keys[index]!,
    type: field.type,
    nullable: true,
  }));
  const binding: RelationBinding = {
    aliases: [relation.alias ?? 'json_table'],
    columns: outputNames.map((name, index) => ({ name, key: keys[index]!, type: outputFields[index]!.type })),
  };
  return {
    source: { kind: 'jsonTable', relationIndex, specification, keys, outputNames },
    columns,
    bindings: [binding],
    starColumns: binding.columns,
  };
}

function bindJsonTableColumns(
  columns: readonly JsonTableColumn[],
  inputBindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes,
): readonly JsonTableColumn[] {
  return columns.map((column) => {
    if (column.kind === 'nested') {
      return { ...column, columns: bindJsonTableColumns(column.columns, inputBindings, outerScopes) };
    }
    if (column.kind === 'ordinality') return column;
    return {
      ...column,
      ...(column.onEmpty?.action === 'DEFAULT'
        ? { onEmpty: { ...column.onEmpty, expression: bindExpression(column.onEmpty.expression, inputBindings, outerScopes, true) } }
        : {}),
      ...(column.onError?.action === 'DEFAULT'
        ? { onError: { ...column.onError, expression: bindExpression(column.onError.expression, inputBindings, outerScopes, true) } }
        : {}),
    };
  });
}

function jsonTableOutputFields(columns: readonly JsonTableColumn[]): readonly { readonly name: string; readonly type: TrinoType }[] {
  const fields: { name: string; type: TrinoType }[] = [];
  for (const column of columns) {
    if (column.kind === 'nested') fields.push(...jsonTableOutputFields(column.columns));
    else fields.push({ name: column.name, type: column.kind === 'ordinality' ? 'bigint' : column.type });
  }
  return fields;
}

function jsonTableExpressions(specification: JsonTableReference): readonly Expression[] {
  const expressions: Expression[] = [specification.input, ...specification.passing.map((argument) => argument.expression)];
  const visit = (columns: readonly JsonTableColumn[]): void => {
    for (const column of columns) {
      if (column.kind === 'nested') visit(column.columns);
      else if (column.kind === 'value') {
        if (column.onEmpty?.action === 'DEFAULT') expressions.push(column.onEmpty.expression);
        if (column.onError?.action === 'DEFAULT') expressions.push(column.onError.expression);
      }
    }
  };
  visit(specification.columns);
  return expressions;
}

async function planRecursiveCte(
  cte: CteDefinition,
  name: string,
  catalogs: CatalogManager,
  session: SessionContext,
  context: PlanningContext,
): Promise<QueryPlan> {
  if (cte.query === undefined || cte.visible === undefined) throw new Error('WITH query definition is incomplete');
  const statement = cte.query;
  const union = statement.query.kind === 'setOperation' && statement.query.operator === 'UNION'
    ? statement.query
    : undefined;
  if (union === undefined) return planQuery(statement, catalogs, session, cte.visible, context, []);

  const seed = await planQuery(queryWithExpression(statement, union.left), catalogs, session, cte.visible, context, []);
  const recursionId = context.nextRecursion.value++;
  const referenceCount = { value: 0 };
  const recursiveInput: RecursiveInputPlan = {
    kind: 'recursiveInput',
    recursionId,
    outputColumns: seed.outputColumns,
  };
  const stepScope = new Map(cte.visible);
  stepScope.set(normalizeName(name), {
    plan: recursiveInput,
    ...(cte.columnAliases === undefined ? {} : { columnAliases: cte.columnAliases }),
    recursiveReferenceCount: referenceCount,
  });
  const step = await planQuery(queryWithExpression(statement, union.right), catalogs, session, stepScope, context, []);
  if (referenceCount.value === 0) return planQuery(statement, catalogs, session, cte.visible, context, []);
  if (referenceCount.value !== 1) {
    throw new Error(`Recursive WITH query ${name} must contain exactly one recursive reference in its step`);
  }
  if (statement.orderBy !== undefined || statement.offset !== undefined
    || statement.limit !== undefined || statement.fetch !== undefined) {
    throw new Error(`Recursive WITH query ${name} cannot apply ORDER BY, OFFSET, LIMIT, or FETCH to the full recursive relation`);
  }
  if (cte.columnAliases === undefined) {
    throw new Error(`Recursive WITH query ${name} requires a column alias for every output column`);
  }
  if (cte.columnAliases.length !== seed.outputColumns.length) {
    throw new Error(`Recursive WITH query ${name} has ${seed.outputColumns.length} columns but ${cte.columnAliases.length} aliases were provided`);
  }
  if (step.outputColumns.length !== seed.outputColumns.length) {
    throw new Error(`Recursive WITH query ${name} base and step relations must return the same number of columns`);
  }
  for (const [index, column] of seed.outputColumns.entries()) {
    const stepColumn = step.outputColumns[index]!;
    let common: TrinoType;
    try {
      common = commonSetType(column.type, stepColumn.type, 'Recursive step');
    } catch {
      throw new Error(`Recursive WITH query ${name} step column ${index + 1} of type ${stepColumn.type} cannot be coerced to base type ${column.type}`);
    }
    if (common !== column.type) {
      throw new Error(`Recursive WITH query ${name} step column ${index + 1} of type ${stepColumn.type} cannot be coerced to base type ${column.type}`);
    }
  }

  return {
    kind: 'recursive',
    recursionId,
    seed,
    step,
    all: union.all,
    maxRecursionDepth: maxRecursionDepth(session),
    outputColumns: seed.outputColumns,
  };
}

function queryWithExpression(statement: QueryStatement, query: QueryExpression): QueryStatement {
  const { orderBy: _orderBy, offset: _offset, limit: _limit, fetch: _fetch, ...withoutPostProcessing } = statement;
  return { ...withoutPostProcessing, query };
}

function maxRecursionDepth(session: SessionContext): number {
  const entry = Object.entries(session.properties).find(([name]) => normalizeName(name) === 'max_recursion_depth');
  if (entry === undefined) return 10;
  const [name, value] = entry;
  const depth = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(depth) || depth < 1) {
    throw new Error(`Invalid session property ${name}: expected a positive integer`);
  }
  return depth;
}

function maxGroupingSets(session: SessionContext): number {
  const entry = Object.entries(session.properties).find(([name]) => normalizeName(name) === 'max_grouping_sets');
  if (entry === undefined) return 2048;
  const [name, value] = entry;
  const maximum = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(maximum) || maximum < 1) {
    throw new Error(`Invalid session property ${name}: expected a positive integer`);
  }
  return maximum;
}

function validateGroupingElements(
  elements: readonly GroupingElement[],
  session: SessionContext,
): void {
  const maximum = maxGroupingSets(session);
  let count = 1;
  for (const element of elements) {
    const size = element.kind === 'cube' ? 2 ** element.sets.length
      : element.kind === 'rollup' ? element.sets.length + 1 : element.sets.length;
    if (size > 2_147_483_647 / count) {
      throw new TrinoSqlError('TOO_MANY_GROUPING_SETS',
        `GROUP BY has more than 2147483647 grouping sets but can contain at most ${maximum}`);
    }
    count *= size;
    if (count > maximum) {
      throw new TrinoSqlError('TOO_MANY_GROUPING_SETS',
        `GROUP BY has ${count} grouping sets but can contain at most ${maximum}`);
    }
  }
  const width = elements.reduce((total, element) => total + element.sets.reduce((size, set) => size + set.length, 0), 0);
  if (count > 65_536 || count * Math.max(1, width) > 4_194_304) {
    throw new TrinoSqlError('EXCEEDED_FUNCTION_MEMORY_LIMIT', 'GROUP BY exceeds the grouping-set materialization limit');
  }
}

function expandGroupingElements(elements: readonly GroupingElement[]): readonly (readonly Expression[])[] {
  let result: readonly (readonly Expression[])[] = [[]];
  for (const element of elements) {
    let sets: readonly (readonly Expression[])[];
    if (element.kind === 'sets' || element.kind === 'simple') {
      sets = element.sets;
    } else if (element.kind === 'rollup') {
      sets = Array.from({ length: element.sets.length + 1 }, (_unused, index) =>
        element.sets.slice(0, element.sets.length - index).flat());
    } else {
      const expanded: (readonly Expression[])[] = [];
      const visit = (index: number, prefix: readonly Expression[]): void => {
        if (index === element.sets.length) {
          expanded.push(prefix);
          return;
        }
        visit(index + 1, [...prefix, ...element.sets[index]!]);
        visit(index + 1, prefix);
      };
      visit(0, []);
      sets = expanded;
    }
    result = result.flatMap((prefix) => sets.map((suffix) => [...prefix, ...suffix]));
  }
  return result;
}

function extendCteScope(
  queries: readonly WithQuery[] | undefined,
  parent: CteScope,
  recursive = false,
): CteScope {
  if (queries === undefined || queries.length === 0) return parent;
  const scope = new Map(parent);
  const localNames = new Set<string>();
  for (let index = 0; index < queries.length; index++) {
    const query = queries[index]!;
    if (recursive && query.columnAliases === undefined) {
      throw new Error(`Recursive WITH query ${query.name} requires a column alias for every output column`);
    }
    const key = normalizeName(query.name);
    if (localNames.has(key)) {
      throw new Error(`WITH query ${query.name} is specified more than once`);
    }
    localNames.add(key);
    const visible = new Map(scope);
    for (let future = index; future < queries.length; future++) {
      const futureQuery = queries[future]!;
      const futureKey = normalizeName(futureQuery.name);
      visible.set(futureKey, {
        invalidReason: future === index
          ? recursive
            ? `Recursive WITH query ${futureQuery.name} must be a UNION of a base relation and a recursive step`
            : `WITH query ${futureQuery.name} cannot reference itself without RECURSIVE`
          : `WITH query ${futureQuery.name} must be defined before it is referenced`,
      });
    }
    const definition: CteDefinition = {
      query: query.query,
      ...(query.columnAliases === undefined ? {} : { columnAliases: query.columnAliases }),
      visible,
      ...(recursive ? { recursive: true } : {}),
    };
    scope.set(key, definition);
  }
  return scope;
}

function reconcileSetColumns(
  operator: SetOperationStatement['operator'],
  left: readonly QueryColumn[],
  right: readonly QueryColumn[],
): readonly QueryColumn[] {
  if (left.length !== right.length) {
    throw new TrinoSqlError('TYPE_MISMATCH', `${operator} queries must return the same number of columns`);
  }
  return left.map((column, index) => {
    const other = right[index]!;
    return { name: column.name, type: commonSetType(column.type, other.type, operator) };
  });
}

function commonSetType(left: TrinoType, right: TrinoType, operator: string): TrinoType {
  if (left === right) return left;
  if (left === 'unknown') return right;
  if (right === 'unknown') return left;
  if ((left === 'hyperloglog' || left === 'p4hyperloglog')
    && (right === 'hyperloglog' || right === 'p4hyperloglog')) return 'hyperloglog';
  const character = commonCharacterType([left, right]);
  if (character !== undefined) return character;
  const temporal = commonTemporalType([left, right]);
  if (temporal !== undefined) return temporal;
  const interval = commonIntervalType([left, right]);
  if (interval !== undefined) return interval;
  const complex = commonComplexType([left, right]);
  if (complex !== undefined) return complex;
  if (left === 'number' || right === 'number') {
    const isExactNumeric = (type: TrinoType): boolean =>
      type === 'number' || isIntegerType(type) || decimalTypeParameters(type) !== undefined;
    if (!isExactNumeric(left) || !isExactNumeric(right)) {
      throw new TrinoSqlError('TYPE_MISMATCH', `${operator} column types ${left} and ${right} cannot be combined`);
    }
    return 'number';
  }
  const numeric = (type: TrinoType): boolean => isIntegerType(type)
    || type === 'real' || type === 'double' || decimalTypeParameters(type) !== undefined;
  if (!numeric(left) || !numeric(right)) {
    throw new TrinoSqlError('TYPE_MISMATCH', `${operator} column types ${left} and ${right} cannot be combined`);
  }
  if (left === 'double' || right === 'double') return 'double';
  if (left === 'real' || right === 'real') return 'real';
  if (decimalTypeParameters(left) === undefined && decimalTypeParameters(right) === undefined) {
    return commonIntegerType([left, right])!;
  }
  const leftDecimal = decimalTypeParameters(left)
    ?? { precision: integerDecimalPrecision(left)!, scale: 0 };
  const rightDecimal = decimalTypeParameters(right)
    ?? { precision: integerDecimalPrecision(right)!, scale: 0 };
  if (leftDecimal !== undefined && rightDecimal !== undefined) {
    const common = decimalTypeParameters(decimalCommonType(leftDecimal, rightDecimal));
    if (common !== undefined) return decimalType(common.precision, common.scale);
  }
  throw new TrinoSqlError('TYPE_MISMATCH', `${operator} column types ${left} and ${right} cannot be combined`);
}

function planOutputSort(orderBy: readonly SortItem[], columns: readonly QueryColumn[]): readonly OutputSortItem[] {
  return orderBy.map((item) => {
    let rowIndex: number;
    if (item.expression.kind === 'literal'
      && (typeof item.expression.value === 'number' || typeof item.expression.value === 'bigint')
      && Number.isInteger(Number(item.expression.value))) {
      rowIndex = Number(item.expression.value) - 1;
      if (rowIndex < 0 || rowIndex >= columns.length) throw new Error(`ORDER BY position ${rowIndex + 1} is outside the query output`);
    } else if (item.expression.kind === 'column' && item.expression.parts.length === 1) {
      const name = item.expression.parts[0];
      rowIndex = columns.findIndex((column) => normalizeName(column.name) === normalizeName(name ?? ''));
      if (rowIndex < 0) throw new Error(`ORDER BY column ${name} is not in the query output`);
    } else {
      throw new Error('ORDER BY on a set operation must reference an output column or position');
    }
    return { rowIndex, direction: item.direction, nulls: item.nulls };
  });
}

function resolveTable(
  parts: readonly string[],
  catalogs: CatalogManager,
  session: SessionContext,
): { catalog: string; schema: string; table: string; connector: Connector } {
  let catalog: string;
  let schema: string;
  let table: string;
  if (parts.length === 1) {
    catalog = session.catalog ?? catalogs.listCatalogs()[0] ?? 'memory';
    schema = session.schema ?? 'default';
    table = parts[0] ?? '';
  } else if (parts.length === 2) {
    catalog = session.catalog ?? catalogs.listCatalogs()[0] ?? 'memory';
    schema = parts[0] ?? '';
    table = parts[1] ?? '';
  } else if (parts.length === 3) {
    [catalog, schema, table] = [parts[0] ?? '', parts[1] ?? '', parts[2] ?? ''];
  } else {
    throw new Error('A table reference must have one, two, or three parts');
  }
  return { catalog, schema, table, connector: catalogs.getForSchema(catalog, schema, session.transactionId) };
}

function expandStars(
  items: readonly SelectItem[],
  columns: readonly Column[],
  from: FromRelation | undefined,
  bindings: readonly RelationBinding[],
  starColumns: readonly RelationColumnBinding[],
  isJoin: boolean,
): readonly SelectItem[] {
  const result: SelectItem[] = [];
  for (const item of items) {
    if (item.expression.kind !== 'star') {
      result.push(item);
      continue;
    }
    if (from === undefined) throw new Error('SELECT * requires a table');
    if (isJoin) {
      const qualifier = item.expression.qualifier;
      if (qualifier === undefined) {
        for (const column of starColumns) {
          if (column.hidden === true) continue;
          result.push({
            expression: { kind: 'column', parts: [column.key] },
            alias: column.name,
            ...(column.anonymous === true ? { anonymous: true } : {}),
          });
        }
        continue;
      }
      const relations = bindings.filter((binding) =>
        binding.aliases.some((alias) => normalizeName(alias) === normalizeName(qualifier)));
      if (relations.length === 0) throw new Error(`Table qualifier ${qualifier} cannot be resolved`);
      for (const relation of relations) {
        for (const column of relation.columns) {
          if (column.hidden === true) continue;
          result.push({
            expression: { kind: 'column', parts: [column.key] },
            alias: column.name,
            ...(column.anonymous === true ? { anonymous: true } : {}),
          });
        }
      }
      continue;
    }
    if (from.kind !== 'table') throw new Error('Internal planner error: relation stars require bound columns');
    const qualifier = item.expression.qualifier;
    if (qualifier !== undefined) {
      const lastPart = qualifier.split('.').at(-1) ?? qualifier;
      const tableName = from.parts.at(-1) ?? '';
      if (normalizeName(lastPart) !== normalizeName(from.alias ?? tableName)) {
        throw new Error(`Table qualifier ${qualifier} cannot be resolved`);
      }
    }
    for (const column of columns) {
      if (column.hidden === true) continue;
      result.push({ expression: { kind: 'column', parts: [column.name] } });
    }
  }
  return result;
}

function bindForJoin(
  expression: Expression,
  bindings: readonly RelationBinding[],
  isJoin: boolean,
  outerScopes: OuterBindingScopes,
): Expression {
  return bindExpression(expression, bindings, outerScopes, isJoin);
}

function bindExpression(
  expression: Expression,
  bindings: readonly RelationBinding[],
  outerScopes: OuterBindingScopes = [],
  bindLocal = true,
  lambdaParameterNames: readonly string[] = [],
): Expression {
  switch (expression.kind) {
    case 'column': {
      if (expression.outerDepth !== undefined) return expression;
      const unqualifiedName = expression.parts.at(-1);
      if (expression.parts.length === 1 && unqualifiedName !== undefined
        && lambdaParameterNames.some((parameter) => normalizeName(parameter) === normalizeName(unqualifiedName))) {
        return expression;
      }
      const localPathCandidates = resolveColumnPath(expression.parts, bindings);
      if (localPathCandidates.length > 1) throw new Error('Column ' + expression.parts.join('.') + ' is ambiguous');
      if (localPathCandidates.length === 1 && localPathCandidates[0]!.fields.length > 0) {
        const candidate = localPathCandidates[0]!;
        return applyFieldPath({
          kind: 'column',
          parts: [bindLocal ? candidate.column.key : candidate.column.name],
        }, candidate.fields);
      }
      const name = expression.parts.at(-1);
      if (name === undefined) throw new Error('Column reference is empty');
      const qualifier = expression.parts.slice(0, -1).join('.');
      const localCandidates = bindings.flatMap((binding) => {
        if (qualifier !== '' && !binding.aliases.some((alias) => normalizeName(alias) === normalizeName(qualifier))) return [];
        return binding.columns.filter((column) => column.key === name
          || (qualifier !== '' && normalizeName(column.name) === normalizeName(name))
          || (qualifier === '' && column.qualifiedOnly !== true
            && normalizeName(column.name) === normalizeName(name)));
      });
      if (localCandidates.length > 1) throw new Error(`Column ${expression.parts.join('.')} is ambiguous`);
      if (localCandidates.length === 1) {
        const column = localCandidates[0]!;
        return bindLocal ? { kind: 'column', parts: [column.key] } : expression;
      }
      for (let depth = 0; depth < outerScopes.length; depth++) {
        const outerPathCandidates = resolveColumnPath(expression.parts, outerScopes[depth]!);
        if (outerPathCandidates.length > 1) throw new Error('Column ' + expression.parts.join('.') + ' is ambiguous');
        if (outerPathCandidates.length === 1 && outerPathCandidates[0]!.fields.length > 0) {
          const candidate = outerPathCandidates[0]!;
          const base: Expression = {
            kind: 'column',
            parts: [candidate.column.key],
            outerDepth: depth,
            outerType: candidate.column.type,
          };
          return applyFieldPath(base, candidate.fields);
        }
        const candidates = outerScopes[depth]!.flatMap((binding) => {
          if (qualifier !== '' && !binding.aliases.some((alias) => normalizeName(alias) === normalizeName(qualifier))) return [];
          return binding.columns.filter((column) => column.key === name
            || (qualifier !== '' && normalizeName(column.name) === normalizeName(name))
            || (qualifier === '' && column.qualifiedOnly !== true
              && normalizeName(column.name) === normalizeName(name)));
        });
        if (candidates.length > 1) throw new Error(`Column ${expression.parts.join('.')} is ambiguous`);
        if (candidates.length === 1) {
          const column = candidates[0]!;
          return {
            kind: 'column',
            parts: [column.key],
            outerDepth: depth,
            outerType: column.type,
          };
        }
      }
      throw new Error(`Column ${expression.parts.join('.')} cannot be resolved`);
    }
    case 'binary':
      return {
        ...expression,
        left: bindExpression(expression.left, bindings, outerScopes, bindLocal, lambdaParameterNames),
        right: bindExpression(expression.right, bindings, outerScopes, bindLocal, lambdaParameterNames),
      };
    case 'isDistinctFrom':
      return {
        ...expression,
        left: bindExpression(expression.left, bindings, outerScopes, bindLocal, lambdaParameterNames),
        right: bindExpression(expression.right, bindings, outerScopes, bindLocal, lambdaParameterNames),
      };
    case 'between':
      return {
        ...expression,
        value: bindExpression(expression.value, bindings, outerScopes, bindLocal, lambdaParameterNames),
        lower: bindExpression(expression.lower, bindings, outerScopes, bindLocal, lambdaParameterNames),
        upper: bindExpression(expression.upper, bindings, outerScopes, bindLocal, lambdaParameterNames),
      };
    case 'in':
      return {
        ...expression,
        value: bindExpression(expression.value, bindings, outerScopes, bindLocal, lambdaParameterNames),
        values: expression.values.map((value) => bindExpression(value, bindings, outerScopes, bindLocal, lambdaParameterNames)),
      };
    case 'inSubquery':
      return { ...expression, value: bindExpression(expression.value, bindings, outerScopes, bindLocal, lambdaParameterNames) };
    case 'quantifiedComparison':
      return {
        ...expression,
        value: bindExpression(expression.value, bindings, outerScopes, bindLocal, lambdaParameterNames),
        ...(expression.source.kind === 'values' ? {
          source: { kind: 'values', values: expression.source.values.map((value) => bindExpression(value, bindings, outerScopes, bindLocal, lambdaParameterNames)) },
        } : {}),
      };
    case 'like':
      return {
        ...expression,
        value: bindExpression(expression.value, bindings, outerScopes, bindLocal, lambdaParameterNames),
        pattern: bindExpression(expression.pattern, bindings, outerScopes, bindLocal, lambdaParameterNames),
        ...(expression.escape === undefined ? {} : { escape: bindExpression(expression.escape, bindings, outerScopes, bindLocal, lambdaParameterNames) }),
      };
    case 'case':
      return {
        ...expression,
        ...(expression.operand === undefined ? {} : { operand: bindExpression(expression.operand, bindings, outerScopes, bindLocal, lambdaParameterNames) }),
        branches: expression.branches.map((branch) => ({
          condition: bindExpression(branch.condition, bindings, outerScopes, bindLocal, lambdaParameterNames),
          result: bindExpression(branch.result, bindings, outerScopes, bindLocal, lambdaParameterNames),
        })),
        ...(expression.elseExpression === undefined ? {} : { elseExpression: bindExpression(expression.elseExpression, bindings, outerScopes, bindLocal, lambdaParameterNames) }),
      };
    case 'unary':
    case 'isNull':
      return { ...expression, expression: bindExpression(expression.expression, bindings, outerScopes, bindLocal, lambdaParameterNames) };
    case 'call':
      if (expression.lambdaParameters !== undefined) {
        const body = expression.arguments[0];
        if (body === undefined) throw new Error('Lambda body is missing');
        return {
          ...expression,
          arguments: [bindExpression(
            body,
            bindings,
            outerScopes,
            bindLocal,
            [...lambdaParameterNames, ...expression.lambdaParameters],
          )],
        };
      }
      const bound: Extract<Expression, { readonly kind: 'call' }> = {
        ...mapAggregateCallChildren(expression, (argument) => bindExpression(argument, bindings, outerScopes, bindLocal, lambdaParameterNames)),
        ...(expression.over?.kind !== 'specification' ? {} : {
          over: {
            kind: 'specification',
            specification: bindWindowSpecification(expression.over.specification, bindings, outerScopes, bindLocal),
          },
        }),
      };
      if (expression.inlineFunctions === undefined) return bound;
      if (expression.over !== undefined) throw new Error(`Inline function ${expression.name} cannot be used as a window function`);
      const availableColumns = bindings.flatMap((binding) => binding.columns.flatMap((column) => [
        { name: column.key, type: column.type, nullable: true },
        { name: column.name, type: column.type, nullable: true },
      ]));
      return {
        ...bound,
        resolvedInlineFunction: resolveInlineFunctionDefinition(
          expression.name,
          expression.inlineFunctions,
          bound.arguments.map((argument) => expressionType(argument, availableColumns)),
        ),
      };
    default:
      return expression;
  }
}

interface ResolvedColumnPath {
  readonly column: RelationColumnBinding;
  readonly fields: readonly string[];
}

function resolveColumnPath(
  parts: readonly string[],
  bindings: readonly RelationBinding[],
): readonly ResolvedColumnPath[] {
  if (parts.length < 2) return [];
  const qualifier = parts.slice(0, -1).join('.');
  const name = parts.at(-1)!;
  const direct = bindings.flatMap((binding) => {
    if (!binding.aliases.some((alias) => normalizeName(alias) === normalizeName(qualifier))) return [];
    return binding.columns.filter((column) => normalizeName(column.name) === normalizeName(name))
      .map((column) => ({ column, fields: [] as readonly string[] }));
  });
  if (direct.length > 0) return direct;

  const nested: ResolvedColumnPath[] = [];
  for (const binding of bindings) {
    for (let aliasLength = parts.length - 2; aliasLength >= 1; aliasLength--) {
      const alias = parts.slice(0, aliasLength).join('.');
      if (!binding.aliases.some((candidate) => normalizeName(candidate) === normalizeName(alias))) continue;
      const columnName = parts[aliasLength];
      if (columnName !== undefined) {
        for (const column of binding.columns) {
          if (normalizeName(column.name) === normalizeName(columnName)) {
            nested.push({ column, fields: parts.slice(aliasLength + 1) });
          }
        }
      }
      break;
    }
  }
  if (nested.length > 0) return nested;

  const baseName = parts[0]!;
  return bindings.flatMap((binding) => binding.columns
    .filter((column) => column.qualifiedOnly !== true && normalizeName(column.name) === normalizeName(baseName))
    .map((column) => ({ column, fields: parts.slice(1) })));
}

function applyFieldPath(expression: Expression, fields: readonly string[]): Expression {
  return fields.reduce<Expression>((base, field) => ({
    kind: 'call',
    name: '__field__',
    arguments: [base, { kind: 'literal', value: field }],
  }), expression);
}

function resolveOrdinal(expression: Expression, projections: readonly Projection[], clause: string): Expression {
  if (expression.kind !== 'literal') return expression;
  const value = expression.value;
  if (typeof value !== 'number' && typeof value !== 'bigint') return expression;
  if (!Number.isInteger(Number(value))) return expression;
  const ordinal = Number(value);
  if (ordinal < 1 || ordinal > projections.length) throw new Error(`${clause} position ${ordinal} is outside the SELECT list`);
  const projection = projections[ordinal - 1];
  if (projection === undefined) throw new Error(`${clause} position ${ordinal} is outside the SELECT list`);
  return projection.expression;
}

function resolveOutputReference(expression: Expression, projections: readonly Projection[]): Expression {
  if (expression.kind !== 'column' || expression.parts.length !== 1) return expression;
  const name = expression.parts[0];
  if (name === undefined) return expression;
  return projections.find((projection) => normalizeName(projection.name) === normalizeName(name))?.expression ?? expression;
}

function validateGrouping(expression: Expression, groupBy: readonly Expression[]): void {
  const exactGroups = new Set(groupBy.map(expressionKey));
  const simpleGroupedColumns = new Set(
    groupBy.filter((group) => group.kind === 'column').map((group) => normalizeName(group.parts.at(-1) ?? '')),
  );
  validateExpressionGrouping(expression, exactGroups, simpleGroupedColumns);
}

function validateGroupingFunctions(
  expressions: readonly Expression[],
  groupBy: readonly Expression[],
  groupingClausePresent: boolean,
  allowed: boolean,
): void {
  const groupKeys = new Set(groupBy.map(expressionKey));
  const visit = (expression: Expression): void => {
    switch (expression.kind) {
      case 'call':
        if (expression.name.toLowerCase() === 'grouping') {
          if (!allowed) throw new TrinoSqlError('EXPRESSION_NOT_SCALAR', 'GROUPING is only allowed in SELECT, HAVING, and ORDER BY');
          if (!groupingClausePresent) throw new TrinoSqlError('MISSING_GROUP_BY', 'GROUPING requires a GROUP BY clause');
          if (expression.over !== undefined) throw new TrinoSqlError('SYNTAX_ERROR', 'GROUPING cannot be used as a window function');
          if (expression.arguments.length === 0) throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'GROUPING requires at least one column');
          if (expression.arguments.length > 63) throw new TrinoSqlError('TOO_MANY_ARGUMENTS', 'GROUPING accepts at most 63 arguments');
          for (const argument of expression.arguments) {
            if (argument.kind !== 'column') throw new TrinoSqlError('SYNTAX_ERROR', 'GROUPING arguments must be column names');
            if (!groupKeys.has(expressionKey(argument))) {
              throw new TrinoSqlError('INVALID_ARGUMENTS', 'GROUPING arguments must be columns included in the GROUP BY clause');
            }
          }
          return;
        }
        for (const argument of aggregateCallChildren(expression)) visit(argument);
        if (expression.over?.kind === 'specification') {
          for (const child of windowSpecificationExpressions(expression.over.specification)) visit(child);
        }
        return;
      case 'binary':
      case 'isDistinctFrom':
        visit(expression.left);
        visit(expression.right);
        return;
      case 'between':
        visit(expression.value);
        visit(expression.lower);
        visit(expression.upper);
        return;
      case 'in':
        visit(expression.value);
        for (const value of expression.values) visit(value);
        return;
      case 'inSubquery':
        visit(expression.value);
        return;
      case 'quantifiedComparison':
        visit(expression.value);
        if (expression.source.kind === 'values') expression.source.values.forEach(visit);
        return;
      case 'like':
        visit(expression.value);
        visit(expression.pattern);
        if (expression.escape !== undefined) visit(expression.escape);
        return;
      case 'case':
        if (expression.operand !== undefined) visit(expression.operand);
        for (const branch of expression.branches) {
          visit(branch.condition);
          visit(branch.result);
        }
        if (expression.elseExpression !== undefined) visit(expression.elseExpression);
        return;
      case 'unary':
      case 'isNull':
        visit(expression.expression);
        return;
      default:
        return;
    }
  };
  for (const expression of expressions) visit(expression);
}

function containsGroupingFunction(expression: Expression): boolean {
  if (expression.kind === 'call') {
    return expression.name.toLowerCase() === 'grouping'
      || aggregateCallChildren(expression).some(containsGroupingFunction)
      || (expression.over?.kind === 'specification'
        && windowSpecificationExpressions(expression.over.specification).some(containsGroupingFunction));
  }
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return containsGroupingFunction(expression.left) || containsGroupingFunction(expression.right);
    case 'between':
      return containsGroupingFunction(expression.value)
        || containsGroupingFunction(expression.lower)
        || containsGroupingFunction(expression.upper);
    case 'in':
      return containsGroupingFunction(expression.value) || expression.values.some(containsGroupingFunction);
    case 'inSubquery':
      return containsGroupingFunction(expression.value);
    case 'quantifiedComparison':
      return containsGroupingFunction(expression.value)
        || (expression.source.kind === 'values' && expression.source.values.some(containsGroupingFunction));
    case 'like':
      return containsGroupingFunction(expression.value)
        || containsGroupingFunction(expression.pattern)
        || (expression.escape !== undefined && containsGroupingFunction(expression.escape));
    case 'case':
      return (expression.operand !== undefined && containsGroupingFunction(expression.operand))
        || expression.branches.some((branch) => containsGroupingFunction(branch.condition)
          || containsGroupingFunction(branch.result))
        || (expression.elseExpression !== undefined && containsGroupingFunction(expression.elseExpression));
    case 'unary':
    case 'isNull':
      return containsGroupingFunction(expression.expression);
    default:
      return false;
  }
}

function validateCorrelatedSubqueryGrouping(
  expressions: readonly Expression[],
  groupBy: readonly Expression[],
  relationBindings: readonly RelationBinding[],
  subqueries: readonly PlannedExpressionSubquery[],
): void {
  const groupedExpressions = new Set(groupBy.map(expressionKey));
  const groupedColumns = new Set(groupBy.flatMap((expression) =>
    expression.kind === 'column' ? [normalizeName(expression.parts.at(-1) ?? '')] : []));
  const subqueriesByKey = new Map(subqueries.map((subquery) => [subquery.queryKey, subquery]));

  const visit = (expression: Expression, insideAggregate: boolean): void => {
    if (groupedExpressions.has(expressionKey(expression))) return;
    if (expression.kind === 'inSubquery' || expression.kind === 'existsSubquery' || expression.kind === 'scalarSubquery'
      || expression.kind === 'quantifiedComparison' && expression.source.kind === 'query') {
      if (!insideAggregate) {
        const query = expression.kind === 'quantifiedComparison'
          ? expression.source.kind === 'query' ? expression.source.query : undefined
          : expression.query;
        const subquery = query === undefined ? undefined : subqueriesByKey.get(queryKey(query));
        if (subquery !== undefined) {
          for (const reference of planOuterReferencesAtScope(subquery.plan)) {
            if (reference.depth !== 0) continue;
            const names = [reference.key, ...relationBindings.flatMap((binding) => binding.columns
              .filter((column) => column.key === reference.key)
              .map((column) => column.name))];
            if (!names.some((name) => groupedColumns.has(normalizeName(name)))) {
              throw new TrinoSqlError('EXPRESSION_NOT_AGGREGATE', `Column ${names.at(-1)} referenced by a correlated subquery must be grouped or aggregated`);
            }
          }
        }
      }
      if (expression.kind === 'inSubquery' || expression.kind === 'quantifiedComparison') visit(expression.value, insideAggregate);
      return;
    }

    switch (expression.kind) {
      case 'binary':
      case 'isDistinctFrom':
        visit(expression.left, insideAggregate);
        visit(expression.right, insideAggregate);
        return;
      case 'between':
        visit(expression.value, insideAggregate);
        visit(expression.lower, insideAggregate);
        visit(expression.upper, insideAggregate);
        return;
      case 'in':
        visit(expression.value, insideAggregate);
        for (const value of expression.values) visit(value, insideAggregate);
        return;
      case 'like':
        visit(expression.value, insideAggregate);
        visit(expression.pattern, insideAggregate);
        if (expression.escape !== undefined) visit(expression.escape, insideAggregate);
        return;
      case 'case':
        if (expression.operand !== undefined) visit(expression.operand, insideAggregate);
        for (const branch of expression.branches) {
          visit(branch.condition, insideAggregate);
          visit(branch.result, insideAggregate);
        }
        if (expression.elseExpression !== undefined) visit(expression.elseExpression, insideAggregate);
        return;
      case 'unary':
      case 'isNull':
        visit(expression.expression, insideAggregate);
        return;
      case 'call': {
        const aggregate = expression.over === undefined
          && expression.inlineFunctions === undefined && isAggregateCallName(expression.name);
        for (const argument of aggregateCallChildren(expression)) visit(argument, insideAggregate || aggregate);
        if (expression.over?.kind === 'specification') {
          for (const child of windowSpecificationExpressions(expression.over.specification)) visit(child, insideAggregate);
        }
        return;
      }
      default:
        return;
    }
  };

  for (const expression of expressions) visit(expression, false);
}

function planOuterReferencesAtScope(plan: QueryPlan, nestedQueryDepth = 0): readonly OuterColumnReference[] {
  if (plan.kind === 'recursiveInput') return [];
  if (plan.kind === 'recursive') {
    return [
      ...planOuterReferencesAtScope(plan.seed, nestedQueryDepth),
      ...planOuterReferencesAtScope(plan.step, nestedQueryDepth),
    ];
  }
  if (plan.kind === 'setOperation') {
    return [
      ...planOuterReferencesAtScope(plan.left, nestedQueryDepth),
      ...planOuterReferencesAtScope(plan.right, nestedQueryDepth),
    ];
  }
  if (plan.kind === 'postProcess') return planOuterReferencesAtScope(plan.input, nestedQueryDepth);
  return [
    ...plan.outerReferences
      .filter((reference) => reference.depth >= nestedQueryDepth)
      .map((reference) => ({ ...reference, depth: reference.depth - nestedQueryDepth })),
    ...plan.expressionSubqueries.flatMap((subquery) =>
      planOuterReferencesAtScope(subquery.plan, nestedQueryDepth + 1)),
  ];
}

function validateExpressionGrouping(
  expression: Expression,
  exactGroups: ReadonlySet<string>,
  simpleGroupedColumns: ReadonlySet<string>,
  lambdaParameterNames: readonly string[] = [],
): void {
  if (exactGroups.has(expressionKey(expression))) return;
  switch (expression.kind) {
    case 'literal':
      return;
    case 'column': {
      const name = normalizeName(expression.parts.at(-1) ?? '');
      if (expression.parts.length === 1 && lambdaParameterNames.some((parameter) => normalizeName(parameter) === name)) return;
      if (!simpleGroupedColumns.has(name)) {
        throw new TrinoSqlError('EXPRESSION_NOT_AGGREGATE', `Column ${expression.parts.join('.')} must be grouped or aggregated`);
      }
      return;
    }
    case 'call':
      if (expression.name.toLowerCase() === 'grouping') return;
      if (expression.lambdaParameters !== undefined) {
        const body = expression.arguments[0];
        if (body === undefined) throw new Error('Lambda body is missing');
        validateExpressionGrouping(
          body,
          exactGroups,
          simpleGroupedColumns,
          [...lambdaParameterNames, ...expression.lambdaParameters],
        );
        return;
      }
      if (expression.over === undefined && containsAggregate(expression)) return;
      for (const argument of aggregateCallChildren(expression)) {
        // COUNT(*) OVER counts grouped rows. Its window keys still need validation below.
        if (argument.kind === 'star' && argument.qualifier === undefined && argument === expression.arguments[0]
          && expression.over !== undefined && expression.name.toLowerCase() === 'count') {
          continue;
        }
        validateExpressionGrouping(argument, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      }
      if (expression.over?.kind === 'specification') {
        for (const child of windowSpecificationExpressions(expression.over.specification)) {
          validateExpressionGrouping(child, exactGroups, simpleGroupedColumns, lambdaParameterNames);
        }
      }
      return;
    case 'binary':
      validateExpressionGrouping(expression.left, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      validateExpressionGrouping(expression.right, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      return;
    case 'isDistinctFrom':
      validateExpressionGrouping(expression.left, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      validateExpressionGrouping(expression.right, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      return;
    case 'between':
      validateExpressionGrouping(expression.value, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      validateExpressionGrouping(expression.lower, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      validateExpressionGrouping(expression.upper, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      return;
    case 'in':
      validateExpressionGrouping(expression.value, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      for (const value of expression.values) validateExpressionGrouping(value, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      return;
    case 'inSubquery':
      validateExpressionGrouping(expression.value, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      return;
    case 'quantifiedComparison':
      validateExpressionGrouping(expression.value, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      if (expression.source.kind === 'values') {
        for (const value of expression.source.values) validateExpressionGrouping(value, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      }
      return;
    case 'existsSubquery':
    case 'scalarSubquery':
      return;
    case 'like':
      validateExpressionGrouping(expression.value, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      validateExpressionGrouping(expression.pattern, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      if (expression.escape !== undefined) validateExpressionGrouping(expression.escape, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      return;
    case 'case':
      if (expression.operand !== undefined) validateExpressionGrouping(expression.operand, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      for (const branch of expression.branches) {
        validateExpressionGrouping(branch.condition, exactGroups, simpleGroupedColumns, lambdaParameterNames);
        validateExpressionGrouping(branch.result, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      }
      if (expression.elseExpression !== undefined) {
        validateExpressionGrouping(expression.elseExpression, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      }
      return;
    case 'unary':
    case 'isNull':
      validateExpressionGrouping(expression.expression, exactGroups, simpleGroupedColumns, lambdaParameterNames);
      return;
    case 'star':
      throw new Error('* must be used inside an aggregate or expanded from a table');
  }
}

function collectAggregateSpecs(
  expressions: readonly Expression[],
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): readonly AggregateSpec[] {
  const specs = new Map<string, AggregateSpec>();
  for (const expression of expressions) collectAggregateCalls(expression, specs, columns, subqueryTypes);
  return [...specs.values()];
}

function collectAggregateCalls(
  expression: Expression,
  specs: Map<string, AggregateSpec>,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  switch (expression.kind) {
    case 'call': {
      const name = expression.name.toLowerCase();
      if (expression.inlineFunctions !== undefined) {
        if (expression.over !== undefined || expression.distinct === true
          || expression.aggregateFilter !== undefined || expression.aggregateOrderBy !== undefined) {
          throw new Error(`Inline function ${expression.name} does not accept aggregate or window modifiers`);
        }
        for (const argument of expression.arguments) collectAggregateCalls(argument, specs, columns, subqueryTypes);
        return;
      }
      if (expression.over !== undefined) {
        if (expression.distinct === true && !isAggregateCallName(name)) {
          throw new Error(`${expression.name} does not support DISTINCT`);
        }
        if (!isAggregateCallName(name) && (expression.aggregateFilter !== undefined || expression.aggregateOrderBy !== undefined)) {
          throw new Error(`${expression.name} does not support aggregate FILTER or ORDER BY clauses`);
        }
        if (isAggregateCallName(name)) validateAggregateCallModifiers(expression, columns, subqueryTypes);
        for (const argument of aggregateCallChildren(expression)) collectAggregateCalls(argument, specs, columns, subqueryTypes);
        if (expression.over.kind === 'specification') {
          for (const child of windowSpecificationExpressions(expression.over.specification)) collectAggregateCalls(child, specs, columns, subqueryTypes);
        }
        return;
      }
      if (isAggregateCallName(name)) {
        const argumentCountValid = validAggregateArity(name, expression.arguments.length);
        if (!argumentCountValid) throw new Error(`${name} has an invalid number of arguments`);
        validateAggregateCallModifiers(expression, columns, subqueryTypes);
        if (aggregateCallChildren(expression).some(containsAggregate)) throw new Error('Aggregate functions cannot be nested');
        const key = expressionKey(expression);
        specs.set(key, { expression, resultType: expressionType(expression, columns, subqueryTypes) });
        return;
      }
      if (expression.aggregateFilter !== undefined || expression.aggregateOrderBy !== undefined) {
        throw new Error(`${name} is not an aggregate function`);
      }
      if (expression.distinct === true) throw new Error(`${name} does not support DISTINCT`);
      for (const argument of aggregateCallChildren(expression)) collectAggregateCalls(argument, specs, columns, subqueryTypes);
      return;
    }
    case 'binary':
      collectAggregateCalls(expression.left, specs, columns, subqueryTypes);
      collectAggregateCalls(expression.right, specs, columns, subqueryTypes);
      return;
    case 'isDistinctFrom':
      collectAggregateCalls(expression.left, specs, columns, subqueryTypes);
      collectAggregateCalls(expression.right, specs, columns, subqueryTypes);
      return;
    case 'between':
      collectAggregateCalls(expression.value, specs, columns, subqueryTypes);
      collectAggregateCalls(expression.lower, specs, columns, subqueryTypes);
      collectAggregateCalls(expression.upper, specs, columns, subqueryTypes);
      return;
    case 'in':
      collectAggregateCalls(expression.value, specs, columns, subqueryTypes);
      for (const value of expression.values) collectAggregateCalls(value, specs, columns, subqueryTypes);
      return;
    case 'inSubquery':
      collectAggregateCalls(expression.value, specs, columns, subqueryTypes);
      return;
    case 'quantifiedComparison':
      collectAggregateCalls(expression.value, specs, columns, subqueryTypes);
      if (expression.source.kind === 'values') {
        for (const value of expression.source.values) collectAggregateCalls(value, specs, columns, subqueryTypes);
      }
      return;
    case 'like':
      collectAggregateCalls(expression.value, specs, columns, subqueryTypes);
      collectAggregateCalls(expression.pattern, specs, columns, subqueryTypes);
      if (expression.escape !== undefined) collectAggregateCalls(expression.escape, specs, columns, subqueryTypes);
      return;
    case 'case':
      if (expression.operand !== undefined) collectAggregateCalls(expression.operand, specs, columns, subqueryTypes);
      for (const branch of expression.branches) {
        collectAggregateCalls(branch.condition, specs, columns, subqueryTypes);
        collectAggregateCalls(branch.result, specs, columns, subqueryTypes);
      }
      if (expression.elseExpression !== undefined) collectAggregateCalls(expression.elseExpression, specs, columns, subqueryTypes);
      return;
    case 'unary':
    case 'isNull':
      collectAggregateCalls(expression.expression, specs, columns, subqueryTypes);
      return;
    default:
      return;
  }
}

function validateAggregateCallModifiers(
  expression: Extract<Expression, { readonly kind: 'call' }>,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  const name = expression.name.toLowerCase();
  if (name === 'reduce_agg' && expression.distinct === true) {
    throw new TrinoSqlError('TYPE_MISMATCH', 'DISTINCT is not supported for reduce_agg');
  }
  if (expression.aggregateOrderBy !== undefined && expression.arguments.some((argument) => argument.kind === 'star')) {
    throw new TrinoSqlError('SYNTAX_ERROR', 'ORDER BY is not allowed with *');
  }
  for (const item of expression.aggregateOrderBy ?? []) {
    const type = expressionType(item.expression, columns, subqueryTypes);
    if (!isOrderableType(type)) throw new TrinoSqlError('TYPE_MISMATCH', `ORDER BY requires an orderable type, got ${type}`);
  }
  if (expression.distinct === true) {
    const argument = expression.arguments[0];
    if (argument === undefined || argument.kind === 'star') {
      throw new Error(`${name} DISTINCT requires one non-* argument`);
    }
    for (const item of expression.arguments) {
      const type = expressionType(item, columns, subqueryTypes);
      if (!isComparableType(type)) {
        throw new TrinoSqlError('TYPE_MISMATCH', `DISTINCT can only be applied to comparable types (actual: ${type})`);
      }
    }
    const argumentKeys = new Set(expression.arguments.map(expressionKey));
    if (expression.aggregateOrderBy?.some((item) => !argumentKeys.has(expressionKey(item.expression)))) {
      throw new TrinoSqlError('EXPRESSION_NOT_IN_DISTINCT', 'For aggregate function with DISTINCT, ORDER BY expressions must appear in arguments');
    }
  }
  if (expression.aggregateFilter !== undefined) {
    const filterType = expressionType(expression.aggregateFilter, columns, subqueryTypes);
    if (filterType !== 'boolean' && filterType !== 'unknown') {
      throw new Error(`FILTER for ${name} must evaluate to BOOLEAN`);
    }
  }
  const argument = expression.arguments[0];
  if (argument === undefined) return;
  const argumentType = expressionType(argument, columns, subqueryTypes);
  if (expression.over !== undefined && ['sum', 'avg'].includes(name)) {
    // Keep the bound types for frame evaluation, including windows used only in ORDER BY.
    expression.resolvedInputType = argumentType;
    expression.resolvedResultType ??= expressionType(expression, columns, subqueryTypes);
  }
  if (['count_if', 'bool_and', 'bool_or', 'every'].includes(name)
    && argumentType !== 'boolean' && argumentType !== 'unknown') {
    throw new Error(`${name} requires a BOOLEAN argument`);
  }
}
